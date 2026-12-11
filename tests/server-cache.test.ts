import { describe, it, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Hono } from "hono"
import {
  resetRuntimeAdapters,
  resolveResponseCachePolicy,
  setRuntimeAdapters,
  type CachedHttpEntry,
  type RateLimitAdapter,
  type ResponseCacheAdapter,
} from "../src/services/runtimeAdapters"
import { createResponseCacheMiddleware } from "../src/middleware/responseCache"
import { rateLimitMiddleware } from "../src/middleware/rateLimit"
import { ImageDiskCache } from "../src/node/imageDiskCache"
import { createIpv4CachedAgent } from "../src/node/ipv4Dispatcher"
import { fetch as undiciFetch } from "undici"
import app, { normalizeUpstreamImageUrl } from "../src/index"
import {
  fetchRemoteOverridesIfNeeded,
  getOverride,
  normalizeOverrideImageUrl,
  resetOverridesStateForTesting,
} from "../src/services/overrides"
import { tmdbFetch, TmdbHttpError } from "../src/services/tmdb"

function createMemoryResponseCache() {
  const store = new Map<string, CachedHttpEntry>()
  let epoch = 0
  const adapter: ResponseCacheAdapter = {
    async get(key) {
      return store.get(key) ?? null
    },
    async set(key, entry) {
      store.set(key, entry)
    },
    async getEpoch() {
      return String(epoch)
    },
    async bumpEpoch() {
      epoch += 1
      return String(epoch)
    },
    async ping() {
      return true
    },
    async close() {},
  }
  return { adapter, store, getEpochNum: () => epoch }
}

describe("runtime cache policy", () => {
  it("never caches sensitive or dynamic operational paths", () => {
    assert.equal(resolveResponseCachePolicy("/api/v1/streams/alloha", "{}"), null)
    assert.equal(resolveResponseCachePolicy("/api/v1/config/streams", "{}"), null)
    assert.equal(resolveResponseCachePolicy("/api/v1/media/overrides", "{}"), null)
    assert.equal(resolveResponseCachePolicy("/api/v1/images/tmdb/w500/a.jpg", "{}"), null)
  })

  it("uses short 45s TTL for empty search responses and longer TTL for positive responses", () => {
    const empty = resolveResponseCachePolicy("/api/v1/search", JSON.stringify({ status: "success", data: { items: [] } }))
    assert.deepEqual(empty, { freshSec: 45, staleSec: 60 })

    const nonEmpty = resolveResponseCachePolicy(
      "/api/v1/search",
      JSON.stringify({ status: "success", data: { items: [{ id: "movie_1" }] } })
    )
    assert.deepEqual(nonEmpty, { freshSec: 300, staleSec: 3600 })

    const details = resolveResponseCachePolicy("/api/v1/movie/123", JSON.stringify({ status: "success", data: { id: "movie_123" } }))
    assert.deepEqual(details, { freshSec: 7200, staleSec: 604800 })
  })
})

describe("responseCacheMiddleware SWR, stale-if-error & invalidation", () => {
  afterEach(() => {
    resetRuntimeAdapters()
  })

  it("serves HIT from cache, canonicalizes query order, and bumps epoch on override writes", async () => {
    const { adapter } = createMemoryResponseCache()
    setRuntimeAdapters({ responseCache: adapter })

    let hitsToOrigin = 0
    const app = new Hono()
    app.use("/api/*", createResponseCacheMiddleware((req) => Promise.resolve(app.fetch(req))))
    app.get("/api/v1/popular", (c) => {
      hitsToOrigin += 1
      return c.json({ status: "success", data: { items: [{ id: `m_${hitsToOrigin}` }] } })
    })
    app.post("/api/v1/media/overrides", (c) => c.json({ status: "success" }, 200))

    const r1 = await app.fetch(new Request("http://test/api/v1/popular?page=1&type=movie"))
    assert.equal(r1.status, 200)
    assert.equal(r1.headers.get("X-Cache"), "MISS")
    assert.equal(hitsToOrigin, 1)

    // Same query params in reversed order must hit the exact same cache key
    const r2 = await app.fetch(new Request("http://test/api/v1/popular?type=movie&page=1"))
    assert.equal(r2.status, 200)
    assert.equal(r2.headers.get("X-Cache"), "HIT")
    assert.equal(hitsToOrigin, 1)

    // Admin override mutation bumps epoch -> next catalog fetch misses and refreshes
    const ov = await app.fetch(new Request("http://test/api/v1/media/overrides", { method: "POST" }))
    assert.equal(ov.status, 200)

    const r3 = await app.fetch(new Request("http://test/api/v1/popular?page=1&type=movie"))
    assert.equal(r3.status, 200)
    assert.equal(r3.headers.get("X-Cache"), "MISS")
    assert.equal(hitsToOrigin, 2)
  })

  it("serves STALE immediately and revalidates in background, and falls back with STALE-IF-ERROR on 500", async () => {
    const { adapter, store } = createMemoryResponseCache()
    setRuntimeAdapters({ responseCache: adapter })

    let mode: "ok" | "fail" = "ok"
    let originCalls = 0
    const app = new Hono()
    app.use("/api/*", createResponseCacheMiddleware((req) => Promise.resolve(app.fetch(req))))
    app.get("/api/v1/movie/42", (c) => {
      originCalls += 1
      if (mode === "fail") {
        return c.json({ status: "error", message: "TMDB down" }, 502)
      }
      return c.json({ status: "success", data: { id: "movie_42", rev: originCalls } })
    })

    // 1. Prime cache
    const first = await app.fetch(new Request("http://test/api/v1/movie/42"))
    assert.equal(first.headers.get("X-Cache"), "MISS")
    assert.equal(originCalls, 1)

    // 2. Age entry past freshUntil (still within staleUntil) -> immediate STALE + background refresh
    const key = "e0:/api/v1/movie/42"
    const entry = store.get(key)!
    store.set(key, {
      ...entry,
      freshUntil: Date.now() - 1000,
      staleUntil: Date.now() + 60_000,
    })

    const staleResp = await app.fetch(new Request("http://test/api/v1/movie/42"))
    assert.equal(staleResp.headers.get("X-Cache"), "STALE")
    const staleBody = (await staleResp.json()) as any
    assert.equal(staleBody.data.rev, 1)

    // Allow background revalidation microtask to finish
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(originCalls, 2)
    const freshResp = await app.fetch(new Request("http://test/api/v1/movie/42"))
    assert.equal(freshResp.headers.get("X-Cache"), "HIT")
    const freshBody = (await freshResp.json()) as any
    assert.equal(freshBody.data.rev, 2)

    // 3. Age entry past staleUntil and simulate upstream 502 -> STALE-IF-ERROR serves last known good
    mode = "fail"
    const entry2 = store.get(key)!
    store.set(key, {
      ...entry2,
      freshUntil: Date.now() - 10_000,
      staleUntil: Date.now() - 5_000,
    })

    const rescued = await app.fetch(new Request("http://test/api/v1/movie/42"))
    assert.equal(rescued.status, 200)
    assert.equal(rescued.headers.get("X-Cache"), "STALE-IF-ERROR")
    const rescuedBody = (await rescued.json()) as any
    assert.equal(rescuedBody.data.rev, 2)
  })
})

describe("distributed rateLimitAdapter", () => {
  afterEach(() => {
    resetRuntimeAdapters()
  })

  it("enforces 429 using the registered distributed adapter", async () => {
    let count = 0
    const adapter: RateLimitAdapter = {
      async increment() {
        count += 1
        return { count, resetSec: 42 }
      },
    }
    setRuntimeAdapters({ rateLimit: adapter })

    const app = new Hono()
    app.use("/api/*", rateLimitMiddleware)
    app.get("/api/v1/config/streams", (c) => c.json({ ok: true }))

    // /config/ allows 10 requests per window
    for (let i = 0; i < 10; i++) {
      const ok = await app.fetch(new Request("http://test/api/v1/config/streams"))
      assert.equal(ok.status, 200)
    }
    const blocked = await app.fetch(new Request("http://test/api/v1/config/streams"))
    assert.equal(blocked.status, 429)
    assert.equal(blocked.headers.get("Retry-After"), "42")
  })
})

describe("ImageDiskCache", () => {
  let tempDir = ""

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "sloosh-img-cache-"))
  })

  afterEach(async () => {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it("writes atomically, reads back bytes & contentType, and reports accurate stats", async () => {
    const cache = new ImageDiskCache({ dir: tempDir, maxBytes: 10 * 1024 * 1024, pruneIntervalMs: 0 })
    try {
      const url = "https://image.tmdb.org/t/p/w500/poster_1.jpg"
      assert.equal(await cache.get(url), null)

      const payload = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4])
      await cache.set(url, payload, "image/jpeg")

      const hit = await cache.get(url)
      assert.ok(hit)
      assert.equal(hit.contentType, "image/jpeg")
      assert.deepEqual(Array.from(hit.body), Array.from(payload))

      const stats = await cache.stats()
      assert.equal(stats.enabled, true)
      assert.equal(stats.files, 1)
      assert.equal(stats.bytes, payload.byteLength)
    } finally {
      await cache.close()
    }
  })
})

describe("image proxy resilience & URL normalization", () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
    resetRuntimeAdapters()
  })

  it("unwraps internal/legacy proxy image URLs back to canonical TMDB upstream URLs", () => {
    assert.equal(
      normalizeUpstreamImageUrl("https://api.slooshapp.ru/api/v1/images/tmdb/original/abc123.jpg?sloosh_artwork_rev=2"),
      "https://image.tmdb.org/t/p/original/abc123.jpg"
    )
    assert.equal(
      normalizeUpstreamImageUrl("https://api.sloosh.workers.dev/api/v1/images/tmdb/w500/poster.png"),
      "https://image.tmdb.org/t/p/w500/poster.png"
    )
    assert.equal(
      normalizeUpstreamImageUrl("https://cdn.example.com/custom.jpg"),
      "https://cdn.example.com/custom.jpg"
    )
  })

  it("retries transient upstream errors once and caches the recovered image", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "sloosh-img-retry-"))
    const diskCache = new ImageDiskCache({ dir: tempDir, maxBytes: 10 * 1024 * 1024, pruneIntervalMs: 0 })
    setRuntimeAdapters({ imageCache: diskCache })

    let calls = 0
    const fakeJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 8, 7])
    globalThis.fetch = (async () => {
      calls += 1
      if (calls === 1) {
        throw new Error("Transient IPv6/network blip")
      }
      return new Response(fakeJpeg, {
        status: 200,
        headers: { "Content-Type": "image/jpeg" },
      })
    }) as typeof fetch

    try {
      const res1 = await app.fetch(new Request("http://test/api/v1/images/tmdb/w500/retry_test_ok.jpg"))
      assert.equal(res1.status, 200)
      assert.equal(res1.headers.get("X-Image-Cache"), "MISS")
      assert.equal(res1.headers.get("Content-Length"), String(fakeJpeg.byteLength))
      assert.equal(calls, 2)

      // Allow fire-and-forget disk write to complete
      await new Promise((r) => setTimeout(r, 30))

      const res2 = await app.fetch(new Request("http://test/api/v1/images/tmdb/w500/retry_test_ok.jpg"))
      assert.equal(res2.status, 200)
      assert.equal(res2.headers.get("X-Image-Cache"), "HIT")
      assert.equal(calls, 2)
    } finally {
      await diskCache.close()
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it("returns 502 no-store (never fake 404) on persistent transient upstream error", async () => {
    let calls = 0
    globalThis.fetch = (async () => {
      calls += 1
      return new Response("Bad Gateway", { status: 503 })
    }) as typeof fetch

    const res = await app.fetch(new Request("http://test/api/v1/images/tmdb/original/transient_fail.jpg"))
    assert.equal(res.status, 502)
    assert.equal(res.headers.get("Cache-Control"), "no-store")
    assert.equal(calls, 2)
  })

  it("returns 404 without retrying when upstream explicitly returns 404", async () => {
    let calls = 0
    globalThis.fetch = (async () => {
      calls += 1
      return new Response("Not Found", { status: 404 })
    }) as typeof fetch

    const res = await app.fetch(new Request("http://test/api/v1/images/tmdb/w500/truly_missing.jpg"))
    assert.equal(res.status, 404)
    assert.equal(calls, 1)
  })
})

describe("overrides SWR loader & tmdbFetch retry", () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    resetOverridesStateForTesting()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    resetOverridesStateForTesting()
  })

  it("deduplicates cold-start override fetches and normalizes legacy proxy URLs", async () => {
    let calls = 0
    globalThis.fetch = (async () => {
      calls += 1
      await new Promise((r) => setTimeout(r, 20))
      return new Response(
        JSON.stringify({
          tv_76479: {
            mediaId: "tv_76479",
            tmdbId: 76479,
            backdropUrl: "https://api.sloosh.workers.dev/api/v1/images/tmdb/original/boys.jpg",
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    }) as typeof fetch

    await Promise.all([
      fetchRemoteOverridesIfNeeded(),
      fetchRemoteOverridesIfNeeded(),
      fetchRemoteOverridesIfNeeded(),
    ])

    assert.equal(calls, 1)
    const ov = getOverride("tv_76479")
    assert.ok(ov)
    const normalized = normalizeOverrideImageUrl(ov?.backdropUrl)
    assert.ok(normalized?.endsWith("/original/boys.jpg"))
  })

  it("retries tmdbFetch once on transient 503 and never retries 404", async () => {
    let calls = 0
    globalThis.fetch = (async () => {
      calls += 1
      if (calls === 1) {
        return new Response("Unavailable", { status: 503 })
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    }) as typeof fetch

    const data = await tmdbFetch<{ ok: boolean }>("/movie/1")
    assert.equal(data.ok, true)
    assert.equal(calls, 2)

    calls = 0
    globalThis.fetch = (async () => {
      calls += 1
      return new Response("Not Found", { status: 404 })
    }) as typeof fetch

    await assert.rejects(
      () => tmdbFetch("/movie/999999999"),
      (err: unknown) => err instanceof TmdbHttpError && err.status === 404
    )
    assert.equal(calls, 1)
  })
})

describe("createIpv4CachedAgent DNS caching", () => {
  it("deduplicates and caches IPv4 lookups across concurrent requests", async () => {
    let lookupCalls = 0
    const handle = createIpv4CachedAgent({
      dnsTtlMs: 60_000,
      lookupFn: async () => {
        lookupCalls += 1
        await new Promise((r) => setTimeout(r, 15))
        return [{ address: "127.0.0.1", family: 4 }]
      },
    })

    try {
      await Promise.all([
        undiciFetch("http://dns-cache-test.invalid:18998/a", { dispatcher: handle.agent }).catch(() => {}),
        undiciFetch("http://dns-cache-test.invalid:18998/b", { dispatcher: handle.agent }).catch(() => {}),
        undiciFetch("http://dns-cache-test.invalid:18998/c", { dispatcher: handle.agent }).catch(() => {}),
      ])
      assert.equal(lookupCalls, 1)
      assert.equal(handle.stats().cachedHosts, 1)

      // Subsequent request reuses cached IPv4 without calling lookupFn again
      await undiciFetch("http://dns-cache-test.invalid:18998/d", { dispatcher: handle.agent }).catch(() => {})
      assert.equal(lookupCalls, 1)
    } finally {
      await handle.close()
    }
  })
})
