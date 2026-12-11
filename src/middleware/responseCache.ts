import type { Context, Next } from "hono"
import {
  getRuntimeAdapters,
  isPathCacheable,
  resolveResponseCachePolicy,
  type CachedHttpEntry,
} from "../services/runtimeAdapters"

const inFlightRevalidations = new Set<string>()
const MAX_CACHEABLE_BODY_BYTES = 2 * 1024 * 1024 // 2 MB guard

function buildCanonicalRequestKey(rawUrl: string): string {
  const url = new URL(rawUrl)
  const params = Array.from(url.searchParams.entries()).sort(([aK, aV], [bK, bV]) => {
    if (aK !== bK) return aK.localeCompare(bK)
    return aV.localeCompare(bV)
  })
  const canonicalQuery = params
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&")
  return canonicalQuery ? `${url.pathname}?${canonicalQuery}` : url.pathname
}

function buildCachedResponse(entry: CachedHttpEntry, cacheStatus: string): Response {
  const headers = new Headers()
  headers.set("Content-Type", entry.contentType || "application/json; charset=UTF-8")
  headers.set("X-Cache", cacheStatus)
  headers.set("X-Powered-By", "sloosh-server")
  headers.set("Vary", "Accept-Encoding")
  const remainingFresh = Math.max(0, Math.floor((entry.freshUntil - Date.now()) / 1000))
  const staleWindow = Math.max(60, Math.floor((entry.staleUntil - entry.freshUntil) / 1000))
  headers.set(
    "Cache-Control",
    `public, max-age=${Math.min(remainingFresh, 300)}, s-maxage=${Math.min(remainingFresh, 600)}, stale-while-revalidate=${staleWindow}`
  )
  return new Response(entry.body, {
    status: entry.status,
    headers,
  })
}

/**
 * Transparent Redis-backed SWR + stale-if-error cache middleware.
 * No-op when no `responseCache` adapter is registered (e.g. Vercel Edge or mock tests).
 */
export function createResponseCacheMiddleware(
  appFetch?: (req: Request) => Promise<Response>
) {
  return async function responseCacheMiddleware(c: Context, next: Next): Promise<void | Response> {
    const adapter = getRuntimeAdapters().responseCache
    if (!adapter) {
      return next()
    }

    // Admin artwork override writes invalidate the response cache immediately via epoch bump.
    if (c.req.method !== "GET" && c.req.path.includes("/overrides")) {
      await next()
      if (c.res.status >= 200 && c.res.status < 300) {
        await adapter.bumpEpoch().catch(() => {})
      }
      return
    }

    if (c.req.method !== "GET" || !isPathCacheable(c.req.path)) {
      return next()
    }

    // Internal background revalidation request bypasses cache read and writes fresh response.
    const isInternalRevalidate = c.req.header("x-sloosh-revalidate") === "1"

    const epoch = await adapter.getEpoch().catch(() => "0")
    const canonicalPath = buildCanonicalRequestKey(c.req.url)
    const cacheKey = `e${epoch}:${canonicalPath}`
    const now = Date.now()

    let staleCandidate: CachedHttpEntry | null = null

    if (!isInternalRevalidate) {
      const cached = await adapter.get(cacheKey).catch(() => null)
      if (cached && cached.status === 200) {
        if (now < cached.freshUntil) {
          return buildCachedResponse(cached, "HIT")
        }
        if (now < cached.staleUntil) {
          staleCandidate = cached
          if (!inFlightRevalidations.has(cacheKey)) {
            inFlightRevalidations.add(cacheKey)
            const reqUrl = c.req.url
            const authHeader = c.req.header("Authorization") || c.req.header("authorization") || ""
            if (appFetch) {
              void (async () => {
                try {
                  const bgHeaders = new Headers({
                    "x-sloosh-revalidate": "1",
                    Accept: "application/json",
                  })
                  if (authHeader) bgHeaders.set("Authorization", authHeader)
                  await appFetch(new Request(reqUrl, { method: "GET", headers: bgHeaders }))
                } catch {
                  // Background refresh errors are ignored; stale entry remains valid until staleUntil.
                } finally {
                  inFlightRevalidations.delete(cacheKey)
                }
              })()
            } else {
              inFlightRevalidations.delete(cacheKey)
            }
          }
          return buildCachedResponse(cached, "STALE")
        }
        // Keep expired entry in memory for stale-if-error fallback on upstream 5xx.
        staleCandidate = cached
      }
    }

    await next()

    if (c.res.status === 200) {
      const contentType = c.res.headers.get("content-type") || ""
      if (contentType.includes("application/json")) {
        try {
          const cloned = c.res.clone()
          const bodyText = await cloned.text()
          if (bodyText.length > 0 && bodyText.length <= MAX_CACHEABLE_BODY_BYTES) {
            const policy = resolveResponseCachePolicy(c.req.path, bodyText)
            if (policy) {
              const storedAt = Date.now()
              const entry: CachedHttpEntry = {
                status: 200,
                body: bodyText,
                contentType,
                storedAt,
                freshUntil: storedAt + policy.freshSec * 1000,
                staleUntil: storedAt + policy.staleSec * 1000,
              }
              const redisTtlSec = Math.min(policy.staleSec + 3600, 7 * 24 * 3600)
              await adapter.set(cacheKey, entry, redisTtlSec).catch(() => {})
            }
          }
        } catch {
          // Never fail the request if caching throws
        }
      }
      if (!c.res.headers.has("X-Cache")) {
        c.header("X-Cache", isInternalRevalidate ? "REVALIDATED" : "MISS")
      }
      return
    }

    // Stale-if-error: if upstream failed with 5xx, serve stale cached copy if available.
    if (c.res.status >= 500 && staleCandidate) {
      c.res = buildCachedResponse(staleCandidate, "STALE-IF-ERROR")
    }
  }
}
