import Redis from "ioredis"
import type {
  CachedHttpEntry,
  RateLimitAdapter,
  RateLimitResult,
  ResponseCacheAdapter,
} from "../services/runtimeAdapters"

const CACHE_PREFIX = "sloosh:http:v1:"
const EPOCH_KEY = "sloosh:http:epoch"
const RATE_LIMIT_PREFIX = "sloosh:rl:v1:"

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
  close: () => Promise<void>
}

export function createRedisAdapters(redisUrl: string): RedisAdaptersBundle {
  const client = new Redis(redisUrl, {
    maxRetriesPerRequest: 1,
    enableReadyCheck: true,
    commandTimeout: 600,
    connectTimeout: 3000,
    retryStrategy: (times) => Math.min(times * 250, 5000),
  })

  client.on("error", (err) => {
    console.error("[Redis] Connection error:", err.message)
  })

  let cachedEpoch = "0"
  let cachedEpochAt = 0

  const responseCache: ResponseCacheAdapter = {
    async get(key: string): Promise<CachedHttpEntry | null> {
      if (client.status !== "ready") return null
      try {
        const raw = await client.get(`${CACHE_PREFIX}${key}`)
        if (!raw) return null
        return JSON.parse(raw) as CachedHttpEntry
      } catch {
        return null
      }
    },

    async set(key: string, entry: CachedHttpEntry, ttlSec: number): Promise<void> {
      if (client.status !== "ready") return
      try {
        const ttl = Math.max(10, Math.floor(ttlSec))
        await client.set(`${CACHE_PREFIX}${key}`, JSON.stringify(entry), "EX", ttl)
      } catch {
        // Fail open
      }
    },

    async getEpoch(): Promise<string> {
      const now = Date.now()
      if (now - cachedEpochAt < 2000) return cachedEpoch
      if (client.status !== "ready") return cachedEpoch
      try {
        const val = await client.get(EPOCH_KEY)
        cachedEpoch = val || "0"
        cachedEpochAt = now
        return cachedEpoch
      } catch {
        return cachedEpoch
      }
    },

    async bumpEpoch(): Promise<string> {
      if (client.status !== "ready") {
        cachedEpoch = String(Date.now())
        cachedEpochAt = Date.now()
        return cachedEpoch
      }
      try {
        const next = await client.incr(EPOCH_KEY)
        cachedEpoch = String(next)
        cachedEpochAt = Date.now()
        return cachedEpoch
      } catch {
        return cachedEpoch
      }
    },

    async ping(): Promise<boolean> {
      if (client.status !== "ready") return false
      try {
        return (await client.ping()) === "PONG"
      } catch {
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
      if (client.status !== "ready") return null
      try {
        const res = (await client.eval(
          RATE_LIMIT_LUA,
          1,
          `${RATE_LIMIT_PREFIX}${key}`,
          String(windowMs)
        )) as [number, number]
        const count = Number(res?.[0] ?? 1)
        const pttl = Number(res?.[1] ?? windowMs)
        return {
          count,
          resetSec: Math.max(1, Math.ceil(pttl / 1000)),
        }
      } catch {
        return null
      }
    },
  }

  return {
    responseCache,
    rateLimit,
    close: responseCache.close,
  }
}
