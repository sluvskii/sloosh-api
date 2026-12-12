import Redis from "ioredis"
import type {
  CachedHttpEntry,
  KvStoreAdapter,
  RateLimitAdapter,
  RateLimitResult,
  ResponseCacheAdapter,
} from "../services/runtimeAdapters"

const CACHE_PREFIX = "sloosh:http:v1:"
const EPOCH_KEY = "sloosh:http:epoch"
const RATE_LIMIT_PREFIX = "sloosh:rl:v1:"
const KV_PREFIX = "sloosh:kv:v1:"
const CIRCUIT_FAILURE_THRESHOLD = 3
const CIRCUIT_OPEN_MS = 15_000
const EPOCH_CACHE_TTL_MS = 2_000

const RATE_LIMIT_LUA = `
local current = redis.call("INCR", KEYS[1])
if current == 1 then
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
end
local pttl = redis.call("PTTL", KEYS[1])
return {current, pttl}
`

export interface RedisAdaptersBundle {
  responseCache: ResponseCacheAdapter
  rateLimit: RateLimitAdapter
  kvStore: KvStoreAdapter
  close: () => Promise<void>
}

export function createRedisAdapters(redisUrl: string): RedisAdaptersBundle {
  const client = new Redis(redisUrl, {
    maxRetriesPerRequest: 1,
    enableReadyCheck: true,
    commandTimeout: 400,
    connectTimeout: 3000,
    retryStrategy: (times) => Math.min(times * 250, 5000),
  })

  let consecutiveFailures = 0
  let circuitOpenUntil = 0

  client.on("error", (err) => {
    console.error("[Redis] Connection error:", err.message)
  })

  client.on("ready", () => {
    consecutiveFailures = 0
    circuitOpenUntil = 0
  })

  function isAvailable(): boolean {
    return client.status === "ready" && Date.now() >= circuitOpenUntil
  }

  function recordSuccess(): void {
    consecutiveFailures = 0
  }

  function recordFailure(): void {
    consecutiveFailures += 1
    if (consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD) {
      const wasOpen = Date.now() < circuitOpenUntil
      circuitOpenUntil = Date.now() + CIRCUIT_OPEN_MS
      if (!wasOpen) {
        console.warn(`[Redis] Circuit breaker opened for ${CIRCUIT_OPEN_MS / 1000}s after ${consecutiveFailures} consecutive failures`)
      }
    }
  }

  let cachedEpoch = "0"
  let cachedEpochAt = 0
  let inFlightEpoch: Promise<string> | null = null

  const responseCache: ResponseCacheAdapter = {
    async get(key: string): Promise<CachedHttpEntry | null> {
      if (!isAvailable()) return null
      try {
        const raw = await client.get(`${CACHE_PREFIX}${key}`)
        recordSuccess()
        if (!raw) return null
        return JSON.parse(raw) as CachedHttpEntry
      } catch {
        recordFailure()
        return null
      }
    },

    async set(key: string, entry: CachedHttpEntry, ttlSec: number): Promise<void> {
      if (!isAvailable()) return
      try {
        const ttl = Math.max(10, Math.floor(ttlSec))
        await client.set(`${CACHE_PREFIX}${key}`, JSON.stringify(entry), "EX", ttl)
        recordSuccess()
      } catch {
        recordFailure()
      }
    },

    async getEpoch(): Promise<string> {
      const now = Date.now()
      if (now - cachedEpochAt < EPOCH_CACHE_TTL_MS) return cachedEpoch
      if (!isAvailable()) {
        cachedEpochAt = now
        return cachedEpoch
      }
      if (!inFlightEpoch) {
        inFlightEpoch = (async () => {
          try {
            const val = await client.get(EPOCH_KEY)
            recordSuccess()
            cachedEpoch = val || "0"
            cachedEpochAt = Date.now()
            return cachedEpoch
          } catch {
            recordFailure()
            // Advance timestamp on failure too so concurrent/subsequent requests don't re-stall immediately
            cachedEpochAt = Date.now()
            return cachedEpoch
          } finally {
            inFlightEpoch = null
          }
        })()
      }
      return inFlightEpoch
    },

    async bumpEpoch(): Promise<string> {
      if (!isAvailable()) {
        cachedEpoch = String(Date.now())
        cachedEpochAt = Date.now()
        return cachedEpoch
      }
      try {
        const next = await client.incr(EPOCH_KEY)
        recordSuccess()
        cachedEpoch = String(next)
        cachedEpochAt = Date.now()
        return cachedEpoch
      } catch {
        recordFailure()
        return cachedEpoch
      }
    },

    async ping(): Promise<boolean> {
      if (!isAvailable()) return false
      try {
        const ok = (await client.ping()) === "PONG"
        if (ok) recordSuccess()
        return ok
      } catch {
        recordFailure()
        return false
      }
    },

    async close(): Promise<void> {
      try {
        await client.quit()
      } catch {
        client.disconnect()
      }
    },
  }

  const rateLimit: RateLimitAdapter = {
    async increment(key: string, windowMs: number): Promise<RateLimitResult | null> {
      if (!isAvailable()) return null
      try {
        const res = (await client.eval(
          RATE_LIMIT_LUA,
          1,
          `${RATE_LIMIT_PREFIX}${key}`,
          String(windowMs)
        )) as [number, number]
        recordSuccess()
        const count = Number(res?.[0] ?? 1)
        const pttl = Number(res?.[1] ?? windowMs)
        return {
          count,
          resetSec: Math.max(1, Math.ceil(pttl / 1000)),
        }
      } catch {
        recordFailure()
        return null
      }
    },
  }

  const kvStore: KvStoreAdapter = {
    async getJson<T>(key: string): Promise<T | null> {
      if (!isAvailable()) return null
      try {
        const raw = await client.get(`${KV_PREFIX}${key}`)
        recordSuccess()
        if (!raw) return null
        return JSON.parse(raw) as T
      } catch {
        recordFailure()
        return null
      }
    },

    async setJson<T>(key: string, value: T, ttlSec?: number): Promise<void> {
      if (!isAvailable()) return
      try {
        const serialized = JSON.stringify(value)
        if (ttlSec && ttlSec > 0) {
          await client.set(`${KV_PREFIX}${key}`, serialized, "EX", Math.max(10, Math.floor(ttlSec)))
        } else {
          await client.set(`${KV_PREFIX}${key}`, serialized)
        }
        recordSuccess()
      } catch {
        recordFailure()
      }
    },

    async del(key: string): Promise<void> {
      if (!isAvailable()) return
      try {
        await client.del(`${KV_PREFIX}${key}`)
        recordSuccess()
      } catch {
        recordFailure()
      }
    },
  }

  return {
    responseCache,
    rateLimit,
    kvStore,
    close: responseCache.close,
  }
}
