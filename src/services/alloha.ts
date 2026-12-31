import { LRUCache } from "lru-cache"
import { config } from "../config"
import { estimateObjectBytes } from "./cache"

interface AllohaData {
  id_kp?: number
  id_imdb?: string
  id_tmdb?: number
  name?: string
  iframe?: string
  category?: number
  seasons_count?: number
}

interface AllohaResponse {
  status: string
  data?: AllohaData
  error_info?: string
}

export interface ResolveAllohaOptions {
  imdbId?: string | null
  kpId?: number | null
  title?: string | null
  originalTitle?: string | null
  year?: number | null
  isTv?: boolean
  maxDurationMs?: number
}

interface QueryResult {
  response: AllohaResponse | null
  usedToken: string | null
}

export class AllohaTokenPool {
  private failedTokens = new Map<string, number>()
  private cooldownMs = 5 * 60 * 1000 // 5 minutes cooldown

  getCandidates(): string[] {
    const now = Date.now()
    const all = config.alloha.allTokens
    if (all.length === 0) return []

    const available = all.filter(token => {
      const cooldownUntil = this.failedTokens.get(token)
      if (!cooldownUntil) return true
      if (now >= cooldownUntil) {
        this.failedTokens.delete(token)
        return true
      }
      return false
    })

    if (available.length === 0) {
      // All tokens are on cooldown; reset and retry full list
      this.failedTokens.clear()
      return all
    }

    return available
  }

  markFailed(token: string): void {
    // Only put tokens on cooldown when alternatives exist to rotate to.
    if (config.alloha.allTokens.length <= 1) {
      return
    }
    this.failedTokens.set(token, Date.now() + this.cooldownMs)
    console.warn("[AllohaTokenPool] Provider credential marked failed for 5m cooldown")
  }

  markSuccess(token: string): void {
    if (this.failedTokens.has(token)) {
      this.failedTokens.delete(token)
    }
  }

  reset(): void {
    this.failedTokens.clear()
  }
}

export const tokenPool = new AllohaTokenPool()

function isTokenFailure(httpStatus: number, json: any): boolean {
  if (httpStatus === 401 || httpStatus === 403 || httpStatus === 429 || httpStatus >= 500) {
    return true
  }
  if (json && typeof json === "object") {
    if (json.status === "error") {
      const err = String(json.error_info || "").toLowerCase()
      // "not movie" means the token is HEALTHY and working, but content isn't in Alloha
      if (err.includes("not movie")) {
        return false
      }
      // Explicit token / auth / rate limit failure
      if (
        err.includes("token") ||
        err.includes("limit") ||
        err.includes("block") ||
        err.includes("ban") ||
        err.includes("auth") ||
        err.includes("access")
      ) {
        return true
      }
    }
  }
  return false
}

async function queryAlloha(
  params: Record<string, string | number | undefined>,
  timeoutMs: number = 2200,
  deadlineAt?: number,
): Promise<QueryResult> {
  const candidates = tokenPool.getCandidates()
  if (candidates.length === 0) return { response: null, usedToken: null }
  const clampedTimeoutMs = Math.max(300, Math.min(timeoutMs, 4000))
  // Bound total wall time across ALL candidate tokens so a slow/down upstream never loops N × timeoutMs.
  const effectiveDeadline = deadlineAt ?? Date.now() + Math.min(clampedTimeoutMs * 2, 4500)

  for (const token of candidates) {
    const remaining = effectiveDeadline - Date.now()
    if (remaining < 250) break

    const searchParams = new URLSearchParams()
    searchParams.set("token", token)
    for (const [key, val] of Object.entries(params)) {
      if (val !== undefined && val !== null && val !== "") {
        searchParams.set(key, String(val))
      }
    }

    try {
      const url = `${config.alloha.baseUrl}/?${searchParams.toString()}`
      const res = await fetch(url, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(Math.min(clampedTimeoutMs, remaining)),
      })

      if (!res.ok) {
        if (isTokenFailure(res.status, null)) {
          tokenPool.markFailed(token)
          continue
        }
        return { response: null, usedToken: null }
      }

      const json = (await res.json()) as AllohaResponse
      if (isTokenFailure(res.status, json)) {
        tokenPool.markFailed(token)
        continue
      }

      // Token is confirmed healthy!
      tokenPool.markSuccess(token)

      if (json.status === "success" && json.data) {
        return { response: json, usedToken: token }
      }

      // "not movie" or empty: title not found on Alloha. Do NOT query other tokens.
      return { response: null, usedToken: token }
    } catch (err: any) {
      // Upstream timeout / abort indicates host slowness, NOT a revoked token; fail fast instead
      // of poisoning every token in the pool and looping across all remaining candidates.
      if (err?.name === "TimeoutError" || err?.name === "AbortError") {
        return { response: null, usedToken: null }
      }
      tokenPool.markFailed(token)
      continue
    }
  }

  return { response: null, usedToken: null }
}

export const allohaResolutionCache = new LRUCache<string, { kpId: number | null; imdbId: string | null; iframeUrl: string | null }>({
  max: 2000,
  ttl: 1000 * 60 * 60 * 24, // 24 hours
})

export const kpToTmdbCache = new LRUCache<number, { tmdbId: number | null; isTv: boolean }>({
  max: 2000,
  ttl: 1000 * 60 * 60 * 24, // 24 hours
})

export const allohaCatalogCache = new LRUCache<string, { status: "success"; data: Record<string, unknown> } | { status: "not_found" }>({
  max: 1000,
  maxSize: 16 * 1024 * 1024, // 16 MB cap
  sizeCalculation: (v) => Math.max(128, estimateObjectBytes(v)),
  ttl: 1000 * 60 * 15, // 15 minutes
})

const inFlightCatalogLookups = new Map<
  string,
  Promise<{ status: "success"; data: Record<string, unknown> } | { status: "not_found" } | { status: "error" }>
>()
const inFlightKpLookups = new Map<number, Promise<{ tmdbId: number | null; isTv: boolean } | null>>()
const inFlightResolutions = new Map<
  string,
  Promise<{ kpId: number | null; imdbId: string | null; iframeUrl: string | null }>
>()

/**
 * Proxies an Alloha catalog lookup on the server so balancer API tokens never leave the backend.
 * Returns the raw `data` object expected by client parsers (with movie-scoped `token_movie` iframes,
 * never exposing any secret account token).
 */
export async function lookupAllohaCatalog(
  params: Record<string, string | number | undefined>
): Promise<{ status: "success"; data: Record<string, unknown> } | { status: "not_found" } | { status: "error" }> {
  const normalizedEntries = Object.entries(params)
    .filter(([, val]) => val !== undefined && val !== null && String(val).trim() !== "")
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => [k, String(v).trim()] as const)

  if (normalizedEntries.length === 0) {
    return { status: "not_found" }
  }

  const cacheKey = normalizedEntries.map(([k, v]) => `${k}=${v}`).join("&")
  const cached = allohaCatalogCache.get(cacheKey)
  if (cached) {
    return cached
  }

  const existing = inFlightCatalogLookups.get(cacheKey)
  if (existing) {
    return existing
  }

  const queryObj: Record<string, string> = {}
  for (const [k, v] of normalizedEntries) {
    queryObj[k] = v
  }

  const pending = (async () => {
    try {
      const result = await queryAlloha(queryObj)
      if (result.response?.status === "success" && result.response.data) {
        const payload = { status: "success" as const, data: result.response.data as unknown as Record<string, unknown> }
        allohaCatalogCache.set(cacheKey, payload)
        return payload
      }

      // Healthy token confirmed the title is not present in Alloha
      if (result.usedToken) {
        const notFound = { status: "not_found" as const }
        allohaCatalogCache.set(cacheKey, notFound, { ttl: 1000 * 60 * 5 })
        return notFound
      }

      return { status: "error" as const }
    } finally {
      inFlightCatalogLookups.delete(cacheKey)
    }
  })()

  inFlightCatalogLookups.set(cacheKey, pending)
  return pending
}

export async function resolveAlloha(
  tmdbId: number,
  options?: ResolveAllohaOptions
): Promise<{
  kpId: number | null
  imdbId: string | null
  iframeUrl: string | null
  degraded?: boolean
}> {
  const cacheKey = `${tmdbId}:${options?.kpId ?? ""}:${options?.imdbId ?? ""}:${options?.title ?? ""}:${options?.year ?? ""}:${options?.isTv ?? ""}`
  const cached = allohaResolutionCache.get(cacheKey)
  if (cached) {
    return cached
  }

  const existing = inFlightResolutions.get(cacheKey)
  if (existing) {
    return existing
  }

  const pending = (async () => {
    try {
      const deadlineAt = Date.now() + Math.max(500, options?.maxDurationMs ?? 2000)
      let sawHealthyResponse = false
      let timedOutBeforeCompletion = false

      const isValidResult = (res: AllohaResponse | null): boolean => {
        if (!res?.data) return false
        if (options?.isTv !== undefined) {
          const isTvResult = res.data.category === 2 || (res.data.seasons_count !== undefined && res.data.seasons_count > 0)
          if (isTvResult !== options.isTv) return false
        }
        return true
      }

      const runStep = async (params: Record<string, string | number | undefined>): Promise<QueryResult> => {
        const remaining = deadlineAt - Date.now()
        if (remaining < 250) {
          timedOutBeforeCompletion = true
          return { response: null, usedToken: null }
        }
        const q = await queryAlloha(params, Math.min(remaining, 1500), deadlineAt)
        if (q.usedToken) {
          sawHealthyResponse = true
        } else {
          timedOutBeforeCompletion = true
        }
        return q
      }

      const categoryParam = options?.isTv !== undefined ? (options.isTv ? 2 : 1) : undefined
      let result: QueryResult = { response: null, usedToken: null }

      // 1. Try TMDB ID
      if (tmdbId > 0) {
        const q = await runStep({ tmdb: tmdbId, category: categoryParam })
        if (isValidResult(q.response)) result = q
      }

      // 2. Try IMDB ID if TMDB failed
      if (!result.response?.data && options?.imdbId) {
        const q = await runStep({ imdb: options.imdbId, category: categoryParam })
        if (isValidResult(q.response)) result = q
      }

      // 3. Try KP ID if available
      if (!result.response?.data && options?.kpId && options.kpId > 0) {
        const q = await runStep({ kp: options.kpId, category: categoryParam })
        if (isValidResult(q.response)) result = q
      }

      // 4. Try title + year
      if (!result.response?.data && options?.title) {
        if (options.year) {
          const q = await runStep({ name: options.title, year: options.year, category: categoryParam })
          if (isValidResult(q.response)) result = q
        }
        if (!result.response?.data) {
          const q = await runStep({ name: options.title, category: categoryParam })
          if (isValidResult(q.response)) result = q
        }
      }

      // 5. Try original title + year
      if (!result.response?.data && options?.originalTitle && options.originalTitle !== options.title) {
        if (options.year) {
          const q = await runStep({ name: options.originalTitle, year: options.year, category: categoryParam })
          if (isValidResult(q.response)) result = q
        }
        if (!result.response?.data) {
          const q = await runStep({ name: options.originalTitle, category: categoryParam })
          if (isValidResult(q.response)) result = q
        }
      }

      const res = result.response
      if (!res?.data) {
        const degraded = !sawHealthyResponse || timedOutBeforeCompletion
        const emptyResult = { kpId: null, imdbId: null, iframeUrl: null }
        // Only negative-cache when Alloha actually responded cleanly ("not found"),
        // never when upstream failed or timed out transiently.
        if (!degraded) {
          allohaResolutionCache.set(cacheKey, emptyResult, { ttl: 1000 * 60 * 60 * 2 })
          return emptyResult
        }
        return { ...emptyResult, degraded: true }
      }

      const kpId = res.data.id_kp ?? null
      const imdbId = res.data.id_imdb ?? options?.imdbId ?? null
      // Never synthesize a fallback URL containing the secret account token into cached detail responses.
      const rawIframe = res.data.iframe ?? null
      const iframeUrl = rawIframe && (!result.usedToken || !rawIframe.includes(result.usedToken)) ? rawIframe : null

      const resolved = { kpId, imdbId, iframeUrl }
      allohaResolutionCache.set(cacheKey, resolved)
      return resolved
    } finally {
      inFlightResolutions.delete(cacheKey)
    }
  })()

  inFlightResolutions.set(cacheKey, pending)
  return pending
}

export async function resolveTmdbInfoByKp(kpId: number): Promise<{
  tmdbId: number | null
  isTv: boolean
} | null> {
  const cached = kpToTmdbCache.get(kpId)
  if (cached !== undefined) {
    return cached.tmdbId !== null ? cached : null
  }

  const existing = inFlightKpLookups.get(kpId)
  if (existing) {
    return existing
  }

  const pending = (async () => {
    try {
      const result = await queryAlloha({ kp: kpId })
      const res = result.response
      if (res?.data?.id_tmdb == null || ["", "0"].includes(String(res.data.id_tmdb))) {
        if (result.usedToken) {
          kpToTmdbCache.set(kpId, { tmdbId: null, isTv: false }, { ttl: 1000 * 60 * 60 * 2 })
        }
        return null
      }
      // Providers can serialize numeric IDs as strings. Validate before persisting a
      // mapping, and reject a response for a different KP title rather than trusting it.
      // Malformed/mismatched responses are transient, not authoritative 404s.
      const positiveId = (value: unknown) => {
        if (typeof value !== "number" && (typeof value !== "string" || !/^\d+$/.test(value))) return null
        const n = Number(value)
        return Number.isSafeInteger(n) && n > 0 ? n : null
      }
      const mappedTmdbId = positiveId(res.data.id_tmdb)
      if (!mappedTmdbId || (res.data.id_kp != null && positiveId(res.data.id_kp) !== kpId)) {
        return null
      }
      const isTv = Number(res.data.category) === 2 || (res.data.seasons_count !== undefined && res.data.seasons_count > 0)
      const resolved = { tmdbId: mappedTmdbId, isTv }
      kpToTmdbCache.set(kpId, resolved)
      return resolved
    } finally {
      inFlightKpLookups.delete(kpId)
    }
  })()

  inFlightKpLookups.set(kpId, pending)
  return pending
}

export async function resolveTmdbIdByKp(kpId: number): Promise<number | null> {
  const info = await resolveTmdbInfoByKp(kpId)
  return info?.tmdbId ?? null
}
