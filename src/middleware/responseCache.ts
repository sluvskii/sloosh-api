import type { Context, Next } from "hono"
import {
  getInternalRevalidateHeaderValue,
  getRuntimeAdapters,
  INTERNAL_REVALIDATE_HEADER,
  isPathCacheable,
  isTrustedInternalRevalidation,
  resolveResponseCachePolicy,
  type CachedHttpEntry,
} from "../services/runtimeAdapters"

const inFlightRevalidations = new Set<string>()
const revalidationBackoff = new Map<string, number>()
const MAX_CONCURRENT_REVALIDATIONS = 8
const MAX_BACKOFF_ENTRIES = 2000
const REVALIDATION_FAILURE_BACKOFF_MS = 30_000
const MAX_CACHEABLE_BODY_BYTES = 2 * 1024 * 1024 // 2 MB guard
export const SHORT_CACHE_TTL_CONTEXT_KEY = "shortCacheTtlSec"

const PRESERVED_CACHE_HEADERS = [
  "x-search-contract",
  "x-search-source",
  "x-search-ttl",
  "x-search-sort-scope",
]

interface CoalescedMissResult {
  entry?: CachedHttpEntry
  status: number
  body?: string
  contentType?: string
  headers?: Record<string, string>
}

const inFlightMisses = new Map<string, Promise<CoalescedMissResult>>()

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

/**
 * Older releases could serve and persist the wrong title under an explicit KP
 * URL. Fence only those affected keys; old entries expire naturally and every
 * unrelated cache family, rate limit, vote and global epoch remains untouched.
 */
function identityCacheNamespace(path: string): string {
  let decodedPath = path
  try { decodedPath = decodeURIComponent(path) } catch { /* malformed URL */ }
  return /^\/api\/v[12]\/(?:movie|tv|media)\/kp_[^/]+(?:\/|$)/.test(decodedPath) ||
    /^\/api\/v[12]\/media\/(?:tv|movie)\/kp_[^/]+(?:\/|$)/.test(decodedPath)
    ? "kp-identity-v1:" : ""
}

/**
 * Deterministic fast weak ETag (dual FNV-1a 32-bit + length), Web-standard (zero Node imports).
 */
export function computeWeakEtag(body: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (let i = 0; i < body.length; i++) {
    const ch = body.charCodeAt(i)
    h1 ^= ch
    h1 = Math.imul(h1, 0x01000193) >>> 0
    h2 ^= ch + (i & 0xff)
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0
  }
  return `W/"${body.length.toString(36)}-${h1.toString(36)}${h2.toString(36)}"`
}

function stripWeakPrefix(tag: string): string {
  const trimmed = tag.trim()
  return trimmed.startsWith("W/") || trimmed.startsWith("w/") ? trimmed.slice(2).trim() : trimmed
}

export function matchesIfNoneMatch(ifNoneMatch: string | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false
  const trimmed = ifNoneMatch.trim()
  if (!trimmed) return false
  if (trimmed === "*") return true
  const target = stripWeakPrefix(etag)
  for (const part of trimmed.split(",")) {
    if (stripWeakPrefix(part) === target) return true
  }
  return false
}

function recordRevalidationFailure(cacheKey: string): void {
  const now = Date.now()
  if (revalidationBackoff.size >= MAX_BACKOFF_ENTRIES) {
    for (const [k, until] of revalidationBackoff) {
      if (now >= until) revalidationBackoff.delete(k)
    }
    while (revalidationBackoff.size >= MAX_BACKOFF_ENTRIES) {
      const oldest = revalidationBackoff.keys().next().value
      if (oldest === undefined) break
      revalidationBackoff.delete(oldest)
    }
  }
  revalidationBackoff.set(cacheKey, now + REVALIDATION_FAILURE_BACKOFF_MS)
}

function extractPreservedHeaders(resHeaders: Headers): Record<string, string> | undefined {
  const preserved: Record<string, string> = {}
  let count = 0
  for (const name of PRESERVED_CACHE_HEADERS) {
    const val = resHeaders.get(name)
    if (val !== null) {
      preserved[name] = val
      count += 1
    }
  }
  return count > 0 ? preserved : undefined
}

function buildCachedResponse(
  entry: CachedHttpEntry,
  cacheStatus: string,
  ifNoneMatch?: string
): Response {
  const etag = entry.etag || computeWeakEtag(entry.body)
  const headers = new Headers()
  headers.set("Content-Type", entry.contentType || "application/json; charset=UTF-8")
  headers.set("X-Cache", cacheStatus)
  headers.set("X-Powered-By", "sloosh-server")
  headers.set("Vary", "Accept-Encoding")
  headers.set("ETag", etag)
  if (entry.headers) {
    for (const [k, v] of Object.entries(entry.headers)) {
      headers.set(k, v)
    }
  }
  const remainingFresh = Math.max(0, Math.floor((entry.freshUntil - Date.now()) / 1000))
  const staleWindow = Math.max(60, Math.floor((entry.staleUntil - entry.freshUntil) / 1000))
  headers.set(
    "Cache-Control",
    `public, max-age=${Math.min(remainingFresh, 300)}, s-maxage=${Math.min(remainingFresh, 600)}, stale-while-revalidate=${staleWindow}`
  )

  if (matchesIfNoneMatch(ifNoneMatch, etag)) {
    headers.delete("Content-Type")
    return new Response(null, {
      status: 304,
      headers,
    })
  }

  return new Response(entry.body, {
    status: entry.status,
    headers,
  })
}

function clearTaintedErrorHeaders(resHeaders: Headers): void {
  for (const key of Array.from(resHeaders.keys())) {
    if (
      key !== "access-control-allow-origin" &&
      key !== "access-control-allow-credentials" &&
      key !== "access-control-expose-headers"
    ) {
      resHeaders.delete(key)
    }
  }
}

export function resetResponseCacheMiddlewareStateForTesting(): void {
  inFlightRevalidations.clear()
  revalidationBackoff.clear()
  inFlightMisses.clear()
}

/**
 * Transparent Redis-backed SWR + stale-if-error + single-flight cold-miss cache middleware.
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

    // Only a per-process cryptographic token marks an internal SWR revalidation.
    // External clients sending x-sloosh-revalidate: 1 can never bypass Redis.
    const isInternalRevalidate = isTrustedInternalRevalidation((name) => c.req.header(name))
    const ifNoneMatch = isInternalRevalidate ? undefined : c.req.header("if-none-match")

    const epoch = await adapter.getEpoch().catch(() => "0")
    const canonicalPath = buildCanonicalRequestKey(c.req.url)
    const cacheKey = `e${epoch}:${identityCacheNamespace(c.req.path)}${canonicalPath}`
    const now = Date.now()

    let staleCandidate: CachedHttpEntry | null = null

    if (!isInternalRevalidate) {
      const cached = await adapter.get(cacheKey).catch(() => null)
      if (cached && cached.status === 200) {
        if (now < cached.freshUntil) {
          return buildCachedResponse(cached, "HIT", ifNoneMatch)
        }
        if (now < cached.staleUntil) {
          staleCandidate = cached
          const backoffUntil = revalidationBackoff.get(cacheKey) ?? 0
          if (
            appFetch &&
            !inFlightRevalidations.has(cacheKey) &&
            inFlightRevalidations.size < MAX_CONCURRENT_REVALIDATIONS &&
            now >= backoffUntil
          ) {
            inFlightRevalidations.add(cacheKey)
            const reqUrl = c.req.url
            const authHeader = c.req.header("Authorization") || c.req.header("authorization") || ""
            void (async () => {
              try {
                const bgHeaders = new Headers({
                  [INTERNAL_REVALIDATE_HEADER]: getInternalRevalidateHeaderValue(),
                  Accept: "application/json",
                })
                if (authHeader) bgHeaders.set("Authorization", authHeader)
                const bgRes = await appFetch(new Request(reqUrl, { method: "GET", headers: bgHeaders }))
                if (bgRes.status >= 200 && bgRes.status < 300) {
                  revalidationBackoff.delete(cacheKey)
                } else {
                  recordRevalidationFailure(cacheKey)
                }
              } catch {
                recordRevalidationFailure(cacheKey)
              } finally {
                inFlightRevalidations.delete(cacheKey)
              }
            })()
          }
          return buildCachedResponse(cached, "STALE", ifNoneMatch)
        }
        // Keep expired entry in memory for stale-if-error fallback on upstream 5xx.
        staleCandidate = cached
      }

      // Single-flight cold-miss coalescing: if another request for this exact key is
      // already fetching upstream, await its result instead of stampeding TMDB/Alloha.
      const existingMiss = inFlightMisses.get(cacheKey)
      if (existingMiss) {
        const shared = await existingMiss
        if (shared.entry) {
          return buildCachedResponse(shared.entry, "COALESCED", ifNoneMatch)
        }
        if (shared.status >= 500 && staleCandidate) {
          return buildCachedResponse(staleCandidate, "STALE-IF-ERROR", ifNoneMatch)
        }
        if (shared.body !== undefined) {
          const headers = new Headers()
          if (shared.contentType) headers.set("Content-Type", shared.contentType)
          if (shared.headers) {
            for (const [k, v] of Object.entries(shared.headers)) {
              headers.set(k, v)
            }
          }
          if (shared.status >= 400) {
            headers.set("Cache-Control", "no-store")
          }
          return new Response(shared.body, { status: shared.status, headers })
        }
      }
    }

    const missController: { resolve?: (result: CoalescedMissResult) => void } = {}
    let coalescedResult: CoalescedMissResult = { status: 500 }

    if (!isInternalRevalidate) {
      const missPromise = new Promise<CoalescedMissResult>((resolve) => {
        missController.resolve = resolve
      })
      inFlightMisses.set(cacheKey, missPromise)
    }

    try {
      await next()

      const shortTtlSecRaw = c.get(SHORT_CACHE_TTL_CONTEXT_KEY) as number | undefined

      if (c.res.status === 200) {
        const contentType = c.res.headers.get("content-type") || ""
        let storedEntry: CachedHttpEntry | undefined
        if (contentType.includes("application/json")) {
          try {
            const cloned = c.res.clone()
            const bodyText = await cloned.text()
            if (bodyText.length > 0) {
              const etag = computeWeakEtag(bodyText)
              c.header("ETag", etag)
              const preservedHeaders = extractPreservedHeaders(c.res.headers)
              if (bodyText.length <= MAX_CACHEABLE_BODY_BYTES) {
                let policy = resolveResponseCachePolicy(c.req.path, bodyText)
                if (policy && typeof shortTtlSecRaw === "number" && Number.isFinite(shortTtlSecRaw) && shortTtlSecRaw > 0) {
                  policy = {
                    freshSec: Math.min(policy.freshSec, shortTtlSecRaw),
                    staleSec: Math.min(policy.staleSec, shortTtlSecRaw * 5),
                  }
                }
                if (policy) {
                  const storedAt = Date.now()
                  const entry: CachedHttpEntry = {
                    status: 200,
                    body: bodyText,
                    contentType,
                    storedAt,
                    freshUntil: storedAt + policy.freshSec * 1000,
                    staleUntil: storedAt + policy.staleSec * 1000,
                    etag,
                    headers: preservedHeaders,
                  }
                  storedEntry = entry
                  const redisTtlSec = Math.min(policy.staleSec + 3600, 7 * 24 * 3600)
                  // Fire-and-forget Redis write so client responses never stall on Redis SET
                  void adapter.set(cacheKey, entry, redisTtlSec).catch(() => {})
                }
              }
              coalescedResult = storedEntry
                ? { status: 200, entry: storedEntry }
                : { status: 200, body: bodyText, contentType, headers: preservedHeaders }

              if (!c.res.headers.has("X-Cache")) {
                c.header("X-Cache", isInternalRevalidate ? "REVALIDATED" : "MISS")
              }

              if (!isInternalRevalidate && matchesIfNoneMatch(ifNoneMatch, etag)) {
                const headers304 = new Headers(c.res.headers)
                headers304.delete("Content-Type")
                headers304.delete("Content-Length")
                clearTaintedErrorHeaders(c.res.headers)
                c.res = new Response(null, { status: 304, headers: headers304 })
              }
              return
            }
          } catch {
            // Never fail the request if caching throws
          }
        }
        if (!c.res.headers.has("X-Cache")) {
          c.header("X-Cache", isInternalRevalidate ? "REVALIDATED" : "MISS")
        }
        coalescedResult = { status: c.res.status }
        return
      }

      // Capture non-200 body for any coalesced followers before optional stale-if-error override
      const status = c.res.status
      try {
        const cloned = c.res.clone()
        const errBody = await cloned.text()
        coalescedResult = {
          status,
          body: errBody,
          contentType: c.res.headers.get("content-type") || "application/json",
          headers: extractPreservedHeaders(c.res.headers),
        }
      } catch {
        coalescedResult = { status }
      }

      // Stale-if-error: if upstream failed with 5xx, serve stale cached copy cleanly
      // without leaking error-response headers (e.g. X-Search-Source: error / no-store).
      if (status >= 500 && staleCandidate) {
        clearTaintedErrorHeaders(c.res.headers)
        c.res = buildCachedResponse(staleCandidate, "STALE-IF-ERROR", ifNoneMatch)
      }
    } finally {
      if (missController.resolve) {
        inFlightMisses.delete(cacheKey)
        missController.resolve(coalescedResult)
      }
    }
  }
}
