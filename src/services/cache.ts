import { LRUCache } from "lru-cache"

/**
 * Fast approximate V8 heap byte estimator (bounded recursion, zero string allocation)
 * used as `sizeCalculation` so in-memory caches stay safely within the 512 MB Docker budget.
 */
export function estimateObjectBytes(value: unknown, depth = 0): number {
  if (value === null || value === undefined) return 8
  const t = typeof value
  if (t === "string") return 32 + (value as string).length * 2
  if (t === "number" || t === "boolean") return 8
  if (depth >= 5) return 64
  if (Array.isArray(value)) {
    let total = 32 + value.length * 8
    const sample = Math.min(value.length, 64)
    for (let i = 0; i < sample; i++) {
      total += estimateObjectBytes(value[i], depth + 1)
    }
    if (value.length > sample && sample > 0) {
      total = Math.round((total / sample) * value.length)
    }
    return total
  }
  if (t === "object") {
    let total = 48
    const obj = value as Record<string, unknown>
    for (const key in obj) {
      total += 32 + key.length * 2 + estimateObjectBytes(obj[key], depth + 1)
    }
    return total
  }
  return 16
}

export const listCache = new LRUCache<string, any>({
  max: 200,
  maxSize: 12 * 1024 * 1024, // 12 MB cap
  sizeCalculation: (v) => Math.max(128, estimateObjectBytes(v)),
  ttl: 1000 * 60 * 30, // 30 minutes
})

export const detailsCache = new LRUCache<string, any>({
  max: 400,
  maxSize: 28 * 1024 * 1024, // 28 MB cap
  sizeCalculation: (v) => Math.max(256, estimateObjectBytes(v)),
  ttl: 1000 * 60 * 60 * 6, // 6 hours
})

export const imageNotFoundCache = new LRUCache<string, true>({
  max: 4000,
  ttl: 1000 * 60 * 10, // 10 minutes
})

export function getCached<T>(cache: LRUCache<string, any>, key: string): T | undefined {
  return cache.get(key) as T | undefined
}

export function setCached<T>(
  cache: LRUCache<string, any>,
  key: string,
  value: T,
  ttlMs?: number
): void {
  if (ttlMs !== undefined) {
    cache.set(key, value, { ttl: ttlMs })
  } else {
    cache.set(key, value)
  }
}
