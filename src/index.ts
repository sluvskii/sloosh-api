import { Hono } from "hono"
import { cors } from "hono/cors"
import { logger } from "hono/logger"
import { config } from "./config"
import { mediaRouter } from "./routes/media"
import { searchRouter } from "./routes/search"
import { categoriesRouter } from "./routes/categories"
import { tmdb } from "./services/tmdb"
import { lookupAllohaCatalog, resolveTmdbIdByKp } from "./services/alloha"
import { detailsCache, imageNotFoundCache, getCached } from "./services/cache"
import { getOverride, fetchRemoteOverridesIfNeeded } from "./services/overrides"
import { securityMiddleware } from "./middleware/security"
import { rateLimitMiddleware } from "./middleware/rateLimit"
import { createResponseCacheMiddleware } from "./middleware/responseCache"
import { getRuntimeAdapters } from "./services/runtimeAdapters"
import type { MediaDetailsDto } from "./types/models"

const app = new Hono()
const startedAtMs = Date.now()

// Middlewares
app.use("*", logger())
app.use("*", cors({
  origin: "*",
  allowMethods: ["GET", "POST", "DELETE", "OPTIONS"],
  allowHeaders: ["Content-Type", "Authorization"],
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

app.get("/health", async (c) => {
  const adapters = getRuntimeAdapters()
  const redisStatus = adapters.responseCache
    ? ((await adapters.responseCache.ping().catch(() => false)) ? "ok" : "degraded")
    : "disabled"
  const imageCacheStats = adapters.imageCache
    ? await adapters.imageCache.stats().catch(() => ({ enabled: true, files: 0, bytes: 0 }))
    : { enabled: false, files: 0, bytes: 0 }

  return c.json({
    status: "ok",
    runtime: adapters.runtimeName || "edge",
    uptimeSec: Math.floor((Date.now() - startedAtMs) / 1000),
    redis: redisStatus,
    imageCache: {
      enabled: imageCacheStats.enabled,
      files: imageCacheStats.files,
      mb: Math.round((imageCacheStats.bytes / (1024 * 1024)) * 10) / 10,
    },
  })
})

// Dynamic remote endpoint.json mirror (lets iOS clients bootstrap directly from our own domain without GitHub)
let cachedEndpointJson: { text: string; fetchedAt: number } | null = null
let inFlightEndpointRefresh: Promise<void> | null = null

async function refreshEndpointJsonCache(): Promise<void> {
  const sources = [
    "https://sluvskii.github.io/iOS-sloosh/endpoint.json",
    "https://raw.githubusercontent.com/sluvskii/iOS-sloosh/main/endpoint.json",
  ]
  for (const src of sources) {
    try {
      const res = await fetch(src, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(4000),
      })
      if (res.ok) {
        const text = await res.text()
        JSON.parse(text)
        cachedEndpointJson = { text, fetchedAt: Date.now() }
        return
      }
    } catch {
      // Try next mirror
    }
  }
}

app.get("/endpoint.json", async (c) => {
  const now = Date.now()
  if (!cachedEndpointJson) {
    if (!inFlightEndpointRefresh) {
      inFlightEndpointRefresh = refreshEndpointJsonCache().finally(() => {
        inFlightEndpointRefresh = null
      })
    }
    await inFlightEndpointRefresh
  } else if (now - cachedEndpointJson.fetchedAt > 60_000 && !inFlightEndpointRefresh) {
    // Non-blocking SWR refresh once warm
    inFlightEndpointRefresh = refreshEndpointJsonCache().finally(() => {
      inFlightEndpointRefresh = null
    })
    void inFlightEndpointRefresh
  }

  if (cachedEndpointJson) {
    return new Response(cachedEndpointJson.text, {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=UTF-8",
        "Cache-Control": "public, max-age=60, s-maxage=60",
      },
    })
  }

  const publicApiBase = (process.env.PUBLIC_API_BASE_URL || "").trim()
  if (publicApiBase) {
    return c.json({
      apiBaseUrl: publicApiBase,
      imagesBaseUrl: publicApiBase,
      fallbackUrls: ["https://api.sloosh.workers.dev", "https://api-sloosh.vercel.app"],
      balancerBaseUrl: config.alloha.baseUrl,
      notice: null,
      mediaOverrides: {},
      updatedAt: new Date().toISOString(),
    })
  }

  return c.json({ status: "error", message: "Endpoint config temporarily unavailable" }, 503)
})

// Security Middleware for API endpoints (Firebase JWT + ban check + admin guard)
app.use("/api/*", securityMiddleware)

// Per-UID/IP rate limiting (Redis-backed on VPS, in-memory fallback on Edge)
app.use("/api/*", rateLimitMiddleware)

// Persistent SWR + stale-if-error response cache (Redis-backed on VPS, no-op on Edge)
app.use("/api/*", createResponseCacheMiddleware((req) => Promise.resolve(app.fetch(req))))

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
      } else if (path.includes("/config/") || path.includes("/scrapers/") || path.includes("/streams/")) {
        // Balancer tokens, stream lookups and scraper payloads must never sit in a shared CDN cache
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

// Server-side Alloha Catalog Proxy (signed-in clients only, zero balancer tokens exposed to client).
const allohaStreamHandler = async (c: any) => {
  c.header("Cache-Control", "private, no-store, must-revalidate")
  const kp = c.req.query("kp")?.trim()
  const tmdbId = c.req.query("tmdb")?.trim()
  const imdb = c.req.query("imdb")?.trim()
  const name = c.req.query("name")?.trim()
  const year = c.req.query("year")?.trim()
  const category = c.req.query("category")?.trim()

  const params: Record<string, string> = {}
  if (kp && /^\d{1,10}$/.test(kp)) params.kp = kp
  if (tmdbId && /^\d{1,10}$/.test(tmdbId)) params.tmdb = tmdbId
  if (imdb && /^tt\d{4,12}$/i.test(imdb)) params.imdb = imdb
  if (name && name.length <= 200) params.name = name
  if (year && /^\d{4}$/.test(year)) params.year = year
  if (category === "1" || category === "2") params.category = category

  if (Object.keys(params).length === 0) {
    return c.json({ status: "error", message: "Missing lookup parameters" }, 400)
  }

  const outcome = await lookupAllohaCatalog(params)
  if (outcome.status === "success") {
    return c.json({ status: "success", data: outcome.data })
  }
  if (outcome.status === "not_found") {
    return c.json({ status: "error", message: "Not found" }, 404)
  }
  return c.json({ status: "error", message: "Upstream unavailable" }, 502)
}
app.get("/api/v1/streams/alloha", allohaStreamHandler)
app.get("/api/v2/streams/alloha", allohaStreamHandler)

// Legacy Stream Configuration Endpoint (kept for backward compatibility with older clients
// until DISABLE_CLIENT_STREAM_TOKENS=true is enabled in Vercel env after client migration).
const streamConfigHandler = (c: any) => {
  c.header("Cache-Control", "private, no-store, must-revalidate")
  if (config.alloha.disableClientTokenDistribution) {
    return c.json({ status: "error", message: "Stream token distribution is retired. Update the app." }, 410)
  }
  return c.json({
    status: "success",
    data: {
      tokens: config.alloha.allTokens,
    },
  })
}
app.get("/api/v1/config/streams", streamConfigHandler)
app.get("/api/v2/config/streams", streamConfigHandler)

const VALID_TMDB_IMAGE_SIZES = new Set([
  "w45", "w92", "w154", "w185", "w300", "w342", "w500", "w780", "w1280", "h632", "original",
])
const VALID_TMDB_IMAGE_PATH = /^\/[a-zA-Z0-9_.-]+\.(jpg|jpeg|png|webp|svg)$/i
const PROXY_TMDB_IMAGE_URL_RE = /\/api\/v1\/images\/tmdb\/(w45|w92|w154|w185|w300|w342|w500|w780|w1280|h632|original)(\/[a-zA-Z0-9_.-]+\.(?:jpg|jpeg|png|webp|svg))(?:\?.*)?$/i

/**
 * Unwraps any internal proxy image URL (api.slooshapp.ru, api.sloosh.workers.dev,
 * api-sloosh.vercel.app) back to its canonical upstream TMDB URL so server-side
 * handlers never make hairpin self-requests and always share one NVMe cache key.
 */
export function normalizeUpstreamImageUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  const match = trimmed.match(PROXY_TMDB_IMAGE_URL_RE)
  if (match) {
    return `https://image.tmdb.org/t/p/${match[1]}${match[2]}`
  }
  return trimmed
}

function respondImageNotFound(c: any, message: string) {
  c.header("Cache-Control", "public, max-age=300, s-maxage=300")
  return c.text(message, 404)
}

function respondImageUpstreamError(c: any, message: string) {
  c.header("Cache-Control", "no-store")
  return c.text(message, 502)
}

type ImageFetchOutcome =
  | { kind: "ok"; body: Uint8Array; contentType: string }
  | { kind: "not_found" }
  | { kind: "upstream_error" }

type StreamImageOutcome =
  | { kind: "ok"; response: Response }
  | { kind: "not_found" }
  | { kind: "upstream_error" }

const IMAGE_UPSTREAM_HEADERS = {
  "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15",
  "Referer": "https://www.themoviedb.org/",
}

// Direct streaming proxy helper with optional NVMe disk caching, retry & in-flight deduplication
const inFlightImageFetches = new Map<string, Promise<ImageFetchOutcome>>()

async function fetchImageBytesDeduped(rawUrl: string): Promise<ImageFetchOutcome> {
  const url = normalizeUpstreamImageUrl(rawUrl)
  const existing = inFlightImageFetches.get(url)
  if (existing) return existing

  const promise = (async (): Promise<ImageFetchOutcome> => {
    const maxAttempts = 2
    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          const res = await fetch(url, {
            headers: IMAGE_UPSTREAM_HEADERS,
            signal: AbortSignal.timeout(6000),
          })
          if (res.status === 404 || res.status === 410) {
            return { kind: "not_found" }
          }
          if (!res.ok) {
            if (attempt < maxAttempts && (res.status === 429 || res.status >= 500)) {
              await new Promise((r) => setTimeout(r, 150))
              continue
            }
            return { kind: "upstream_error" }
          }
          const contentType = res.headers.get("content-type") || "image/jpeg"
          const arrayBuf = await res.arrayBuffer()
          if (arrayBuf.byteLength === 0) {
            if (attempt < maxAttempts) {
              await new Promise((r) => setTimeout(r, 150))
              continue
            }
            return { kind: "upstream_error" }
          }
          return { kind: "ok", body: new Uint8Array(arrayBuf), contentType }
        } catch {
          if (attempt < maxAttempts) {
            await new Promise((r) => setTimeout(r, 150))
            continue
          }
          return { kind: "upstream_error" }
        }
      }
      return { kind: "upstream_error" }
    } finally {
      inFlightImageFetches.delete(url)
    }
  })()

  inFlightImageFetches.set(url, promise)
  return promise
}

async function streamImageFromUrl(rawUrl: string): Promise<StreamImageOutcome> {
  const url = normalizeUpstreamImageUrl(rawUrl)
  const diskCache = getRuntimeAdapters().imageCache
  if (diskCache) {
    const cached = await diskCache.get(url).catch(() => null)
    if (cached) {
      const body = new Uint8Array(cached.body)
      return {
        kind: "ok",
        response: new Response(body, {
          status: 200,
          headers: {
            "Content-Type": cached.contentType,
            "Content-Length": String(body.byteLength),
            "Cache-Control": "public, max-age=31536000, immutable",
            "Access-Control-Allow-Origin": "*",
            "X-Image-Cache": "HIT",
          },
        }),
      }
    }

    const fetched = await fetchImageBytesDeduped(url)
    if (fetched.kind !== "ok") return fetched
    void diskCache.set(url, fetched.body, fetched.contentType).catch(() => {})
    const body = new Uint8Array(fetched.body)
    return {
      kind: "ok",
      response: new Response(body, {
        status: 200,
        headers: {
          "Content-Type": fetched.contentType,
          "Content-Length": String(body.byteLength),
          "Cache-Control": "public, max-age=31536000, immutable",
          "Access-Control-Allow-Origin": "*",
          "X-Image-Cache": "MISS",
        },
      }),
    }
  }

  const maxAttempts = 2
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetch(url, {
        headers: IMAGE_UPSTREAM_HEADERS,
        signal: AbortSignal.timeout(6000),
      })
      if (res.status === 404 || res.status === 410) {
        return { kind: "not_found" }
      }
      if (!res.ok) {
        if (attempt < maxAttempts && (res.status === 429 || res.status >= 500)) {
          await new Promise((r) => setTimeout(r, 150))
          continue
        }
        return { kind: "upstream_error" }
      }
      const contentType = res.headers.get("content-type") || "image/jpeg"
      const headers: Record<string, string> = {
        "Content-Type": contentType,
        "Cache-Control": "public, max-age=31536000, immutable",
        "Access-Control-Allow-Origin": "*",
      }
      const contentLength = res.headers.get("content-length")
      if (contentLength) {
        headers["Content-Length"] = contentLength
      }
      return {
        kind: "ok",
        response: new Response(res.body, {
          status: 200,
          headers,
        }),
      }
    } catch {
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 150))
        continue
      }
      return { kind: "upstream_error" }
    }
  }
  return { kind: "upstream_error" }
}

// TMDB Image Proxy: streams any TMDB image with long-term Edge/NVMe caching
app.get("/api/v1/images/tmdb/:size/*", async (c) => {
  const size = c.req.param("size")
  const prefix = `/api/v1/images/tmdb/${size}`
  const imagePath = c.req.path.startsWith(prefix) ? c.req.path.slice(prefix.length) : ""
  if (!VALID_TMDB_IMAGE_SIZES.has(size) || !VALID_TMDB_IMAGE_PATH.test(imagePath) || imagePath.includes("..")) {
    return c.text("Bad request", 400)
  }

  const tmdbUrl = `https://image.tmdb.org/t/p/${size}${imagePath}`
  const outcome = await streamImageFromUrl(tmdbUrl)
  if (outcome.kind === "ok") return outcome.response
  if (outcome.kind === "upstream_error") {
    return respondImageUpstreamError(c, "Image upstream temporarily unavailable")
  }
  return respondImageNotFound(c, "Image not found")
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
  if (isNaN(id) || id <= 0 || id > 100_000_000) return respondImageNotFound(c, "Not found")

  const notFoundKey = `logo:${paramId}`
  if (imageNotFoundCache.has(notFoundKey)) return respondImageNotFound(c, "Logo not found")

  const isSmall = size === "small" || size === "w300" || size === "w185" || size === "w154"
  const targetLogoUrl = (url: string) => {
    if (!url) return url
    const canonical = normalizeUpstreamImageUrl(url)
    if (isSmall) {
      return canonical.replace("/original/", "/w300/").replace(/\/w\d+\//, "/w300/")
    }
    return canonical
  }

  let sawUpstreamError = false

  // 1. Curated artwork override
  await fetchRemoteOverridesIfNeeded()
  const override = getOverride(paramId) || getOverride(rawId) || getOverride(id)
  if (override?.logoUrl) {
    const outcome = await streamImageFromUrl(targetLogoUrl(override.logoUrl))
    if (outcome.kind === "ok") return outcome.response
    if (outcome.kind === "upstream_error") sawUpstreamError = true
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
      const outcome = await streamImageFromUrl(targetLogoUrl(cached.logo))
      if (outcome.kind === "ok") return outcome.response
      if (outcome.kind === "upstream_error") sawUpstreamError = true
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
        const outcome = await streamImageFromUrl(targetLogoUrl(item.logo))
        if (outcome.kind === "ok") return outcome.response
        if (outcome.kind === "upstream_error") sawUpstreamError = true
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
            const outcome = await streamImageFromUrl(targetLogoUrl(item.logo))
            if (outcome.kind === "ok") return outcome.response
            if (outcome.kind === "upstream_error") sawUpstreamError = true
          }
        } catch {}
      }
    }
  } catch {}

  if (sawUpstreamError) {
    return respondImageUpstreamError(c, "Logo upstream temporarily unavailable")
  }
  imageNotFoundCache.set(notFoundKey, true)
  return respondImageNotFound(c, "Logo not found")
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
  if (isNaN(id) || id <= 0 || id > 100_000_000) return respondImageNotFound(c, "Not found")

  const notFoundKey = `poster:${paramId}`
  if (imageNotFoundCache.has(notFoundKey)) return respondImageNotFound(c, "Poster not found")

  const targetPosterUrl = (url: string) => {
    if (!url) return url
    const canonical = normalizeUpstreamImageUrl(url)
    if (canonical.includes("/t/p/")) {
      return canonical.replace(/\/t\/p\/[^\/]+/, `/t/p/${size}`)
    }
    return canonical
  }

  let sawUpstreamError = false

  // 1. Curated artwork override
  await fetchRemoteOverridesIfNeeded()
  const override = getOverride(paramId) || getOverride(rawId) || getOverride(id)
  if (override?.textlessPosterUrl) {
    const outcome = await streamImageFromUrl(targetPosterUrl(override.textlessPosterUrl))
    if (outcome.kind === "ok") return outcome.response
    if (outcome.kind === "upstream_error") sawUpstreamError = true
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
      const outcome = await streamImageFromUrl(targetPosterUrl(tp))
      if (outcome.kind === "ok") return outcome.response
      if (outcome.kind === "upstream_error") sawUpstreamError = true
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
    const outcome = await streamImageFromUrl(targetPosterUrl(foundUrl))
    if (outcome.kind === "ok") return outcome.response
    if (outcome.kind === "upstream_error") sawUpstreamError = true
  }

  if (sawUpstreamError) {
    return respondImageUpstreamError(c, "Poster upstream temporarily unavailable")
  }
  imageNotFoundCache.set(notFoundKey, true)
  return respondImageNotFound(c, "Poster not found")
}

app.get("/api/v1/images/posters/:id/textless", handleTextlessPosterRequest)
app.get("/api/v1/images/posters/:id/:size/textless", handleTextlessPosterRequest)

app.get("/api/v1/images/backdrops/:id/:size", async (c) => {
  const rawId = c.req.param("id").replace(/^(tmdb_|kp_)/, "")
  let id = parseInt(rawId, 10)
  if (isNaN(id) || id <= 0 || id > 100_000_000) return respondImageNotFound(c, "Not found")

  const notFoundKey = `backdrop:${id}`
  if (imageNotFoundCache.has(notFoundKey)) return respondImageNotFound(c, "Backdrop not found")

  let sawUpstreamError = false

  const cached = getCached<MediaDetailsDto>(detailsCache, `movie:${id}`)
  if (cached?.backdrop) {
    const outcome = await streamImageFromUrl(cached.backdrop)
    if (outcome.kind === "ok") return outcome.response
    if (outcome.kind === "upstream_error") sawUpstreamError = true
  }

  try {
    const movie = await tmdb.getMovieDetails(id)
    if (movie.backdrop) {
      const outcome = await streamImageFromUrl(movie.backdrop)
      if (outcome.kind === "ok") return outcome.response
      if (outcome.kind === "upstream_error") sawUpstreamError = true
    }
  } catch {
    const tmdbId = await resolveTmdbIdByKp(id)
    if (tmdbId) {
      try {
        const movie = await tmdb.getMovieDetails(tmdbId)
        if (movie.backdrop) {
          const outcome = await streamImageFromUrl(movie.backdrop)
          if (outcome.kind === "ok") return outcome.response
          if (outcome.kind === "upstream_error") sawUpstreamError = true
        }
      } catch {}
    }
  }

  if (sawUpstreamError) {
    return respondImageUpstreamError(c, "Backdrop upstream temporarily unavailable")
  }
  imageNotFoundCache.set(notFoundKey, true)
  return respondImageNotFound(c, "Backdrop not found")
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
