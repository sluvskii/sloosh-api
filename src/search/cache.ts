import { LRUCache } from "lru-cache"
import { estimateObjectBytes } from "../services/cache"
import { SEARCH_CONTRACT_VERSION, type NormalizedSearchQuery } from "./contract"

/**
 * Search response cache.
 *
 * Rules:
 *   - the key is built from *every* normalized field that changes the result set
 *     plus the contract version, so two different filter sets can never collide;
 *   - empty answers expire quickly (a missing new title must not be cached for an
 *     hour), positive answers expire on a short freshness window;
 *   - upstream failures are never cached at all.
 */
export const SEARCH_CACHE_TTL = {
  positiveMs: 5 * 60 * 1000,
  emptyMs: 45 * 1000,
  suggestionMs: 10 * 60 * 1000,
}

export const SEARCH_CACHE_MAX = 500
export const SUGGESTION_CACHE_MAX = 500

export const searchCache = new LRUCache<string, any>({
  max: SEARCH_CACHE_MAX,
  maxSize: 12 * 1024 * 1024, // 12 MB cap
  sizeCalculation: (v) => Math.max(128, estimateObjectBytes(v)),
})
export const suggestionCache = new LRUCache<string, any>({
  max: SUGGESTION_CACHE_MAX,
  maxSize: 2 * 1024 * 1024, // 2 MB cap
  sizeCalculation: (v) => Math.max(128, estimateObjectBytes(v)),
})

const stats = { hits: 0, misses: 0, stores: 0 }

export function searchCacheKey(query: NormalizedSearchQuery): string {
  return [
    `search:v${query.contractVersion}`,
    query.fingerprint,
    query.textKey,
    query.page,
    query.limit,
  ].join(":")
}

export function suggestionCacheKey(textKey: string, limit: number): string {
  // A contract bump invalidates suggestion caches with the search caches.
  return ["suggest", SEARCH_CONTRACT_VERSION, textKey, limit].join(":")
}

export function ttlForResultCount(resultCount: number): number {
  return resultCount > 0 ? SEARCH_CACHE_TTL.positiveMs : SEARCH_CACHE_TTL.emptyMs
}

export function recordCacheHit(): void {
  stats.hits++
}

export function recordCacheMiss(): void {
  stats.misses++
}

export function recordCacheStore(): void {
  stats.stores++
}

export function cacheStats(): { hits: number; misses: number; stores: number; searchEntries: number; suggestionEntries: number } {
  return {
    ...stats,
    searchEntries: searchCache.size,
    suggestionEntries: suggestionCache.size,
  }
}

export function clearSearchCaches(): void {
  searchCache.clear()
  suggestionCache.clear()
  stats.hits = 0
  stats.misses = 0
  stats.stores = 0
}
