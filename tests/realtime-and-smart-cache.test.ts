import assert from "node:assert/strict"
import { createServer } from "node:http"
import { connect as netConnect } from "node:net"
import { after, afterEach, beforeEach, describe, it } from "node:test"
import { WebSocket } from "ws"
import type { ImageDiskCacheAdapter, KvStoreAdapter } from "../src/services/runtimeAdapters"
import { closeIdentityProvider, startIdentityProvider, tokenFor } from "./helpers/identity"
import { buildFixtures, installMockCatalog, type MockCatalogController } from "./helpers/mock-catalog"

await startIdentityProvider()

const { default: app } = await import("../src/index")
const { resetSearchState } = await import("./helpers/reset")
const { verifyFirebaseIdToken } = await import("../src/middleware/security")
const {
  resetRuntimeAdapters,
  setRuntimeAdapters,
} = await import("../src/services/runtimeAdapters")
const {
  CatalogPrewarmer,
  clearWarmSwipeCandidatesForTesting,
  getWarmSwipeCandidates,
  ensureWarmSwipeCandidates,
} = await import("../src/services/prewarmer")
const {
  canonicalizeVoiceoverName,
  decodeRtdbSafeKey,
  encodeRtdbSafeKey,
  resetVoiceoverMemoryCacheForTesting,
} = await import("../src/services/voiceovers")
const { SlooshWebSocketHub } = await import("../src/ws/hub")

function createMemoryKvStore(): { kv: KvStoreAdapter; data: Map<string, unknown> } {
  const data = new Map<string, unknown>()
  return {
    data,
    kv: {
      async getJson<T>(key: string): Promise<T | null> {
        return (data.get(key) as T | undefined) ?? null
      },
      async setJson<T>(key: string, value: T): Promise<void> {
        data.set(key, JSON.parse(JSON.stringify(value)))
      },
      async del(key: string): Promise<void> {
        data.delete(key)
      },
    },
  }
}

class MessageQueue {
  private readonly items: any[] = []
  private readonly waiters: Array<(msg: any) => void> = []

  constructor(private readonly ws: WebSocket) {
    ws.on("message", (raw) => {
      try {
        const parsed = JSON.parse(raw.toString("utf8"))
        const waiter = this.waiters.shift()
        if (waiter) {
          waiter(parsed)
        } else {
          this.items.push(parsed)
        }
      } catch {
        // Ignore malformed
      }
    })
  }

  async nextWhere(predicate: (msg: any) => boolean, timeoutMs = 2500): Promise<any> {
    const deadline = Date.now() + timeoutMs
    const idx = this.items.findIndex(predicate)
    if (idx !== -1) {
      return this.items.splice(idx, 1)[0]
    }
    while (Date.now() < deadline) {
      const remaining = Math.max(10, deadline - Date.now())
      const next = await new Promise<any>((resolve, reject) => {
        const t = setTimeout(() => {
          const wIdx = this.waiters.indexOf(onMsg)
          if (wIdx !== -1) this.waiters.splice(wIdx, 1)
          reject(new Error(`Timed out waiting for matching WS frame`))
        }, remaining)
        const onMsg = (msg: any) => {
          clearTimeout(t)
          resolve(msg)
        }
        this.waiters.push(onMsg)
      })
      if (predicate(next)) return next
      this.items.push(next)
    }
    throw new Error("Timed out waiting for matching WS frame")
  }
}

let catalog: MockCatalogController | null = null

after(async () => {
  await closeIdentityProvider()
})

describe("voiceover ranking & canonicalization", () => {
  beforeEach(() => {
    resetVoiceoverMemoryCacheForTesting()
    resetRuntimeAdapters()
    resetSearchState()
    catalog = installMockCatalog(buildFixtures())
    const mockFetch = globalThis.fetch
    const realFetch = catalog.originalFetch
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes("127.0.0.1")) return realFetch(input, init)
      return mockFetch(input, init)
    }) as typeof fetch
  })

  afterEach(() => {
    catalog?.restore()
    catalog = null
    resetRuntimeAdapters()
    resetVoiceoverMemoryCacheForTesting()
  })

  it("canonicalizes aliases and rejects placeholders and subtitles", () => {
    assert.equal(canonicalizeVoiceoverName("Авто"), null)
    assert.equal(canonicalizeVoiceoverName("Дорожка 2"), null)
    assert.equal(canonicalizeVoiceoverName("Русские субтитры"), null)
    assert.equal(canonicalizeVoiceoverName("Subtitles"), null)
    assert.equal(canonicalizeVoiceoverName("RHS")?.displayName, "Red Head Sound")
    assert.equal(canonicalizeVoiceoverName("Red Head Sound (RHS)")?.canonicalKey, "red_head_sound")
    assert.equal(canonicalizeVoiceoverName("Лостфильм")?.displayName, "LostFilm")
    assert.equal(canonicalizeVoiceoverName("Дублированный")?.displayName, "Дубляж")
    assert.equal(canonicalizeVoiceoverName("(Russian) Movie Dubbing")?.displayName, "Дубляж")
    assert.equal(decodeRtdbSafeKey(encodeRtdbSafeKey("Eng.Original")), "Eng.Original")
    assert.equal(encodeRtdbSafeKey("Eng.Original"), "Eng_dot_Original")
    assert.notEqual(
      canonicalizeVoiceoverName("Eng.Original")?.canonicalKey,
      canonicalizeVoiceoverName("Eng Commentary")?.canonicalKey
    )
  })

  it("prevents passive auto-only votes from locking topVoice without explicit confirmation", async () => {
    const { kv } = createMemoryKvStore()
    setRuntimeAdapters({ kvStore: kv })

    const u1 = await tokenFor("user-auto-1")
    const u2 = await tokenFor("user-auto-2")

    await app.request("/api/v1/voiceovers/vote", {
      method: "POST",
      headers: { Authorization: `Bearer ${u1}`, "Content-Type": "application/json" },
      body: JSON.stringify({ mediaKey: "kp_777", voiceName: "Дубляж", mode: "auto" }),
    })
    const res2 = await app.request("/api/v1/voiceovers/vote", {
      method: "POST",
      headers: { Authorization: `Bearer ${u2}`, "Content-Type": "application/json" },
      body: JSON.stringify({ mediaKey: "kp_777", voiceName: "Дубляж", mode: "auto" }),
    })
    assert.equal(res2.status, 200)
    const body2 = (await res2.json()) as any
    assert.equal(body2.data.totalVotes, 2)
    assert.equal(body2.data.topVoice, null)
  })

  it("transfers user vote instead of double-counting and protects explicit votes from passive auto pings", async () => {
    const { kv } = createMemoryKvStore()
    setRuntimeAdapters({ kvStore: kv })

    const u1 = await tokenFor("user-vo-1")
    const u2 = await tokenFor("user-vo-2")

    // User 1 picks Дубляж explicitly, then switches to RHS explicitly -> should transfer to Red Head Sound
    let res = await app.request("/api/v1/voiceovers/vote", {
      method: "POST",
      headers: { Authorization: `Bearer ${u1}`, "Content-Type": "application/json" },
      body: JSON.stringify({ mediaKey: "kp_555", voiceName: "Дубляж", mode: "explicit" }),
    })
    assert.equal(res.status, 200)

    res = await app.request("/api/v1/voiceovers/vote", {
      method: "POST",
      headers: { Authorization: `Bearer ${u1}`, "Content-Type": "application/json" },
      body: JSON.stringify({ mediaKey: "kp_555", voiceName: "RHS", mode: "explicit" }),
    })
    assert.equal(res.status, 200)
    let body = (await res.json()) as any
    assert.equal(body.data.totalVotes, 1)
    assert.equal(body.data.topVoice, "Red Head Sound")

    // Passive "auto" ping from User 1 for Дубляж must NOT override User 1's explicit RHS choice
    res = await app.request("/api/v1/voiceovers/vote", {
      method: "POST",
      headers: { Authorization: `Bearer ${u1}`, "Content-Type": "application/json" },
      body: JSON.stringify({ mediaKey: "kp_555", voiceName: "Дубляж", mode: "auto" }),
    })
    body = (await res.json()) as any
    assert.equal(body.data.totalVotes, 1)
    assert.equal(body.data.topVoice, "Red Head Sound")

    // User 2 picks Red Head Sound explicitly -> merges cleanly with RHS
    res = await app.request("/api/v1/voiceovers/vote", {
      method: "POST",
      headers: { Authorization: `Bearer ${u2}`, "Content-Type": "application/json" },
      body: JSON.stringify({ mediaKey: "kp_555", voiceName: "Red Head Sound", mode: "explicit" }),
    })
    body = (await res.json()) as any
    assert.equal(body.data.totalVotes, 2)
    assert.equal(body.data.ranking[0].voice, "Red Head Sound")
    assert.equal(body.data.ranking[0].votes, 2)
    assert.equal(body.data.ranking[0].isTop, true)

    // Batch GET stats
    const batchRes = await app.request("/api/v1/voiceovers/stats/batch?keys=kp_555,kp_999", {
      headers: { Authorization: `Bearer ${u1}` },
    })
    assert.equal(batchRes.status, 200)
    const batchBody = (await batchRes.json()) as any
    assert.equal(batchBody.data.kp_555.topVoice, "Red Head Sound")
    assert.equal(batchBody.data.kp_999.totalVotes, 0)
  })

  it("handles 15-way concurrent explicit votes on the same media without lost updates", async () => {
    const { kv } = createMemoryKvStore()
    setRuntimeAdapters({ kvStore: kv })

    const tokens = await Promise.all(
      Array.from({ length: 15 }, (_, idx) => tokenFor(`concurrent-user-${idx}`))
    )

    const responses = await Promise.all(
      tokens.map((tok, idx) =>
        app.request("/api/v1/voiceovers/vote", {
          method: "POST",
          headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            mediaKey: "kp_concurrent_15",
            voiceName: idx < 9 ? "Red Head Sound" : "HDRezka Studio",
            mode: "explicit",
          }),
        })
      )
    )

    for (const r of responses) {
      assert.equal(r.status, 200)
    }

    const statsRes = await app.request("/api/v1/voiceovers/stats/kp_concurrent_15", {
      headers: { Authorization: `Bearer ${tokens[0]}` },
    })
    assert.equal(statsRes.status, 200)
    const statsBody = (await statsRes.json()) as any
    assert.equal(statsBody.data.totalVotes, 15)
    assert.equal(statsBody.data.topVoice, "Red Head Sound")
    assert.equal(statsBody.data.ranking[0].voice, "Red Head Sound")
    assert.equal(statsBody.data.ranking[0].votes, 9)
    assert.equal(statsBody.data.ranking[1].voice, "HDRezka Studio")
    assert.equal(statsBody.data.ranking[1].votes, 6)
  })
})

describe("bounded cache prewarmer & internal trust", () => {
  beforeEach(() => {
    clearWarmSwipeCandidatesForTesting()
    resetRuntimeAdapters()
    resetSearchState()
    catalog = installMockCatalog(buildFixtures())
    const mockFetch = globalThis.fetch
    const realFetch = catalog.originalFetch
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes("127.0.0.1")) return realFetch(input, init)
      return mockFetch(input, init)
    }) as typeof fetch
  })

  afterEach(() => {
    catalog?.restore()
    catalog = null
    resetRuntimeAdapters()
    clearWarmSwipeCandidatesForTesting()
  })

  it("blocks external callers trying to spoof internal revalidation header", async () => {
    const res = await app.request("/api/v1/movies/popular?page=1", {
      headers: { "x-sloosh-internal-revalidate": "spoofed-value" },
    })
    assert.equal(res.status, 401)
  })

  it("mounts every PREWARM_ROUTES path cleanly through internal app.fetch without 404 or 401", async () => {
    const prevFetch = globalThis.fetch
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes("/movie/top_rated") || url.includes("/tv/top_rated")) {
        return Promise.resolve(
          new Response(JSON.stringify({ page: 1, results: [], total_pages: 1, total_results: 0 }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        )
      }
      return prevFetch(input, init)
    }) as typeof fetch

    const prewarmer = new CatalogPrewarmer({
      appFetch: (req) => Promise.resolve(app.fetch(req)),
      routeDelayMs: 0,
      imageDelayMs: 0,
      maxImagesPerCycle: 0,
    })
    await prewarmer.runCycle()
    const st = prewarmer.status()
    assert.equal(st.lastWarmedRoutes, 13)
    await prewarmer.stop()
  })

  it("warms catalog routes sequentially within bounds, skips cached posters, and populates swipe deck", async () => {
    const fetchedUrls: string[] = []
    const cachedImageKeys = new Set<string>(["https://image.tmdb.org/t/p/w500/cached_already.jpg"])

    const mockImageCache: ImageDiskCacheAdapter = {
      maxBytes: 100 * 1024 * 1024,
      async has(key) {
        return cachedImageKeys.has(key)
      },
      async get() {
        return null
      },
      async set() {},
      async stats() {
        return { enabled: true, files: 1, bytes: 1024 * 1024 }
      },
      async close() {},
    }

    const fakeAppFetch = async (req: Request): Promise<Response> => {
      const url = new URL(req.url)
      fetchedUrls.push(url.pathname + url.search)
      if (url.pathname.startsWith("/api/v1/images/")) {
        return new Response(new Uint8Array([1, 2, 3]), { status: 200 })
      }
      return new Response(
        JSON.stringify({
          status: "success",
          data: {
            items: [
              {
                id: "movie_101",
                type: "movie",
                title: "Интерстеллар",
                poster: "https://api.slooshapp.ru/api/v1/images/tmdb/w500/cached_already.jpg",
                year: 2014,
              },
              {
                id: "movie_102",
                type: "movie",
                title: "Матрица",
                poster: "https://api.slooshapp.ru/api/v1/images/tmdb/w500/fresh_poster.jpg",
                year: 1999,
              },
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    }

    const prewarmer = new CatalogPrewarmer({
      appFetch: fakeAppFetch,
      imageCache: mockImageCache,
      routeDelayMs: 0,
      imageDelayMs: 0,
      maxImagesPerCycle: 5,
    })

    await prewarmer.runCycle()
    const st = prewarmer.status()
    assert.equal(st.cyclesCompleted, 1)
    assert.ok(st.lastWarmedRoutes >= 10)
    assert.equal(st.lastSkippedImages, 1)
    assert.equal(st.lastWarmedImages, 1)
    assert.ok(fetchedUrls.includes("/api/v1/images/tmdb/w500/fresh_poster.jpg"))
    assert.ok(!fetchedUrls.includes("/api/v1/images/tmdb/w500/cached_already.jpg"))

    const candidates = getWarmSwipeCandidates("all", 10)
    assert.ok(candidates.some((c) => c.id === "movie_102" && c.title === "Матрица"))
    await prewarmer.stop()
  })

  it("bootstraps a missing swipe category even with a full movie cache", async () => {
    const calls: string[] = []
    const fetchCatalog = async (req: Request) => {
      const path = new URL(req.url).pathname
      calls.push(path)
      const tv = path.includes("/tv/")
      if (path.includes("/anime")) return new Response(null, { status: 503 })
      return Response.json({ items: Array.from({ length: tv ? 2 : 12 }, (_, i) => ({
        id: i + 1, title: "Title " + i, type: tv ? "tv" : "movie", genres: ["мультфильм"],
      })) })
    }
    await ensureWarmSwipeCandidates(fetchCatalog, "movie")
    const series = await ensureWarmSwipeCandidates(fetchCatalog, "tv")
    assert.equal(series.length, 2)
    assert.ok(series.every(item => item.mediaType === "tv"))
    assert.deepEqual(await ensureWarmSwipeCandidates(fetchCatalog, "anime"), [])
    await ensureWarmSwipeCandidates(fetchCatalog, "movie")
    assert.deepEqual(calls, ["/api/v1/movies/popular", "/api/v1/tv/popular", "/api/v1/anime"])
  })

  it("captures tmdb description into swipe card overview and separates anime from cartoons", async () => {
    const animeItems = Array.from({ length: 6 }, (_, i) => ({
      id: `tv_${500 + i}`,
      type: "tv",
      title: `Аниме ${i + 1}`,
      description: `Описание аниме ${i + 1}`,
      genres: [{ id: "16", name: "мультфильм" }, { id: "anime", name: "аниме" }],
    }))
    const cartoonItems = Array.from({ length: 6 }, (_, i) => ({
      id: `movie_${600 + i}`,
      type: "movie",
      title: `Мультфильм ${i + 1}`,
      description: `Описание мультика ${i + 1}`,
      genres: [{ id: "16", name: "мультфильм" }],
    }))

    const prewarmer = new CatalogPrewarmer({
      appFetch: async () =>
        new Response(
          JSON.stringify({ status: "success", data: { items: [...animeItems, ...cartoonItems] } }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        ),
      routeDelayMs: 0,
      imageDelayMs: 0,
      maxImagesPerCycle: 0,
    })

    await prewarmer.runCycle()
    const animeDeck = getWarmSwipeCandidates("anime", 10)
    assert.equal(animeDeck.length, 6)
    assert.ok(animeDeck.every((c) => c.title.startsWith("Аниме")))
    assert.ok(animeDeck.every((c) => typeof c.overview === "string" && c.overview.startsWith("Описание аниме")))
    await prewarmer.stop()
  })

  it("stops image prewarming when disk cache exceeds fill threshold", async () => {
    const fetchedImages: string[] = []
    const fullDiskCache: ImageDiskCacheAdapter = {
      maxBytes: 1000,
      async has() {
        return false
      },
      async get() {
        return null
      },
      async set() {},
      async stats() {
        return { enabled: true, files: 10, bytes: 900 } // 90% full > 80% threshold
      },
      async close() {},
    }

    const prewarmer = new CatalogPrewarmer({
      appFetch: async (req) => {
        const u = new URL(req.url)
        if (u.pathname.startsWith("/api/v1/images/")) {
          fetchedImages.push(u.pathname)
          return new Response(new Uint8Array([1]), { status: 200 })
        }
        return new Response(
          JSON.stringify({
            status: "success",
            data: {
              items: [
                {
                  id: "movie_201",
                  type: "movie",
                  title: "Тест",
                  poster: "/api/v1/images/tmdb/w500/should_not_fetch.jpg",
                },
              ],
            },
          }),
          { status: 200 }
        )
      },
      imageCache: fullDiskCache,
      routeDelayMs: 0,
      imageDelayMs: 0,
      maxImageCacheFillRatio: 0.8,
    })

    await prewarmer.runCycle()
    assert.equal(fetchedImages.length, 0)
    assert.equal(prewarmer.status().lastWarmedImages, 0)
    await prewarmer.stop()
  })

  it("excludes unreleased future releaseDate items from swipe deck and preserves up to 280 items across pages", async () => {
    const smallBatch = [
      {
        id: "movie_future_doom",
        type: "movie",
        title: "Мстители: Будущий релиз",
        poster: "/api/v1/images/tmdb/w500/future.jpg",
        year: 2029,
        releaseDate: "2029-12-31",
      },
      ...Array.from({ length: 10 }, (_, i) => ({
        id: `movie_small_${i}`,
        type: "movie",
        title: `Фильм ${i}`,
        poster: `/api/v1/images/tmdb/w500/small_${i}.jpg`,
        year: 2024,
        releaseDate: "2024-05-01",
      })),
    ]

    const futureOnlyPrewarmer = new CatalogPrewarmer({
      appFetch: async () =>
        new Response(JSON.stringify({ status: "success", data: { items: smallBatch } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      routeDelayMs: 0,
      imageDelayMs: 0,
      maxImagesPerCycle: 0,
    })
    await futureOnlyPrewarmer.runCycle()
    assert.equal(futureOnlyPrewarmer.status().swipeDeckSize, 10)
    const smallDeck = getWarmSwipeCandidates("all", 40)
    assert.equal(smallDeck.length, 10)
    assert.ok(!smallDeck.some((c) => c.id === "movie_future_doom"))
    await futureOnlyPrewarmer.stop()

    clearWarmSwipeCandidatesForTesting()
    const releasedItems = Array.from({ length: 240 }, (_, i) => ({
      id: `movie_rel_${i}`,
      type: i % 3 === 0 ? "tv" : "movie",
      title: `Вышедший фильм ${i}`,
      poster: `/api/v1/images/tmdb/w500/rel_${i}.jpg`,
      year: 2024,
      releaseDate: "2024-05-01",
    }))
    let routeCall = 0
    const prewarmer = new CatalogPrewarmer({
      appFetch: async () => {
        routeCall += 1
        const batch =
          routeCall === 1
            ? releasedItems.slice(0, 120)
            : routeCall === 2
              ? releasedItems.slice(120)
              : []
        return new Response(
          JSON.stringify({ status: "success", data: { items: batch } }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      },
      routeDelayMs: 0,
      imageDelayMs: 0,
      maxImagesPerCycle: 0,
    })

    await prewarmer.runCycle()
    assert.equal(prewarmer.status().swipeDeckSize, 240)
    await prewarmer.stop()
  })

  it("does not starve later categories when earlier routes already fill maxImagesPerCycle with cached posters", async () => {
    const cachedKeys = new Set<string>([
      "https://image.tmdb.org/t/p/w500/warm_0.jpg",
      "https://image.tmdb.org/t/p/w500/warm_1.jpg",
      "https://image.tmdb.org/t/p/w500/warm_2.jpg",
    ])
    const fetchedImages: string[] = []
    const mockImageCache: ImageDiskCacheAdapter = {
      maxBytes: 100 * 1024 * 1024,
      async has(key) {
        return cachedKeys.has(key)
      },
      async get() {
        return null
      },
      async set() {},
      async stats() {
        return { enabled: true, files: cachedKeys.size, bytes: 1024 }
      },
      async close() {},
    }

    const prewarmer = new CatalogPrewarmer({
      appFetch: async (req) => {
        const u = new URL(req.url)
        if (u.pathname.startsWith("/api/v1/images/")) {
          fetchedImages.push(u.pathname)
          return new Response(new Uint8Array([1, 2]), { status: 200 })
        }
        if (u.pathname === "/api/v1/trending") {
          return new Response(
            JSON.stringify({
              status: "success",
              data: {
                items: [0, 1, 2].map((i) => ({
                  id: `movie_w${i}`,
                  type: "movie",
                  title: `Warm ${i}`,
                  poster: `/api/v1/images/tmdb/w500/warm_${i}.jpg`,
                })),
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          )
        }
        if (u.pathname === "/api/v1/movies/top-rated" && u.searchParams.get("page") === "1") {
          return new Response(
            JSON.stringify({
              status: "success",
              data: {
                items: [
                  {
                    id: "movie_top1",
                    type: "movie",
                    title: "Побег из Шоушенка",
                    poster: "/api/v1/images/tmdb/w500/cold_top_1.jpg",
                  },
                ],
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          )
        }
        return new Response(JSON.stringify({ status: "success", data: { items: [] } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      },
      imageCache: mockImageCache,
      routeDelayMs: 0,
      imageDelayMs: 0,
      maxImagesPerCycle: 2,
    })

    await prewarmer.runCycle()
    const st = prewarmer.status()
    assert.equal(st.lastSkippedImages, 3)
    assert.equal(st.lastWarmedImages, 1)
    assert.deepEqual(fetchedImages, ["/api/v1/images/tmdb/w500/cold_top_1.jpg"])
    await prewarmer.stop()
  })
})

describe("websocket hub: auth, presence, messenger & watch party 2.0", () => {
  beforeEach(() => {
    clearWarmSwipeCandidatesForTesting()
    resetRuntimeAdapters()
    resetSearchState()
    catalog = installMockCatalog(buildFixtures())
    const mockFetch = globalThis.fetch
    const realFetch = catalog.originalFetch
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes("127.0.0.1")) return realFetch(input, init)
      return mockFetch(input, init)
    }) as typeof fetch
  })

  afterEach(() => {
    catalog?.restore()
    catalog = null
    resetRuntimeAdapters()
  })

  async function startTestWsServer(channelOwners: Record<string, string> = { ch_cinema: "alice" }) {
    const { kv, data: kvData } = createMemoryKvStore()
    setRuntimeAdapters({ kvStore: kv })

    const hub = new SlooshWebSocketHub({
      verifyToken: (t, opts) => verifyFirebaseIdToken(t, { ...opts, checkBan: false }),
      verifyChannelOwner: async (channelId, uid, isAdmin) =>
        isAdmin || channelOwners[channelId] === uid,
      offlineGraceMs: 0,
      heartbeatIntervalMs: 0,
    })

    const httpServer = createServer((_req, res) => {
      res.statusCode = 404
      res.end()
    })
    httpServer.on("upgrade", (req, socket, head) => {
      void hub.handleUpgrade(req, socket, head)
    })

    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()))
    const addr = httpServer.address() as any
    const baseWsUrl = `ws://127.0.0.1:${addr.port}/ws`

    const cleanup = async () => {
      await hub.close()
      await new Promise<void>((resolve) => httpServer.close(() => resolve()))
    }

    return { baseWsUrl, hub, kvData, cleanup }
  }

  async function connectWs(url: string, token?: string, protocols?: string[]) {
    const ws = new WebSocket(
      url,
      protocols,
      token ? { headers: { Authorization: `Bearer ${token}` } } : undefined
    )
    const queue = new MessageQueue(ws)
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve())
      ws.once("error", reject)
    })
    return { ws, queue }
  }

  it("rejects unauthenticated or wrong-audience upgrades and supports ping clock sync", async () => {
    const srv = await startTestWsServer()
    try {
      await assert.rejects(() => connectWs(srv.baseWsUrl), /401/)
      const badToken = await tokenFor("user-a", { audience: "wrong-app" })
      await assert.rejects(() => connectWs(srv.baseWsUrl, badToken), /401/)

      const goodToken = await tokenFor("user-a")
      const { ws, queue } = await connectWs(srv.baseWsUrl, goodToken)
      const hello = await queue.nextWhere((m) => m.type === "hello")
      assert.equal(hello.uid, "user-a")
      assert.equal(typeof hello.serverNowMs, "number")

      ws.send(JSON.stringify({ type: "ping", clientTsMs: 123456 }))
      const pong = await queue.nextWhere((m) => m.type === "pong")
      assert.equal(pong.clientTsMs, 123456)
      assert.equal(typeof pong.serverNowMs, "number")
      ws.close()
    } finally {
      await srv.cleanup()
    }
  })

  it("tracks online presence, DM typing/messages, channel updates, Watch Party sync & Swipe match", async () => {
    const srv = await startTestWsServer()
    try {
      const tokenA = await tokenFor("alice")
      const tokenB = await tokenFor("bob")
      const tokenC = await tokenFor("charlie")

      const a = await connectWs(srv.baseWsUrl, tokenA)
      await a.queue.nextWhere((m) => m.type === "hello")

      // Subscribe to bob before bob comes online
      a.ws.send(JSON.stringify({ type: "presence:subscribe", uids: ["bob"] }))
      const snap = await a.queue.nextWhere((m) => m.type === "presence:snapshot")
      assert.equal(snap.users.bob.isOnline, false)

      // Bob connects -> Alice receives immediate online push
      const b = await connectWs(srv.baseWsUrl, tokenB)
      await b.queue.nextWhere((m) => m.type === "hello")
      const onlineEvt = await a.queue.nextWhere((m) => m.type === "presence:update" && m.uid === "bob")
      assert.equal(onlineEvt.isOnline, true)

      // Messenger DM typing + event validation (forged chatId blocked; genuine delivered)
      const chatId = ["alice", "bob"].sort().join("_")
      const c = await connectWs(srv.baseWsUrl, tokenC)
      await c.queue.nextWhere((m) => m.type === "hello")
      c.ws.send(JSON.stringify({ type: "chat:typing", chatId, peerUid: "bob", isTyping: true }))

      a.ws.send(JSON.stringify({ type: "chat:typing", chatId, peerUid: "bob", isTyping: true }))
      const typingEvt = await b.queue.nextWhere((m) => m.type === "chat:typing")
      assert.equal(typingEvt.senderUid, "alice")
      assert.equal(typingEvt.isTyping, true)

      // Charlie cannot spoof Alice's senderId in DM
      a.ws.send(
        JSON.stringify({
          type: "chat:event",
          chatId,
          peerUid: "bob",
          action: "message",
          messageId: "msg_spoof",
          message: { id: "msg_spoof", senderId: "bob", text: "Fake!" },
        })
      )
      const senderErr = await a.queue.nextWhere((m) => m.type === "error" && m.code === "forbidden_sender")
      assert.equal(senderErr.code, "forbidden_sender")

      a.ws.send(
        JSON.stringify({
          type: "chat:event",
          chatId,
          peerUid: "bob",
          action: "message",
          messageId: "msg_1",
          message: { id: "msg_1", senderId: "alice", text: "Привет!" },
        })
      )
      const dmEvt = await b.queue.nextWhere((m) => m.type === "chat:event" && m.messageId === "msg_1")
      assert.equal(dmEvt.senderUid, "alice")
      assert.equal(dmEvt.message.text, "Привет!")

      // Channel subscribe + owner enforcement (non-owner cannot forge post/delete/pin, but can react)
      b.ws.send(JSON.stringify({ type: "channel:subscribe", channelIds: ["ch_cinema"] }))
      a.ws.send(JSON.stringify({ type: "channel:subscribe", channelIds: ["ch_cinema"] }))
      await new Promise((r) => setTimeout(r, 20))

      c.ws.send(
        JSON.stringify({
          type: "channel:event",
          channelId: "ch_cinema",
          postId: "forged_post",
          action: "post",
          post: { id: "forged_post", text: "hacked" },
        })
      )
      const chErr = await c.queue.nextWhere((m) => m.type === "error" && m.code === "forbidden_channel")
      assert.equal(chErr.code, "forbidden_channel")

      a.ws.send(
        JSON.stringify({
          type: "channel:event",
          channelId: "ch_cinema",
          postId: "post_1",
          action: "post",
        })
      )
      const chEvt = await b.queue.nextWhere((m) => m.type === "channel:event" && m.postId === "post_1")
      assert.equal(chEvt.actorUid, "alice")

      b.ws.send(
        JSON.stringify({
          type: "channel:event",
          channelId: "ch_cinema",
          postId: "post_1",
          action: "reaction",
          emoji: "❤️",
        })
      )
      const chReact = await a.queue.nextWhere((m) => m.type === "channel:event" && m.action === "reaction")
      assert.equal(chReact.actorUid, "bob")
      assert.equal(chReact.emoji, "❤️")

      // Watch Party 2.0: Swipe Room mutual match -> live playback sync -> live reactions -> close
      const swipePartyId = "wp_swipe_1"
      a.ws.send(
        JSON.stringify({
          type: "wp:swipe:create",
          partyId: swipePartyId,
          guestUid: "bob",
          hostName: "Алиса",
          category: "all",
          deck: [
            { id: "kp_10", mediaType: "movie", title: "Начало", year: 2010 },
            { id: "kp_20", mediaType: "movie", title: "Дюна", year: 2021 },
            { id: "kp_30", mediaType: "tv", title: "Во все тяжкие", year: 2008 },
            { id: "kp_40", mediaType: "movie", title: "Интерстеллар", year: 2014 },
          ],
        })
      )
      const invite = await b.queue.nextWhere((m) => m.type === "wp:invite" && m.partyId === swipePartyId)
      assert.equal(invite.mode, "swipe")

      b.ws.send(JSON.stringify({ type: "wp:swipe:join", partyId: swipePartyId }))
      await b.queue.nextWhere((m) => m.type === "wp:swipe:state" && m.partyId === swipePartyId)

      // Alice likes kp_10, Bob skips kp_10 (no match yet)
      a.ws.send(JSON.stringify({ type: "wp:swipe:vote", partyId: swipePartyId, mediaId: "kp_10", liked: true }))
      b.ws.send(JSON.stringify({ type: "wp:swipe:vote", partyId: swipePartyId, mediaId: "kp_10", liked: false }))
      await b.queue.nextWhere((m) => m.type === "wp:swipe:progress" && m.mediaId === "kp_10")

      // Both like kp_20 -> mutual match delivered to BOTH
      a.ws.send(JSON.stringify({ type: "wp:swipe:vote", partyId: swipePartyId, mediaId: "kp_20", liked: true }))
      b.ws.send(JSON.stringify({ type: "wp:swipe:vote", partyId: swipePartyId, mediaId: "kp_20", liked: true }))
      const matchA = await a.queue.nextWhere((m) => m.type === "wp:swipe:match")
      const matchB = await b.queue.nextWhere((m) => m.type === "wp:swipe:match")
      assert.equal(matchA.matchedMedia.id, "kp_20")
      assert.equal(matchB.matchedMedia.title, "Дюна")

      // Joining a nonexistent room returns wp:not_found (never wp:closed)
      b.ws.send(JSON.stringify({ type: "wp:join", partyId: "wp_missing_999" }))
      const missingEvt = await b.queue.nextWhere((m) => m.type === "wp:not_found" && m.partyId === "wp_missing_999")
      assert.equal(missingEvt.partyId, "wp_missing_999")

      // Transition into playback Watch Party 2.0 linked to swipePartyId -> notifies peer Bob
      const watchPartyId = "wp_play_1"
      a.ws.send(
        JSON.stringify({
          type: "wp:create",
          partyId: watchPartyId,
          guestUid: "bob",
          swipePartyId,
          hostName: "Алиса",
          mediaId: "kp_20",
          mediaType: "movie",
          title: "Дюна",
          positionSec: 0,
          isPlaying: false,
        })
      )
      await a.queue.nextWhere((m) => m.type === "wp:state" && m.room?.partyId === watchPartyId)
      const launchedNotice = await b.queue.nextWhere((m) => m.type === "wp:swipe:launched" && m.watchPartyId === watchPartyId)
      assert.equal(launchedNotice.swipePartyId, swipePartyId)

      // Charlie cannot overwrite an existing active Watch Party room
      c.ws.send(
        JSON.stringify({
          type: "wp:create",
          partyId: watchPartyId,
          mediaId: "kp_99",
          title: "Hijack",
        })
      )
      const hijackErr = await c.queue.nextWhere((m) => m.type === "error" && m.code === "forbidden_wp")
      assert.equal(hijackErr.code, "forbidden_wp")

      b.ws.send(JSON.stringify({ type: "wp:join", partyId: watchPartyId, displayName: "Боб" }))
      await b.queue.nextWhere((m) => m.type === "wp:state" && m.room?.partyId === watchPartyId)

      // Charlie (uninvited) cannot join Alice & Bob's party
      c.ws.send(JSON.stringify({ type: "wp:join", partyId: watchPartyId }))
      const forbidden = await c.queue.nextWhere((m) => m.type === "error" && m.code === "forbidden_wp")
      assert.equal(forbidden.code, "forbidden_wp")

      // Playback sync + live reaction
      a.ws.send(
        JSON.stringify({
          type: "wp:sync",
          partyId: watchPartyId,
          actionType: "play",
          isPlaying: true,
          positionSec: 125.5,
          playbackRate: 1.0,
          scheduledStartMs: Date.now() + 200,
          actorName: "Алиса",
        })
      )
      const syncB = await b.queue.nextWhere((m) => m.type === "wp:sync" && m.partyId === watchPartyId)
      assert.equal(syncB.playback.isPlaying, true)
      assert.equal(syncB.playback.positionSec, 125.5)
      assert.equal(syncB.playback.seq, 2)

      // Room state is persisted in KV (Redis)
      assert.ok(srv.kvData.has(`wp:room:v1:${watchPartyId}`))

      b.ws.send(JSON.stringify({ type: "wp:reaction", partyId: watchPartyId, emoji: "🔥", senderName: "Боб" }))
      const rxA = await a.queue.nextWhere((m) => m.type === "wp:reaction")
      assert.equal(rxA.emoji, "🔥")
      assert.equal(rxA.senderUid, "bob")

      a.ws.send(JSON.stringify({ type: "wp:leave", partyId: watchPartyId, closeParty: true }))
      const closedB = await b.queue.nextWhere((m) => m.type === "wp:closed" && m.partyId === watchPartyId)
      assert.equal(closedB.closedByUid, "alice")

      a.ws.close()
      b.ws.close()
      c.ws.close()
    } finally {
      await srv.cleanup()
    }
  })

  it("never recycles a movie deck for TV and lets the host return to all", async () => {
    const srv = await startTestWsServer()
    try {
      const host = await connectWs(srv.baseWsUrl, await tokenFor("alice"))
      const partyId = "wp_reset_category"
      const deck = Array.from({ length: 4 }, (_, i) => ({
        id: "movie_" + i, mediaType: "movie", title: "Movie " + i,
      }))
      host.ws.send(JSON.stringify({ type: "wp:swipe:create", partyId, category: "movie", deck }))
      const nextState = () => host.queue.nextWhere(m => m.type === "wp:swipe:state")
      assert.equal((await nextState()).swipe.deck.length, 4)
      for (const category of ["tv", "all"]) {
        host.ws.send(JSON.stringify({ type: "wp:swipe:reset", partyId, category }))
        const { swipe } = await nextState()
        assert.equal(swipe.category, category)
        if (category === "tv") assert.equal(swipe.deck.length, 0)
      }
    } finally {
      await srv.cleanup()
    }
  })

  it("broadcasts each playback command in sequence while Redis is busy", async () => {
    const srv = await startTestWsServer()
    let release!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    try {
      const a = await connectWs(srv.baseWsUrl, await tokenFor("alice"))
      const b = await connectWs(srv.baseWsUrl, await tokenFor("bob"))
      const partyId = "wp_fast_sync"
      a.ws.send(JSON.stringify({ type: "wp:create", partyId, guestUid: "bob",
        mediaId: "movie_500", mediaType: "movie", title: "Film" }))
      await a.queue.nextWhere(m => m.type === "wp:state")
      b.ws.send(JSON.stringify({ type: "wp:join", partyId }))
      await b.queue.nextWhere(m => m.type === "wp:state")
      const { kv } = createMemoryKvStore()
      const save = kv.setJson
      kv.setJson = async (key, value) => {
        await save(key, value)
        if (key.startsWith("wp:room:") && (value as any).playback.seq === 2) await blocked
      }
      setRuntimeAdapters({ kvStore: kv })
      for (const actionType of ["play", "pause"]) {
        a.ws.send(JSON.stringify({ type: "wp:sync", partyId, actionType,
          isPlaying: actionType === "play", positionSec: 12 }))
      }
      const first = await b.queue.nextWhere(m => m.type === "wp:sync")
      release()
      const second = await b.queue.nextWhere(m => m.type === "wp:sync")
      assert.deepEqual([first, second].map(m => [m.playback.seq, m.playback.actionType]),
        [[2, "play"], [3, "pause"]])
    } finally {
      release()
      await srv.cleanup()
    }
  })

  it("preserves playback.seq & participants on host wp:create reconnect, collapses concurrent swipePartyId launches, and re-attaches on wp:swipe:reset", async () => {
    const srv = await startTestWsServer()
    try {
      const tokenA = await tokenFor("alice")
      const tokenB = await tokenFor("bob")

      const a = await connectWs(srv.baseWsUrl, tokenA)
      await a.queue.nextWhere((m) => m.type === "hello")
      const b = await connectWs(srv.baseWsUrl, tokenB)
      await b.queue.nextWhere((m) => m.type === "hello")

      const swipePartyId = "wp_swipe_coll"
      a.ws.send(
        JSON.stringify({
          type: "wp:swipe:create",
          partyId: swipePartyId,
          guestUid: "bob",
          hostName: "Алиса",
          category: "all",
          deck: [
            { id: "movie_500", mediaType: "movie", title: "Начало", year: 2010 },
            { id: "movie_501", mediaType: "movie", title: "Интерстеллар", year: 2014 },
          ],
        })
      )
      await a.queue.nextWhere((m) => m.type === "wp:swipe:state" && m.partyId === swipePartyId)
      b.ws.send(JSON.stringify({ type: "wp:swipe:join", partyId: swipePartyId }))
      await b.queue.nextWhere((m) => m.type === "wp:swipe:state" && m.partyId === swipePartyId)

      // Alice creates watch party from swipe room; Bob joins; Alice advances playback seq to 2
      const firstWpId = "wp_first_room"
      a.ws.send(
        JSON.stringify({
          type: "wp:create",
          partyId: firstWpId,
          swipePartyId,
          guestUid: "bob",
          hostName: "Алиса",
          mediaId: "movie_500",
          mediaType: "movie",
          title: "Начало",
          positionSec: 0,
          isPlaying: true,
        })
      )
      await a.queue.nextWhere((m) => m.type === "wp:state" && m.room?.partyId === firstWpId)
      await b.queue.nextWhere((m) => m.type === "wp:invite" && m.partyId === firstWpId)

      b.ws.send(JSON.stringify({ type: "wp:join", partyId: firstWpId, displayName: "Боб" }))
      await b.queue.nextWhere((m) => m.type === "wp:state" && m.room?.partyId === firstWpId)

      a.ws.send(
        JSON.stringify({
          type: "wp:sync",
          partyId: firstWpId,
          actionType: "seek",
          isPlaying: true,
          positionSec: 42.5,
          playbackRate: 1.0,
        })
      )
      await b.queue.nextWhere((m) => m.type === "wp:sync" && m.playback?.seq === 2)

      // Bob concurrently tries wp:create with the same swipePartyId -> redirects to firstWpId instead of forking
      b.ws.send(
        JSON.stringify({
          type: "wp:create",
          partyId: "wp_second_fork",
          swipePartyId,
          guestUid: "alice",
          hostName: "Боб",
          mediaId: "movie_500",
          mediaType: "movie",
          title: "Начало",
          positionSec: 0,
          isPlaying: true,
        })
      )
      const redirect = await b.queue.nextWhere((m) => m.type === "wp:swipe:launched" && m.swipePartyId === swipePartyId)
      assert.equal(redirect.watchPartyId, firstWpId)

      // Alice reconnects and re-sends wp:create(firstWpId) -> seq remains 2, bob stays in participantUids, NO duplicate wp:invite to Bob
      a.ws.close()
      const a2 = await connectWs(srv.baseWsUrl, tokenA)
      await a2.queue.nextWhere((m) => m.type === "hello")
      a2.ws.send(
        JSON.stringify({
          type: "wp:create",
          partyId: firstWpId,
          guestUid: "bob",
          hostName: "Алиса",
          mediaId: "movie_500",
          mediaType: "movie",
          title: "Начало",
          positionSec: 0,
          isPlaying: false,
        })
      )
      const reconState = await a2.queue.nextWhere((m) => m.type === "wp:state" && m.room?.partyId === firstWpId)
      assert.equal(reconState.room.playback.seq, 2)
      assert.equal(reconState.room.playback.positionSec, 42.5)
      assert.ok(reconState.room.participantUids.includes("bob"))

      await assert.rejects(
        () => b.queue.nextWhere((m) => m.type === "wp:invite" && m.partyId === firstWpId, 180),
        /Timed out/
      )

      // Alice calls wp:swipe:reset while previously attached to firstWpId -> re-attaches and receives wp:swipe:state
      a2.ws.send(JSON.stringify({ type: "wp:swipe:reset", partyId: swipePartyId, category: "movie" }))
      const resetState = await a2.queue.nextWhere((m) => m.type === "wp:swipe:state" && m.partyId === swipePartyId)
      assert.equal(resetState.swipe.category, "movie")
      assert.deepEqual(resetState.swipe.votes, {})

      a2.ws.close()
      b.ws.close()
    } finally {
      await srv.cleanup()
    }
  })

  it("supports auth:refresh and closes banned accounts on refresh + sends Content-Length on upgrade rejection", async () => {
    const bannedUids = new Set<string>()
    const { kv } = createMemoryKvStore()
    setRuntimeAdapters({ kvStore: kv })

    const hub = new SlooshWebSocketHub({
      verifyToken: async (t, opts) => {
        const res = await verifyFirebaseIdToken(t, { ...opts, checkBan: false })
        if (res.ok && bannedUids.has(res.uid)) {
          return { ok: false, status: 403, error: "Forbidden: Account suspended" }
        }
        return res
      },
      offlineGraceMs: 0,
      heartbeatIntervalMs: 0,
    })

    const httpServer = createServer((_req, res) => {
      res.statusCode = 404
      res.end()
    })
    httpServer.on("upgrade", (req, socket, head) => {
      void hub.handleUpgrade(req, socket, head)
    })

    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()))
    const addr = httpServer.address() as any
    const baseWsUrl = `ws://127.0.0.1:${addr.port}/ws`

    try {
      // Raw TCP HTTP/1.1 upgrade probe without token -> exact Content-Length & prompt EOF close
      const rawResponse = await new Promise<string>((resolve, reject) => {
        const sock = netConnect({ host: "127.0.0.1", port: addr.port }, () => {
          sock.write(
            `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${addr.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`
          )
        })
        let buf = ""
        sock.setTimeout(1500, () => reject(new Error("Raw upgrade probe timed out waiting for EOF")))
        sock.on("data", (chunk) => {
          buf += chunk.toString("utf8")
        })
        sock.on("end", () => resolve(buf))
        sock.on("error", reject)
      })
      assert.match(rawResponse, /^HTTP\/1\.1 401 Unauthorized/)
      assert.match(rawResponse, /Content-Length:\s*\d+/i)
      assert.match(rawResponse, /Connection:\s*close/i)

      // auth:refresh success then banned user kick (close code 4003)
      const token1 = await tokenFor("alice-refresh")
      const token2 = await tokenFor("alice-refresh")
      const conn = await connectWs(baseWsUrl, token1)
      await conn.queue.nextWhere((m) => m.type === "hello")

      conn.ws.send(JSON.stringify({ type: "auth:refresh", token: token2 }))
      const refreshed = await conn.queue.nextWhere((m) => m.type === "auth:refreshed")
      assert.equal(typeof refreshed.serverNowMs, "number")

      bannedUids.add("alice-refresh")
      const closedPromise = new Promise<number>((resolve) => {
        conn.ws.once("close", (code) => resolve(code))
      })
      conn.ws.send(JSON.stringify({ type: "auth:refresh", token: token2 }))
      const closeCode = await closedPromise
      assert.equal(closeCode, 4003)
    } finally {
      await hub.close()
      await new Promise<void>((resolve) => httpServer.close(() => resolve()))
    }
  })
})
