import type { Context, Next } from "hono"
import { getRuntimeAdapters, isTrustedInternalRevalidation } from "../services/runtimeAdapters"

/**
 * Sliding-window / distributed Redis rate limiter.
 * Keys off the authenticated Firebase UID (or proxy-verified client IP on public image routes)
 * and a normalized route-family bucket so dynamic :id segments and v1/v2 aliases cannot
 * bypass limits or create unbounded Redis/memory keys.
 */

interface Bucket {
  timestamps: number[]
}

const buckets = new Map<string, Bucket>()
const MAX_MEMORY_BUCKETS = 10_000
const CLEANUP_INTERVAL_MS = 60_000
let lastCleanup = 0

function cleanup(now: number) {
  if (now - lastCleanup < CLEANUP_INTERVAL_MS && buckets.size <= MAX_MEMORY_BUCKETS) return
  lastCleanup = now
  for (const [key, bucket] of buckets) {
    if (bucket.timestamps.length === 0 || now - bucket.timestamps[bucket.timestamps.length - 1] > 120_000) {
      buckets.delete(key)
    }
  }
  while (buckets.size > MAX_MEMORY_BUCKETS) {
    const oldest = buckets.keys().next().value
    if (oldest === undefined) break
    buckets.delete(oldest)
  }
}

export interface RateLimitRule {
  bucket: string
  max: number
  windowMs: number
}

/**
 * Normalizes /api/v1/... and /api/v2/... into a fixed bounded set of route buckets,
 * collapsing dynamic IDs (/movie/:id, /tv/:id, /person/:id, /collection/:id, /images/*).
 */
export function resolveRateLimitRule(path: string): RateLimitRule {
  const normalized = path.replace(/^\/api\/v\d+/i, "") || "/"

  if (normalized.includes("/config/")) {
    return { bucket: "config", max: 10, windowMs: 60_000 }
  }
  if (normalized.includes("/streams/")) {
    return { bucket: "streams", max: 60, windowMs: 60_000 }
  }
  if (normalized.includes("/scrapers/")) {
    return { bucket: "scrapers", max: 20, windowMs: 60_000 }
  }
  if (normalized.startsWith("/brand-logos/")) {
    return { bucket: "brand-logos", max: 120, windowMs: 60_000 }
  }
  if (normalized.startsWith("/images/tmdb/")) {
    // Generous limit to prevent false 429s for users sharing carrier CGNAT / Wi-Fi
    return { bucket: "images:tmdb", max: 3000, windowMs: 60_000 }
  }
  if (normalized.startsWith("/images/")) {
    return { bucket: "images:dynamic", max: 1000, windowMs: 60_000 }
  }
  if (normalized.includes("/overrides")) {
    return { bucket: "overrides", max: 120, windowMs: 60_000 }
  }
  if (normalized.startsWith("/voiceovers")) {
    return { bucket: "voiceovers", max: 120, windowMs: 60_000 }
  }
  if (
    normalized.startsWith("/search") ||
    normalized.startsWith("/discover") ||
    normalized.startsWith("/suggestions")
  ) {
    return { bucket: "search", max: 300, windowMs: 60_000 }
  }
  if (
    normalized === "/tv/popular" ||
    normalized === "/tv/top-rated" ||
    normalized === "/movies/popular" ||
    normalized === "/movies/top-rated" ||
    normalized.startsWith("/popular") ||
    normalized.startsWith("/top") ||
    normalized.startsWith("/trending") ||
    normalized.startsWith("/cartoons") ||
    normalized.startsWith("/anime") ||
    normalized.startsWith("/categories") ||
    normalized.startsWith("/collection/")
  ) {
    return { bucket: "catalog", max: 300, windowMs: 60_000 }
  }
  if (
    normalized.startsWith("/movie/") ||
    normalized.startsWith("/tv/") ||
    normalized.startsWith("/media/") ||
    normalized.startsWith("/person/")
  ) {
    return { bucket: "details", max: 300, windowMs: 60_000 }
  }
  return { bucket: "api", max: 300, windowMs: 60_000 }
}

export function extractClientIp(
  headerLookup: (name: string) => string | undefined,
  runtimeName?: string
): string {
  // On direct VPS (node-docker behind Caddy), ONLY trust proxy-overwritten X-Real-IP.
  // Never trust client-spoofable CF-Connecting-IP / X-Vercel-Forwarded-For / leftmost XFF.
  if (runtimeName === "node-docker") {
    const realIp = headerLookup("x-real-ip")?.trim()
    if (realIp) return realIp
    const xff = headerLookup("x-forwarded-for")
    if (xff) {
      const parts = xff.split(",").map((s) => s.trim()).filter(Boolean)
      const rightmost = parts[parts.length - 1]
      if (rightmost) return rightmost
    }
    return "unknown"
  }

  return (
    headerLookup("cf-connecting-ip")?.trim() ||
    headerLookup("x-vercel-forwarded-for")?.split(",")[0]?.trim() ||
    headerLookup("x-real-ip")?.trim() ||
    headerLookup("x-forwarded-for")?.split(",")[0]?.trim() ||
    "unknown"
  )
}

export function clearMemoryRateLimitBucketsForTesting(): void {
  buckets.clear()
  lastCleanup = 0
}

export async function rateLimitMiddleware(c: Context, next: Next): Promise<void | Response> {
  // Trusted internal SWR background revalidations must not double-charge the triggering user
  if (isTrustedInternalRevalidation((name) => c.req.header(name))) {
    await next()
    return
  }

  const { bucket: routeBucket, max, windowMs } = resolveRateLimitRule(c.req.path)
  const adapters = getRuntimeAdapters()
  const authUser = c.get("authUser") as any
  const uid = authUser?.sub
  const ip = extractClientIp((name) => c.req.header(name), adapters.runtimeName)
  const key = `${uid ? `uid:${uid}` : `ip:${ip}`}:${routeBucket}`

  const redisRateLimit = adapters.rateLimit
  // Static immutable TMDB image proxy runs at high burst concurrency (12-20 posters per screen);
  // keep it on the zero-RTT in-memory sliding window so Redis latency never stalls poster delivery.
  if (redisRateLimit && routeBucket !== "images:tmdb") {
    const result = await redisRateLimit.increment(key, windowMs)
    if (result) {
      if (result.count > max) {
        c.header("Retry-After", String(result.resetSec))
        return c.json(
          { status: "error", message: "Too many requests. Please slow down." },
          429
        )
      }
      await next()
      return
    }
  }

  const now = Date.now()
  cleanup(now)

  let bucket = buckets.get(key)
  if (!bucket) {
    bucket = { timestamps: [] }
    buckets.set(key, bucket)
  }

  bucket.timestamps = bucket.timestamps.filter((t) => now - t < windowMs)
  if (bucket.timestamps.length >= max) {
    const retryAfterSec = Math.ceil((windowMs - (now - bucket.timestamps[0])) / 1000)
    c.header("Retry-After", String(Math.max(1, retryAfterSec)))
    return c.json(
      { status: "error", message: "Too many requests. Please slow down." },
      429
    )
  }
  bucket.timestamps.push(now)

  await next()
}
