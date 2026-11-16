import { Hono } from "hono"
import { cors } from "hono/cors"
import { logger } from "hono/logger"
import { config } from "./config"
import { mediaRouter } from "./routes/media"
import { searchRouter } from "./routes/search"
import { categoriesRouter } from "./routes/categories"
import { tmdb } from "./services/tmdb"
import { resolveTmdbIdByKp } from "./services/alloha"
import { detailsCache, getCached } from "./services/cache"
import { getOverride, fetchRemoteOverridesIfNeeded } from "./services/overrides"
import { securityMiddleware } from "./middleware/security"
import { rateLimitMiddleware } from "./middleware/rateLimit"
import type { MediaDetailsDto } from "./types/models"

const app = new Hono()

// Middlewares
app.use("*", logger())
app.use("*", cors({
  origin: "*",
  allowMethods: ["GET", "POST", "OPTIONS"],
  allowHeaders: ["Content-Type", "Authorization", "X-Firebase-AppCheck", "X-API-Key", "x-api-key"],
}))

// Security Headers
app.use("*", async (c, next) => {
  await next()
  c.header("X-Content-Type-Options", "nosniff")
  c.header("X-Frame-Options", "DENY")
})

// Health Check
app.get("/", (c) => c.json({
  service: "sloosh-backend",
  status: "online",
  version: "1.0.0",
  endpoints: [
    "/api/v1/popular",
    "/api/v1/top",
    "/api/v1/trending",
    "/api/v1/cartoons",
    "/api/v1/search?query=...",
    "/api/v1/search/suggestions?query=...",
    "/api/v1/movie/:id",
    "/api/v1/tv/:id",
    "/api/v1/categories",
    "/api/v1/collection/:id",
    "/api/v1/media/:type/:id/related/studio",
    "/api/v1/media/movie/:id/collection",
  ]
}))

app.get("/health", (c) => c.json({ status: "ok" }))

// Security Middleware for API endpoints (Firebase JWT + App Check + admin guard)
app.use("/api/*", securityMiddleware)

// Per-UID/IP rate limiting (balancer tokens & scraper payloads are tightly capped)
app.use("/api/*", rateLimitMiddleware)

// Edge CDN Caching Middleware for sub-50ms responses & rate-limit protection
app.use("/api/*", async (c, next) => {
  await next()
  if (c.req.method === "GET" && c.res.status === 200) {
    // Only vary on Accept-Encoding so Cloudflare and Edge CDNs can globally cache across all authorized clients
    c.header("Vary", "Accept-Encoding")
    c.header("X-Powered-By", "sloosh-edge")
    if (!c.res.headers.has("Cache-Control")) {
      const path = c.req.path
      if (path.includes("/overrides")) {
        c.header("Cache-Control", "no-cache, no-store, must-revalidate")
      } else if (path.includes("/config/") || path.includes("/scrapers/")) {
        // Balancer tokens and scraper payloads must never sit in a shared CDN cache
        c.header("Cache-Control", "private, no-store, must-revalidate")
      } else if (path.includes("/movie/") || path.includes("/tv/") || path.includes("/media/")) {
        c.header("Cache-Control", "public, max-age=60, s-maxage=120, stale-while-revalidate=300")
      } else if (path.includes("/person/") || path.includes("/collection/")) {
        c.header("Cache-Control", "public, max-age=300, s-maxage=86400, stale-while-revalidate=604800")
      } else if (path.includes("/search") || path.includes("/discover")) {
        c.header("Cache-Control", "public, max-age=60, s-maxage=120, stale-while-revalidate=300")
      } else {
        c.header("Cache-Control", "public, max-age=60, s-maxage=120, stale-while-revalidate=300")
      }
    }
  }
})

// Mount Routers
// Search/discover live in a dedicated router that is mounted first: it owns the
// unified contract for both v1 and v2 and must win over the legacy media routes.
app.route("/api/v1", searchRouter)
app.route("/api/v2", searchRouter)
app.route("/api/v1", mediaRouter)
app.route("/api/v2", mediaRouter)
app.route("/api/v1", categoriesRouter)
app.route("/api/v2", categoriesRouter)

// Dynamic Stream Configuration Endpoint (balancer token pool, signed-in clients only).
// Tokens are client-IP-scoped by the balancer and must never be cached — neither shared CDN
// nor any intermediate — so this responds with no-store and requires a valid Firebase ID token.
const streamConfigHandler = (c: any) => {
  c.header("Cache-Control", "private, no-store, must-revalidate")
  return c.json({
    status: "success",
    data: {
      tokens: config.alloha.allTokens,
    },
  })
}
app.get("/api/v1/config/streams", streamConfigHandler)
app.get("/api/v2/config/streams", streamConfigHandler)


// Direct streaming proxy helper to bypass ISP blocking of image.tmdb.org
async function streamImageFromUrl(url: string): Promise<Response | null> {
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15",
        "Referer": "https://www.themoviedb.org/",
      },
      signal: AbortSignal.timeout(6000),
    })
    if (!res.ok) return null
    const contentType = res.headers.get("content-type") || "image/jpeg"
    return new Response(res.body, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Cache-Control": "public, max-age=31536000, immutable",
        "Access-Control-Allow-Origin": "*",
      },
    })
  } catch {
    return null
  }
}

// TMDB Image Proxy: streams any TMDB image with long-term Edge caching
app.get("/api/v1/images/tmdb/:size/*", async (c) => {
  const size = c.req.param("size")
  const prefix = `/api/v1/images/tmdb/${size}`
  const imagePath = c.req.path.startsWith(prefix) ? c.req.path.slice(prefix.length) : ""
  if (!imagePath) return c.text("Bad request", 400)

  const tmdbUrl = `https://image.tmdb.org/t/p/${size}${imagePath}`
  const streamed = await streamImageFromUrl(tmdbUrl)
  if (streamed) return streamed
  return c.text("Image not found", 404)
})

// Backward compatible Image Proxy
const handleLogoRequest = async (c: any) => {
  const paramId = c.req.param("id") || ""
  const isTv = paramId.startsWith("tv_")
  const isMovie = paramId.startsWith("movie_")
  const isKp = paramId.startsWith("kp_")
  const rawId = paramId.replace(/^(tmdb_|kp_|tv_|movie_)/, "")
  const size = c.req.param("size") || "original"
  let id = parseInt(rawId, 10)
  if (isNaN(id)) return c.text("Not found", 404)

  const isSmall = size === "small" || size === "w300" || size === "w185" || size === "w154"
  const targetLogoUrl = (url: string) => {
    if (!url) return url
    if (isSmall) {
      return url.replace("/original/", "/w300/").replace(/\/w\d+\//, "/w300/")
    }
    return url
  }

  // 1. Curated artwork override
  await fetchRemoteOverridesIfNeeded()
  const override = getOverride(paramId) || getOverride(rawId) || getOverride(id)
  if (override?.logoUrl) {
    const streamed = await streamImageFromUrl(targetLogoUrl(override.logoUrl))
    if (streamed) return streamed
  }

  // 2. Memory / Details Cache
  const cacheKeys: string[] = []
  if (isTv) {
    cacheKeys.push(`tv:v6:${id}`, `tv:${id}`, `movie:v6:${id}`, `movie:${id}`)
  } else if (isMovie) {
    cacheKeys.push(`movie:v6:${id}`, `movie:${id}`, `tv:v6:${id}`, `tv:${id}`)
  } else {
    cacheKeys.push(`movie:v6:${id}`, `tv:v6:${id}`, `movie:${id}`, `tv:${id}`)
  }
  if (isKp) {
    cacheKeys.unshift(`tv:v6:kp_${id}`, `movie:v6:kp_${id}`)
  }

  for (const key of cacheKeys) {
    const cached = getCached<MediaDetailsDto>(detailsCache, key)
    if (cached?.logo) {
      const streamed = await streamImageFromUrl(targetLogoUrl(cached.logo))
      if (streamed) return streamed
    }
  }

  // 3. Query TMDB (respecting movie vs tv if inferred, with full fallback)
  const fetchMethods: Array<() => Promise<MediaDetailsDto>> = []
  if (isTv) {
    fetchMethods.push(() => tmdb.getTvDetails(id), () => tmdb.getMovieDetails(id))
  } else {
    fetchMethods.push(() => tmdb.getMovieDetails(id), () => tmdb.getTvDetails(id))
  }

  for (const fetchMethod of fetchMethods) {
    try {
      const item = await fetchMethod()
      if (item?.logo) {
        const streamed = await streamImageFromUrl(targetLogoUrl(item.logo))
        if (streamed) return streamed
      }
    } catch {}
  }

  // 4. Might be Kinopoisk ID -> resolve TMDB ID via Alloha
  try {
    const tmdbId = await resolveTmdbIdByKp(id)
    if (tmdbId) {
      const kpFetchMethods = isTv
        ? [() => tmdb.getTvDetails(tmdbId), () => tmdb.getMovieDetails(tmdbId)]
        : [() => tmdb.getMovieDetails(tmdbId), () => tmdb.getTvDetails(tmdbId)]

      for (const fetchMethod of kpFetchMethods) {
        try {
          const item = await fetchMethod()
          if (item?.logo) {
            const streamed = await streamImageFromUrl(targetLogoUrl(item.logo))
            if (streamed) return streamed
          }
        } catch {}
      }
    }
  } catch {}

  return c.text("Logo not found", 404)
}

app.get("/api/v1/images/logos/:id", handleLogoRequest)
app.get("/api/v1/images/logos/:id/:size", handleLogoRequest)

// Textless Poster Proxy (for clean catalog cards when logos mode is active)
const handleTextlessPosterRequest = async (c: any) => {
  const paramId = c.req.param("id") || ""
  const isTv = paramId.startsWith("tv_")
  const isMovie = paramId.startsWith("movie_")
  const isKp = paramId.startsWith("kp_")
  const rawId = paramId.replace(/^(tmdb_|kp_|tv_|movie_)/, "")
  const size = c.req.param("size") || "w500"
  let id = parseInt(rawId, 10)
  if (isNaN(id)) return c.text("Not found", 404)

  const targetPosterUrl = (url: string) => {
    if (!url) return url
    if (url.includes("/t/p/")) {
      return url.replace(/\/t\/p\/[^\/]+/, `/t/p/${size}`)
    }
    return url
  }

  // 1. Curated artwork override
  await fetchRemoteOverridesIfNeeded()
  const override = getOverride(paramId) || getOverride(rawId) || getOverride(id)
  if (override?.textlessPosterUrl) {
    const streamed = await streamImageFromUrl(targetPosterUrl(override.textlessPosterUrl))
    if (streamed) return streamed
  }

  // 2. Memory / Details Cache
  const cacheKeys: string[] = []
  if (isTv) {
    cacheKeys.push(`tv:v6:${id}`, `tv:${id}`, `movie:v6:${id}`, `movie:${id}`)
  } else if (isMovie) {
    cacheKeys.push(`movie:v6:${id}`, `movie:${id}`, `tv:v6:${id}`, `tv:${id}`)
  } else {
    cacheKeys.push(`movie:v6:${id}`, `tv:v6:${id}`, `movie:${id}`, `tv:${id}`)
  }
  if (isKp) {
    cacheKeys.unshift(`tv:v6:kp_${id}`, `movie:v6:kp_${id}`)
  }

  for (const key of cacheKeys) {
    const cached = getCached<MediaDetailsDto>(detailsCache, key)
    const tp = cached?.textlessPoster || cached?.textlessPosterUrl
    if (tp) {
      const streamed = await streamImageFromUrl(targetPosterUrl(tp))
      if (streamed) return streamed
    }
  }

  // 3. Resolve from TMDB (prefer textless poster, fallback to standard poster)
  const resolvePosterFromMedia = async (targetId: number, preferTv: boolean): Promise<string | null> => {
    const fetchMethods = preferTv
      ? [() => tmdb.getTvDetails(targetId), () => tmdb.getMovieDetails(targetId)]
      : [() => tmdb.getMovieDetails(targetId), () => tmdb.getTvDetails(targetId)]

    let fallbackStandardPoster: string | null = null

    for (const fetchFn of fetchMethods) {
      try {
        const item = await fetchFn()
        const textless = item?.textlessPoster || item?.textlessPosterUrl
        if (textless) return textless
        if (!fallbackStandardPoster && (item?.poster || item?.posterUrl)) {
          fallbackStandardPoster = item.poster || item.posterUrl || null
        }
      } catch {}
    }
    return fallbackStandardPoster
  }

  let foundUrl = await resolvePosterFromMedia(id, isTv)
  if (!foundUrl) {
    try {
      const tmdbId = await resolveTmdbIdByKp(id)
      if (tmdbId) {
        foundUrl = await resolvePosterFromMedia(tmdbId, isTv)
      }
    } catch {}
  }

  if (foundUrl) {
    const streamed = await streamImageFromUrl(targetPosterUrl(foundUrl))
    if (streamed) return streamed
  }

  return c.text("Poster not found", 404)
}

app.get("/api/v1/images/posters/:id/textless", handleTextlessPosterRequest)
app.get("/api/v1/images/posters/:id/:size/textless", handleTextlessPosterRequest)

app.get("/api/v1/images/backdrops/:id/:size", async (c) => {
  const rawId = c.req.param("id").replace(/^(tmdb_|kp_)/, "")
  let id = parseInt(rawId, 10)
  if (isNaN(id)) return c.text("Not found", 404)

  const cached = getCached<MediaDetailsDto>(detailsCache, `movie:${id}`)
  if (cached?.backdrop) {
    const streamed = await streamImageFromUrl(cached.backdrop)
    if (streamed) return streamed
  }

  try {
    const movie = await tmdb.getMovieDetails(id)
    if (movie.backdrop) {
      const streamed = await streamImageFromUrl(movie.backdrop)
      if (streamed) return streamed
    }
  } catch {
    const tmdbId = await resolveTmdbIdByKp(id)
    if (tmdbId) {
      try {
        const movie = await tmdb.getMovieDetails(tmdbId)
        if (movie.backdrop) {
          const streamed = await streamImageFromUrl(movie.backdrop)
          if (streamed) return streamed
        }
      } catch {}
    }
  }

  return c.text("Backdrop not found", 404)
})

// 404 Handler
app.notFound((c) => {
  return c.json({ status: "error", message: `Route ${c.req.path} not found` }, 404)
})

// Error Handler
app.onError((err, c) => {
  console.error("Server Error:", err)
  return c.json({ status: "error", message: err.message || "Internal server error" }, 500)
})

export default app
