import { Hono } from "hono"
import { cors } from "hono/cors"
import { logger } from "hono/logger"
import { config } from "./config"
import { mediaRouter } from "./routes/media"
import { searchRouter } from "./routes/search"
import { categoriesRouter } from "./routes/categories"
import voiceoversRouter from "./routes/voiceovers"
import { tmdb, TmdbHttpError, clearTmdbSubrequestCache } from "./services/tmdb"
import { lookupAllohaCatalog, resolveTmdbInfoByKp } from "./services/alloha"
import { KP_IDENTITY_CONTRACT_VERSION, isKpIdentityResponsePath, requireKpIdentity } from "./services/typedKpIdentity"
import { listCache, detailsCache, imageNotFoundCache, getCached, setCached } from "./services/cache"
import { getOverride, fetchRemoteOverridesIfNeeded, setOverridesInvalidator } from "./services/overrides"
import { clearSearchCaches } from "./search/cache"
import { securityMiddleware } from "./middleware/security"
import { rateLimitMiddleware } from "./middleware/rateLimit"
import { createResponseCacheMiddleware, computeWeakEtag, matchesIfNoneMatch } from "./middleware/responseCache"
import { getRuntimeAdapters, type ImageDiskCacheAdapter } from "./services/runtimeAdapters"
import type { MediaDetailsDto } from "./types/models"

const app = new Hono()
const startedAtMs = Date.now()

// Whenever the 60s Firebase RTDB background poll detects changed artwork overrides,
// invalidate in-memory caches and bump the Redis response-cache epoch so stale art clears immediately.
setOverridesInvalidator(() => {
  listCache.clear()
  detailsCache.clear()
  imageNotFoundCache.clear()
  clearSearchCaches()
  clearTmdbSubrequestCache()
  void getRuntimeAdapters().responseCache?.bumpEpoch().catch(() => {})
})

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
  // Attach outside the API cache/auth middleware so a verified runtime marks
  // both origin responses and its corrected KP cache hits (including 304).
  // An older edge response lacking this marker must not attest the contract.
  if ((c.req.method === "GET" || c.req.method === "HEAD") && isKpIdentityResponsePath(c.req.path)) {
    c.header("X-Sloosh-KP-Identity", KP_IDENTITY_CONTRACT_VERSION)
  }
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
  // Marker is intentionally nonsecret and must come from the serving runtime.
  c.header("X-Sloosh-KP-Identity", KP_IDENTITY_CONTRACT_VERSION)
  c.header("Cache-Control", "no-store")
  const adapters = getRuntimeAdapters()
  const redisStatus = adapters.responseCache
    ? ((await adapters.responseCache.ping().catch(() => false)) ? "ok" : "degraded")
    : "disabled"
  const imageCacheStats = adapters.imageCache
    ? await adapters.imageCache.stats().catch(() => ({ enabled: true, files: 0, bytes: 0 }))
    : { enabled: false, files: 0, bytes: 0 }

  const prewarmerStatus = adapters.getPrewarmerStats?.() ?? null
  const wsStats = adapters.getWsStats?.() ?? null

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
    ...(wsStats ? { ws: wsStats } : {}),
    ...(prewarmerStatus ? { prewarmer: prewarmerStatus } : {}),
  })
})

// Dynamic remote endpoint.json mirror (lets iOS clients bootstrap directly from our own domain without GitHub)
let cachedEndpointJson: { text: string; etag: string; fetchedAt: number } | null = null
let inFlightEndpointRefresh: Promise<void> | null = null
let lastEndpointRefreshFailedAt = 0
const ENDPOINT_FAIL_BACKOFF_MS = 30_000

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
        cachedEndpointJson = { text, etag: computeWeakEtag(text), fetchedAt: Date.now() }
        lastEndpointRefreshFailedAt = 0
        return
      }
    } catch {
      // Try next mirror
    }
  }
  lastEndpointRefreshFailedAt = Date.now()
}

app.get("/endpoint.json", async (c) => {
  const now = Date.now()
  if (!cachedEndpointJson) {
    if (now - lastEndpointRefreshFailedAt >= ENDPOINT_FAIL_BACKOFF_MS) {
      if (!inFlightEndpointRefresh) {
        inFlightEndpointRefresh = refreshEndpointJsonCache().finally(() => {
          inFlightEndpointRefresh = null
        })
      }
      await inFlightEndpointRefresh
    }
  } else if (
    now - cachedEndpointJson.fetchedAt > 60_000 &&
    now - lastEndpointRefreshFailedAt >= ENDPOINT_FAIL_BACKOFF_MS &&
    !inFlightEndpointRefresh
  ) {
    // Non-blocking SWR refresh once warm
    inFlightEndpointRefresh = refreshEndpointJsonCache().finally(() => {
      inFlightEndpointRefresh = null
    })
    void inFlightEndpointRefresh
  }

  if (cachedEndpointJson) {
    const etag = cachedEndpointJson.etag
    const headers: Record<string, string> = {
      "Cache-Control": "public, max-age=60, s-maxage=60",
      ETag: etag,
      Vary: "Accept-Encoding",
    }
    if (matchesIfNoneMatch(c.req.header("if-none-match"), etag)) {
      return new Response(null, { status: 304, headers })
    }
    return new Response(cachedEndpointJson.text, {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=UTF-8",
        ...headers,
      },
    })
  }

  const publicApiBase = (process.env.PUBLIC_API_BASE_URL || "").trim()
  if (publicApiBase) {
    const fallbackBody = JSON.stringify({
      apiBaseUrl: publicApiBase,
      imagesBaseUrl: publicApiBase,
      fallbackUrls: ["https://api-sloosh.vercel.app", "https://api.sloosh.workers.dev"],
      balancerBaseUrl: config.alloha.baseUrl,
      notice: null,
      mediaOverrides: {},
      updatedAt: new Date().toISOString(),
    })
    return new Response(fallbackBody, {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=UTF-8",
        "Cache-Control": "public, max-age=30, s-maxage=30",
      },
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
    const path = c.req.path
    const isImageRoute = path.startsWith("/api/v1/images/") || path.startsWith("/api/v2/images/")
    if (!isImageRoute) {
      // Only vary on Accept-Encoding for compressible text/JSON responses; binary images must not
      // carry Vary: Accept-Encoding because iOS CFURLCache manual lookups omit Accept-Encoding.
      c.header("Vary", "Accept-Encoding")
    }
    c.header("X-Powered-By", "sloosh-edge")
    if (!c.res.headers.has("Cache-Control")) {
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
app.route("/api/v1", voiceoversRouter)
app.route("/api/v2", voiceoversRouter)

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
const MAX_IMAGE_BYTES = 10 * 1024 * 1024 // 10 MB memory cap per image
const IMMUTABLE_IMAGE_CACHE_CONTROL = "public, max-age=31536000, immutable"
const MUTABLE_IMAGE_CACHE_CONTROL = "public, max-age=300, stale-while-revalidate=86400"
const YT_THUMB_CACHE_CONTROL = "public, max-age=604800, s-maxage=604800, stale-while-revalidate=2592000"
const VALID_YT_VIDEO_ID = /^[A-Za-z0-9_-]{11}$/
const VALID_YT_THUMB_QUALITIES = new Set([
  "default",
  "mqdefault",
  "hqdefault",
  "sddefault",
  "maxresdefault",
])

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

function isTmdbNotFound(err: unknown): boolean {
  return err instanceof TmdbHttpError && err.status === 404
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

async function readBoundedBytes(res: Response, maxBytes: number): Promise<Uint8Array | null> {
  const clHeader = res.headers.get("content-length")
  if (clHeader) {
    const expected = parseInt(clHeader, 10)
    if (Number.isFinite(expected) && expected > maxBytes) {
      await res.body?.cancel().catch(() => {})
      return null
    }
  }

  if (!res.body) {
    const ab = await res.arrayBuffer()
    if (ab.byteLength === 0 || ab.byteLength > maxBytes) return null
    return new Uint8Array(ab)
  }

  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        return null
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }

  if (total === 0) return null
  if (chunks.length === 1) return chunks[0]
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

// Direct streaming proxy helper with optional NVMe disk caching, retry & single-flight deduplication
const inFlightImageFetches = new Map<string, Promise<ImageFetchOutcome>>()

async function fetchImageBytesDeduped(
  rawUrl: string,
  diskCache?: ImageDiskCacheAdapter,
): Promise<ImageFetchOutcome> {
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
          const bytes = await readBoundedBytes(res, MAX_IMAGE_BYTES)
          if (!bytes) {
            if (attempt < maxAttempts && !res.headers.get("content-length")) {
              await new Promise((r) => setTimeout(r, 150))
              continue
            }
            return { kind: "upstream_error" }
          }
          // Write to NVMe disk cache ONCE inside the single-flight leader so N concurrent
          // requests never perform N parallel writes or N× inflate cachedStats.
          if (diskCache) {
            void diskCache.set(url, bytes, contentType).catch(() => {})
          }
          return { kind: "ok", body: bytes, contentType }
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

type WebBodyInit = ConstructorParameters<typeof Response>[0]

async function streamImageFromUrl(
  rawUrl: string,
  options?: { cacheControl?: string; skipDiskCache?: boolean; upstreamHeaders?: Record<string, string> },
): Promise<StreamImageOutcome> {
  const url = normalizeUpstreamImageUrl(rawUrl)
  const cacheControl = options?.cacheControl ?? IMMUTABLE_IMAGE_CACHE_CONTROL
  const upstreamHeaders = options?.upstreamHeaders ?? IMAGE_UPSTREAM_HEADERS
  const diskCache = options?.skipDiskCache ? undefined : getRuntimeAdapters().imageCache
  if (diskCache) {
    const cached = await diskCache.get(url).catch(() => null)
    if (cached) {
      return {
        kind: "ok",
        response: new Response(cached.body as unknown as WebBodyInit, {
          status: 200,
          headers: {
            "Content-Type": cached.contentType,
            "Content-Length": String(cached.body.byteLength),
            "Cache-Control": cacheControl,
            "Access-Control-Allow-Origin": "*",
            "X-Image-Cache": "HIT",
          },
        }),
      }
    }

    const fetched = await fetchImageBytesDeduped(url, diskCache)
    if (fetched.kind !== "ok") return fetched
    return {
      kind: "ok",
      response: new Response(fetched.body as unknown as WebBodyInit, {
        status: 200,
        headers: {
          "Content-Type": fetched.contentType,
          "Content-Length": String(fetched.body.byteLength),
          "Cache-Control": cacheControl,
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
        headers: upstreamHeaders,
        signal: AbortSignal.timeout(6000),
      })
      if (res.status === 404 || res.status === 410) {
        await res.body?.cancel().catch(() => {})
        return { kind: "not_found" }
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {})
        if (attempt < maxAttempts && (res.status === 429 || res.status >= 500)) {
          await new Promise((r) => setTimeout(r, 150))
          continue
        }
        return { kind: "upstream_error" }
      }
      const contentType = res.headers.get("content-type") || "image/jpeg"
      const headers: Record<string, string> = {
        "Content-Type": contentType,
        "Cache-Control": cacheControl,
        "Access-Control-Allow-Origin": "*",
      }
      if (options?.skipDiskCache) {
        headers["X-Image-Cache"] = "PASS"
      }
      const contentLength = res.headers.get("content-length")
      if (contentLength) {
        const expected = parseInt(contentLength, 10)
        if (Number.isFinite(expected) && expected > MAX_IMAGE_BYTES) {
          await res.body?.cancel().catch(() => {})
          return { kind: "upstream_error" }
        }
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
  const outcome = await streamImageFromUrl(tmdbUrl, { cacheControl: IMMUTABLE_IMAGE_CACHE_CONTROL })
  if (outcome.kind === "ok") return outcome.response
  if (outcome.kind === "upstream_error") {
    return respondImageUpstreamError(c, "Image upstream temporarily unavailable")
  }
  return respondImageNotFound(c, "Image not found")
})

// YouTube Trailer Thumbnail Pass-Through Proxy: streams directly without storing on VPS disk.
const handleYouTubeThumbnailRequest = async (c: any) => {
  const videoId = (c.req.param("videoId") || "").trim()
  const rawFile = (c.req.param("file") || "hqdefault.jpg").trim()
  const quality = rawFile.replace(/\.jpg$/i, "")

  if (!VALID_YT_VIDEO_ID.test(videoId) || !VALID_YT_THUMB_QUALITIES.has(quality)) {
    return c.text("Bad request", 400)
  }

  const ytHeaders = {
    "User-Agent": IMAGE_UPSTREAM_HEADERS["User-Agent"],
    "Accept": "image/jpeg,image/webp,image/*;q=0.8",
  }

  const primaryUrl = `https://i.ytimg.com/vi/${videoId}/${quality}.jpg`
  let outcome = await streamImageFromUrl(primaryUrl, {
    cacheControl: YT_THUMB_CACHE_CONTROL,
    skipDiskCache: true,
    upstreamHeaders: ytHeaders,
  })

  // Many trailers lack maxresdefault/sddefault; transparently fall back to hqdefault.
  if (outcome.kind === "not_found" && (quality === "maxresdefault" || quality === "sddefault")) {
    const fallbackUrl = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`
    outcome = await streamImageFromUrl(fallbackUrl, {
      cacheControl: YT_THUMB_CACHE_CONTROL,
      skipDiskCache: true,
      upstreamHeaders: ytHeaders,
    })
  }

  if (outcome.kind === "ok") return outcome.response
  if (outcome.kind === "upstream_error") {
    return respondImageUpstreamError(c, "Image upstream temporarily unavailable")
  }
  return respondImageNotFound(c, "Thumbnail not found")
}
app.get("/api/v1/images/yt/:videoId", handleYouTubeThumbnailRequest)
app.get("/api/v1/images/yt/:videoId/:file", handleYouTubeThumbnailRequest)

function resolveValidatedImageSize(raw: string | undefined, kind: "logo" | "poster" | "backdrop"): string | null {
  if (!raw) {
    return kind === "logo" ? "original" : kind === "poster" ? "w500" : "original"
  }
  if (raw === "small") {
    return kind === "logo" ? "w300" : kind === "poster" ? "w342" : "w780"
  }
  if (raw === "large") {
    return kind === "logo" ? "original" : kind === "poster" ? "w780" : "w1280"
  }
  return VALID_TMDB_IMAGE_SIZES.has(raw) ? raw : null
}

function rewriteTmdbSize(url: string, size: string): string {
  if (!url) return url
  const canonical = normalizeUpstreamImageUrl(url)
  if (canonical.includes("/t/p/")) {
    return canonical.replace(/\/t\/p\/[^/]+/, `/t/p/${size}`)
  }
  return canonical
}

function parseTypedMediaParam(paramId: string): {
  id: number
  isTv: boolean
  isMovie: boolean
  isKp: boolean
  mediaType?: "movie" | "tv"
} | null {
  const isTv = paramId.startsWith("tv_")
  const isMovie = paramId.startsWith("movie_")
  const isKp = paramId.startsWith("kp_")
  const rawId = paramId.replace(/^(tmdb_|kp_|tv_|movie_)/, "")
  if (!/^\d+$/.test(rawId)) return null
  const id = parseInt(rawId, 10)
  if (isNaN(id) || id <= 0 || id > 100_000_000) return null
  return {
    id,
    isTv,
    isMovie,
    isKp,
    mediaType: isTv ? "tv" : isMovie ? "movie" : undefined,
  }
}

async function fetchAndCacheTypedDetails(
  id: number,
  mediaType: "movie" | "tv",
): Promise<{ item: MediaDetailsDto | null; upstreamError: boolean }> {
  const key = `${mediaType}:v6:${id}`
  const cached = getCached<MediaDetailsDto>(detailsCache, key)
  if (cached) return { item: cached, upstreamError: false }

  try {
    const item = mediaType === "tv" ? await tmdb.getTvDetails(id) : await tmdb.getMovieDetails(id)
    setCached(detailsCache, key, item)
    return { item, upstreamError: false }
  } catch (err) {
    if (isTmdbNotFound(err)) {
      return { item: null, upstreamError: false }
    }
    return { item: null, upstreamError: true }
  }
}

/**
 * Resolves details for mutable artwork proxy routes while strictly respecting typed `movie_`/`tv_`
 * prefixes (never falling back to the opposite media type or KP lookup for explicitly typed IDs),
 * populating `detailsCache`, and propagating transient upstream errors so 5xx/timeouts never poison 404 caches.
 */
async function resolveDetailsForImageProxy(parsed: {
  id: number
  isTv: boolean
  isMovie: boolean
  isKp: boolean
}): Promise<{ items: MediaDetailsDto[]; sawUpstreamError: boolean }> {
  const items: MediaDetailsDto[] = []
  let sawUpstreamError = false

  if (parsed.isMovie) {
    const res = await fetchAndCacheTypedDetails(parsed.id, "movie")
    if (res.item) items.push(res.item)
    if (res.upstreamError) sawUpstreamError = true
    return { items, sawUpstreamError }
  }

  if (parsed.isTv) {
    const res = await fetchAndCacheTypedDetails(parsed.id, "tv")
    if (res.item) items.push(res.item)
    if (res.upstreamError) sawUpstreamError = true
    return { items, sawUpstreamError }
  }

  if (parsed.isKp) {
    // Resolve only within the KP namespace. A transient failure must not seed
    // the mutable image route's negative cache and hide valid artwork for 10m.
    try {
      const kpInfo = await requireKpIdentity(parsed.id)
      const res = await fetchAndCacheTypedDetails(kpInfo.tmdbId, kpInfo.isTv ? "tv" : "movie")
      if (res.item) items.push(res.item)
      if (res.upstreamError) sawUpstreamError = true
    } catch (err) {
      if (!isTmdbNotFound(err)) sawUpstreamError = true
    }
    return { items, sawUpstreamError }
  }

  // Legacy untyped numeric ID: check movie first, then TV on 404, then KP on 404.
  const movieRes = await fetchAndCacheTypedDetails(parsed.id, "movie")
  if (movieRes.item) {
    items.push(movieRes.item)
    return { items, sawUpstreamError }
  }
  if (movieRes.upstreamError) {
    return { items, sawUpstreamError: true }
  }

  const tvRes = await fetchAndCacheTypedDetails(parsed.id, "tv")
  if (tvRes.item) {
    items.push(tvRes.item)
    return { items, sawUpstreamError }
  }
  if (tvRes.upstreamError) {
    return { items, sawUpstreamError: true }
  }

  try {
    const kpInfo = await resolveTmdbInfoByKp(parsed.id)
    if (kpInfo?.tmdbId && kpInfo.tmdbId !== parsed.id) {
      const kpRes = await fetchAndCacheTypedDetails(kpInfo.tmdbId, kpInfo.isTv ? "tv" : "movie")
      if (kpRes.item) items.push(kpRes.item)
      if (kpRes.upstreamError) sawUpstreamError = true
    }
  } catch {
    sawUpstreamError = true
  }

  return { items, sawUpstreamError }
}

// Mutable ClearLogo Proxy
const handleLogoRequest = async (c: any) => {
  const paramId = c.req.param("id") || ""
  const size = resolveValidatedImageSize(c.req.param("size"), "logo")
  if (!size) return c.text("Bad request", 400)

  const parsed = parseTypedMediaParam(paramId)
  if (!parsed) return respondImageNotFound(c, "Not found")

  const notFoundKey = `logo:${paramId}`
  if (imageNotFoundCache.has(notFoundKey)) return respondImageNotFound(c, "Logo not found")

  let sawUpstreamError = false

  // 1. Curated artwork override (typed)
  await fetchRemoteOverridesIfNeeded()
  const override = getOverride(
    paramId,
    parsed.isKp ? undefined : parsed.id,
    parsed.isKp ? parsed.id : undefined,
    parsed.mediaType,
  )
  if (override?.logoUrl) {
    const outcome = await streamImageFromUrl(rewriteTmdbSize(override.logoUrl, size), {
      cacheControl: MUTABLE_IMAGE_CACHE_CONTROL,
    })
    if (outcome.kind === "ok") return outcome.response
    if (outcome.kind === "upstream_error") sawUpstreamError = true
  }

  // 2. Typed details resolution (cached in detailsCache)
  const resolved = await resolveDetailsForImageProxy(parsed)
  if (resolved.sawUpstreamError) sawUpstreamError = true

  for (const item of resolved.items) {
    if (item.logo) {
      const outcome = await streamImageFromUrl(rewriteTmdbSize(item.logo, size), {
        cacheControl: MUTABLE_IMAGE_CACHE_CONTROL,
      })
      if (outcome.kind === "ok") return outcome.response
      if (outcome.kind === "upstream_error") sawUpstreamError = true
    }
  }

  if (sawUpstreamError) {
    return respondImageUpstreamError(c, "Logo upstream temporarily unavailable")
  }
  imageNotFoundCache.set(notFoundKey, true)
  return respondImageNotFound(c, "Logo not found")
}

app.get("/api/v1/images/logos/:id", handleLogoRequest)
app.get("/api/v1/images/logos/:id/:size", handleLogoRequest)

// Mutable Textless Poster Proxy (for clean catalog cards when logos mode is active)
const handleTextlessPosterRequest = async (c: any) => {
  const paramId = c.req.param("id") || ""
  const size = resolveValidatedImageSize(c.req.param("size"), "poster")
  if (!size) return c.text("Bad request", 400)

  const parsed = parseTypedMediaParam(paramId)
  if (!parsed) return respondImageNotFound(c, "Not found")

  const notFoundKey = `poster:${paramId}`
  if (imageNotFoundCache.has(notFoundKey)) return respondImageNotFound(c, "Poster not found")

  let sawUpstreamError = false

  // 1. Curated artwork override (typed)
  await fetchRemoteOverridesIfNeeded()
  const override = getOverride(
    paramId,
    parsed.isKp ? undefined : parsed.id,
    parsed.isKp ? parsed.id : undefined,
    parsed.mediaType,
  )
  if (override?.textlessPosterUrl) {
    const outcome = await streamImageFromUrl(rewriteTmdbSize(override.textlessPosterUrl, size), {
      cacheControl: MUTABLE_IMAGE_CACHE_CONTROL,
    })
    if (outcome.kind === "ok") return outcome.response
    if (outcome.kind === "upstream_error") sawUpstreamError = true
  }

  // 2. Typed details resolution (prefer textless poster, fallback to same-title standard poster)
  const resolved = await resolveDetailsForImageProxy(parsed)
  if (resolved.sawUpstreamError) sawUpstreamError = true

  let fallbackStandardPoster: string | null = null
  for (const item of resolved.items) {
    const textless = item.textlessPoster || item.textlessPosterUrl
    if (textless) {
      const outcome = await streamImageFromUrl(rewriteTmdbSize(textless, size), {
        cacheControl: MUTABLE_IMAGE_CACHE_CONTROL,
      })
      if (outcome.kind === "ok") return outcome.response
      if (outcome.kind === "upstream_error") sawUpstreamError = true
    }
    if (!fallbackStandardPoster && (item.poster || item.posterUrl)) {
      fallbackStandardPoster = item.poster || item.posterUrl || null
    }
  }

  if (fallbackStandardPoster) {
    const outcome = await streamImageFromUrl(rewriteTmdbSize(fallbackStandardPoster, size), {
      cacheControl: MUTABLE_IMAGE_CACHE_CONTROL,
    })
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

// Mutable Backdrop Proxy
app.get("/api/v1/images/backdrops/:id/:size", async (c) => {
  const paramId = c.req.param("id") || ""
  const size = resolveValidatedImageSize(c.req.param("size"), "backdrop")
  if (!size) return c.text("Bad request", 400)

  const parsed = parseTypedMediaParam(paramId)
  if (!parsed) return respondImageNotFound(c, "Not found")

  const notFoundKey = `backdrop:${paramId}`
  if (imageNotFoundCache.has(notFoundKey)) return respondImageNotFound(c, "Backdrop not found")

  let sawUpstreamError = false

  // 1. Curated artwork override (typed)
  await fetchRemoteOverridesIfNeeded()
  const override = getOverride(
    paramId,
    parsed.isKp ? undefined : parsed.id,
    parsed.isKp ? parsed.id : undefined,
    parsed.mediaType,
  )
  if (override?.backdropUrl) {
    const outcome = await streamImageFromUrl(rewriteTmdbSize(override.backdropUrl, size), {
      cacheControl: MUTABLE_IMAGE_CACHE_CONTROL,
    })
    if (outcome.kind === "ok") return outcome.response
    if (outcome.kind === "upstream_error") sawUpstreamError = true
  }

  // 2. Typed details resolution (cached in detailsCache under movie:v6:/tv:v6:)
  const resolved = await resolveDetailsForImageProxy(parsed)
  if (resolved.sawUpstreamError) sawUpstreamError = true

  for (const item of resolved.items) {
    const bd = item.backdrop || item.backdropUrl
    if (bd) {
      const outcome = await streamImageFromUrl(rewriteTmdbSize(bd, size), {
        cacheControl: MUTABLE_IMAGE_CACHE_CONTROL,
      })
      if (outcome.kind === "ok") return outcome.response
      if (outcome.kind === "upstream_error") sawUpstreamError = true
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

// Error Handler (never leak raw internal error messages / upstream URLs)
app.onError((err, c) => {
  console.error("Server Error:", err)
  return c.json({ status: "error", message: "Internal server error" }, 500)
})

export default app
