import type { Context, Next } from "hono"
import { getRuntimeAdapters } from "../services/runtimeAdapters"

/**
 * Best-effort in-memory sliding-window rate limiter (per edge isolate).
 * Keys off the authenticated Firebase UID with an IP fallback, so abuse by a single
 * account or host is throttled even when individual isolates see different traffic.
 * The Cloudflare gateway can layer stricter global limits on top later.
 */

interface Bucket {
  timestamps: number[]
}

const buckets = new Map<string, Bucket>()
const CLEANUP_INTERVAL_MS = 60_000
let lastCleanup = 0

function cleanup(now: number) {
  if (now - lastCleanup < CLEANUP_INTERVAL_MS) return
  lastCleanup = now
  for (const [key, bucket] of buckets) {
    if (bucket.timestamps.length === 0 || now - bucket.timestamps[bucket.timestamps.length - 1] > 120_000) {
      buckets.delete(key)
    }
  }
}

function limitForPath(path: string): { max: number; windowMs: number } {
  if (path.includes("/config/")) return { max: 10, windowMs: 60_000 } // legacy balancer token pool
  if (path.includes("/streams/")) return { max: 60, windowMs: 60_000 } // server-side Alloha proxy
  if (path.includes("/scrapers/")) return { max: 20, windowMs: 60_000 } // scraper payloads
  if (path.startsWith("/api/v1/images/tmdb/")) return { max: 1500, windowMs: 60_000 } // direct TMDB image proxy (fast catalog scroll)
  if (path.startsWith("/api/v1/images/")) return { max: 400, windowMs: 60_000 } // dynamic logo/poster/backdrop lookup
  return { max: 300, windowMs: 60_000 } // catalog & details
}

export async function rateLimitMiddleware(c: Context, next: Next): Promise<void | Response> {
  const { max, windowMs } = limitForPath(c.req.path)
  const authUser = c.get("authUser") as any
  const uid = authUser?.sub
  const ip =
    c.req.header("cf-connecting-ip")?.trim() ||
    c.req.header("x-vercel-forwarded-for")?.split(",")[0]?.trim() ||
    c.req.header("x-real-ip")?.trim() ||
    c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ||
    "unknown"
  const key = `${uid ? `uid:${uid}` : `ip:${ip}`}:${c.req.path.split("/").slice(0, 5).join("/")}`

  const redisRateLimit = getRuntimeAdapters().rateLimit
  if (redisRateLimit) {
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
