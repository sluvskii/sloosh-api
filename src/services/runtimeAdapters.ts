/**
 * Pluggable runtime adapters for dedicated server deployments (Docker / VPS).
 *
 * Kept 100% Web-standard (zero Node-only imports) so Vercel Edge (`api/index.ts`)
 * and local tests run identically with zero external services required.
 */

export interface CachedHttpEntry {
  status: number
  body: string
  contentType: string
  storedAt: number
  freshUntil: number
  staleUntil: number
  etag?: string
  headers?: Record<string, string>
}

export const INTERNAL_REVALIDATE_HEADER = "x-sloosh-internal-revalidate"
const INTERNAL_REVALIDATE_SECRET =
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? `${crypto.randomUUID()}-${crypto.randomUUID()}`
    : `${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`

export function getInternalRevalidateHeaderValue(): string {
  return INTERNAL_REVALIDATE_SECRET
}

export function isTrustedInternalRevalidation(
  headerLookup: (name: string) => string | undefined
): boolean {
  const token = headerLookup(INTERNAL_REVALIDATE_HEADER)
  return Boolean(token) && token === INTERNAL_REVALIDATE_SECRET
}

export interface ResponseCacheAdapter {
  get(key: string): Promise<CachedHttpEntry | null>
  set(key: string, entry: CachedHttpEntry, ttlSec: number): Promise<void>
  getEpoch(): Promise<string>
  bumpEpoch(): Promise<string>
  ping(): Promise<boolean>
  close(): Promise<void>
}

export interface RateLimitResult {
  count: number
  resetSec: number
}

export interface RateLimitAdapter {
  increment(key: string, windowMs: number): Promise<RateLimitResult | null>
}

export interface CachedImageEntry {
  body: Uint8Array
  contentType: string
}

export interface ImageDiskCacheStats {
  enabled: boolean
  files: number
  bytes: number
}

export interface KvStoreAdapter {
  getJson<T>(key: string): Promise<T | null>
  setJson<T>(key: string, value: T, ttlSec?: number): Promise<void>
  del(key: string): Promise<void>
}

export interface ImageDiskCacheAdapter {
  maxBytes?: number
  has?(cacheKey: string): Promise<boolean>
  get(cacheKey: string): Promise<CachedImageEntry | null>
  set(cacheKey: string, body: Uint8Array, contentType: string): Promise<void>
  stats(): Promise<ImageDiskCacheStats>
  close(): Promise<void>
}

export interface WsRuntimeStats {
  connectedSockets: number
  onlineUsers: number
  activeWatchParties: number
}

export interface PrewarmerRuntimeStats {
  running: boolean
  cycles: number
  lastDurationMs: number | null
  lastWarmedRoutes: number
  lastWarmedImages: number
  swipeDeckSize: number
}

export interface RuntimeAdapters {
  responseCache?: ResponseCacheAdapter
  rateLimit?: RateLimitAdapter
  imageCache?: ImageDiskCacheAdapter
  kvStore?: KvStoreAdapter
  getWsStats?: () => WsRuntimeStats | null
  getPrewarmerStats?: () => PrewarmerRuntimeStats | null
  runtimeName?: string
}

let activeAdapters: RuntimeAdapters = {}

export function setRuntimeAdapters(adapters: RuntimeAdapters): void {
  activeAdapters = adapters
}

export function getRuntimeAdapters(): RuntimeAdapters {
  return activeAdapters
}

export function resetRuntimeAdapters(): void {
  activeAdapters = {}
}

export interface ResponseCachePolicy {
  freshSec: number
  staleSec: number
}

export function isPathCacheable(path: string): boolean {
  if (!path.startsWith("/api/")) return false
  if (
    path.includes("/overrides") ||
    path.includes("/config/") ||
    path.includes("/scrapers/") ||
    path.includes("/streams/") ||
    path.includes("/voiceovers") ||
    path.startsWith("/api/v1/images/") ||
    /^\/api\/v[12]\/brand-logos\//.test(path)
  ) {
    return false
  }
  return true
}

function isEmptyCatalogJson(bodyText: string): boolean {
  try {
    const parsed = JSON.parse(bodyText)
    const data = parsed?.data ?? parsed
    if (!data || typeof data !== "object") return false

    if (Array.isArray(data.items) && data.items.length === 0) {
      if (!Array.isArray(data.results) || data.results.length === 0) {
        return true
      }
    }
    if (Array.isArray(data.results) && data.results.length === 0 && !Array.isArray(data.items)) {
      return true
    }
    if (Array.isArray(data.suggestions) && data.suggestions.length === 0) {
      return true
    }
    return false
  } catch {
    return false
  }
}

export function resolveResponseCachePolicy(path: string, bodyText: string): ResponseCachePolicy | null {
  if (!isPathCacheable(path)) return null
  const normalized = path.replace(/^\/api\/v\d+/i, "") || "/"

  if (normalized.startsWith("/search/suggestions") || normalized.startsWith("/suggestions")) {
    if (isEmptyCatalogJson(bodyText)) {
      return { freshSec: 45, staleSec: 60 }
    }
    return { freshSec: 600, staleSec: 3600 }
  }

  if (normalized.startsWith("/search") || normalized.startsWith("/discover")) {
    if (isEmptyCatalogJson(bodyText)) {
      return { freshSec: 45, staleSec: 60 }
    }
    return { freshSec: 300, staleSec: 3600 }
  }

  // Catalog lists (including /tv/popular, /tv/top-rated, /media/:type/:id/related/studio)
  // MUST be checked BEFORE the /tv/ and /media/ details branch so they get catalog TTLs
  // and the 45s empty-catalog guard.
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
    normalized.includes("/related/")
  ) {
    if (isEmptyCatalogJson(bodyText)) {
      return { freshSec: 45, staleSec: 60 }
    }
    return { freshSec: 600, staleSec: 86_400 } // 10m fresh, 24h stale
  }

  if (normalized.startsWith("/person/") || normalized.startsWith("/collection/")) {
    if (normalized.startsWith("/collection/") && isEmptyCatalogJson(bodyText)) {
      return { freshSec: 45, staleSec: 60 }
    }
    return { freshSec: 14_400, staleSec: 604_800 } // 4h fresh, 7d stale
  }

  if (
    normalized.startsWith("/movie/") ||
    normalized.startsWith("/tv/") ||
    normalized.startsWith("/media/")
  ) {
    return { freshSec: 7_200, staleSec: 604_800 } // 2h fresh, 7d stale
  }

  if (isEmptyCatalogJson(bodyText)) {
    return { freshSec: 45, staleSec: 60 }
  }
  return { freshSec: 600, staleSec: 86_400 }
}
