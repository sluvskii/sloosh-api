import { describe, it, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm, utimes, writeFile, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Hono } from "hono"
import { cors } from "hono/cors"
import { exportJWK, generateKeyPair, SignJWT } from "jose"
import {
  getInternalRevalidateHeaderValue,
  INTERNAL_REVALIDATE_HEADER,
  resetRuntimeAdapters,
  resolveResponseCachePolicy,
  setRuntimeAdapters,
  type CachedHttpEntry,
  type RateLimitAdapter,
  type ResponseCacheAdapter,
} from "../src/services/runtimeAdapters"
import {
  ageJwksCacheForTesting,
  resetSecurityStateForTesting,
  securityMiddleware,
} from "../src/middleware/security"
import {
  clearMemoryRateLimitBucketsForTesting,
  extractClientIp,
  rateLimitMiddleware,
  resolveRateLimitRule,
} from "../src/middleware/rateLimit"
import {
  createResponseCacheMiddleware,
  resetResponseCacheMiddlewareStateForTesting,
} from "../src/middleware/responseCache"
import { ImageDiskCache } from "../src/node/imageDiskCache"
import app from "../src/index"
import { mediaRouter } from "../src/routes/media"
import { detailsCache, imageNotFoundCache, listCache } from "../src/services/cache"
import {
  applyOverridesToDetails,
  applyOverridesToMediaResponseCopy,
  deleteOverride,
  fetchRemoteOverridesIfNeeded,
  getOverride,
  resetOverridesStateForTesting,
  saveOverride,
  setOverridesInvalidator,
} from "../src/services/overrides"
import { clearTmdbSubrequestCache } from "../src/services/tmdb"
import { executeSearch } from "../src/search/service"
import { clearVocabulary, dictionarySuggestions, fuzzyTitleCandidates, rememberTitle } from "../src/search/vocabulary"
import { buildFixtures, installMockCatalog } from "./helpers/mock-catalog"
import { resetSearchState } from "./helpers/reset"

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

describe("securityMiddleware: JWKS stale-key fallback, 503 vs 401 & RTDB ban backoff", () => {
  const originalFetch = globalThis.fetch
  const originalJwksEnv = process.env.FIREBASE_JWKS_URL

  beforeEach(() => {
    resetSecurityStateForTesting()
    delete process.env.FIREBASE_JWKS_URL
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    if (originalJwksEnv !== undefined) {
      process.env.FIREBASE_JWKS_URL = originalJwksEnv
    } else {
      delete process.env.FIREBASE_JWKS_URL
    }
    resetSecurityStateForTesting()
  })

  it("returns 503 (never 401) on cold JWKS outage, keeps verifying with stale keys on 6h outage, and backs off RTDB ban failures", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256")
    const jwk = await exportJWK(publicKey)
    jwk.kid = "test-kid-1"
    jwk.alg = "RS256"
    jwk.use = "sig"
    const jwksJson = JSON.stringify({ keys: [jwk] })

    const validToken = await new SignJWT({ sub: "user-42" })
      .setProtectedHeader({ alg: "RS256", kid: "test-kid-1" })
      .setIssuer("https://securetoken.google.com/sloosh-77434")
      .setAudience("sloosh-77434")
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(privateKey)

    const testApp = new Hono()
    testApp.use("/api/*", securityMiddleware)
    testApp.get("/api/v1/ping", (c) => c.json({ ok: true }))

    // 1. Cold JWKS failure -> 503 with Retry-After (NOT 401)
    let jwksMode: "fail" | "ok" = "fail"
    let rtdbCalls = 0
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes("googleapis.com")) {
        if (jwksMode === "fail") return new Response("Unavailable", { status: 503 })
        return new Response(jwksJson, { status: 200, headers: { "Content-Type": "application/json" } })
      }
      if (url.includes("firebaseio.com")) {
        rtdbCalls += 1
        return new Response("RTDB down", { status: 503 })
      }
      return new Response("not found", { status: 404 })
    }) as typeof fetch

    const coldOutage = await testApp.fetch(
      new Request("http://test/api/v1/ping", { headers: { Authorization: `Bearer ${validToken}` } })
    )
    assert.equal(coldOutage.status, 503)
    assert.equal(coldOutage.headers.get("Retry-After"), "5")

    // 2. JWKS recovers -> warm cache succeeds; RTDB 503 fails open & caches 30s backoff
    jwksMode = "ok"
    const ok1 = await testApp.fetch(
      new Request("http://test/api/v1/ping", { headers: { Authorization: `Bearer ${validToken}` } })
    )
    assert.equal(ok1.status, 200)
    assert.equal(rtdbCalls, 1)

    // Subsequent call must NOT hit failing RTDB again (backoff cached!)
    const ok2 = await testApp.fetch(
      new Request("http://test/api/v1/ping", { headers: { Authorization: `Bearer ${validToken}` } })
    )
    assert.equal(ok2.status, 200)
    assert.equal(rtdbCalls, 1)

    // 3. Age cached JWKS beyond 6h AND simulate Google JWKS outage -> MUST STILL VERIFY 200!
    ageJwksCacheForTesting(Date.now() - 7 * 60 * 60 * 1000)
    jwksMode = "fail"
    const staleSurvived = await testApp.fetch(
      new Request("http://test/api/v1/ping", { headers: { Authorization: `Bearer ${validToken}` } })
    )
    assert.equal(staleSurvived.status, 200)

    // 4. Genuine invalid token -> 401 with sanitized message
    const invalid = await testApp.fetch(
      new Request("http://test/api/v1/ping", { headers: { Authorization: "Bearer totally.invalid.jwt" } })
    )
    assert.equal(invalid.status, 401)
    const invalidBody = (await invalid.json()) as any
    assert.equal(invalidBody.message, "Unauthorized: Invalid or expired token.")

    // 5. Key rotation (unknown kid) while Google JWKS reload is in 30s failure cooldown -> 503 (NOT 401)
    const rotated = await generateKeyPair("RS256")
    const rotatedToken = await new SignJWT({ sub: "user-99" })
      .setProtectedHeader({ alg: "RS256", kid: "rotated-kid-2" })
      .setIssuer("https://securetoken.google.com/sloosh-77434")
      .setAudience("sloosh-77434")
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(rotated.privateKey)
    // Wait briefly so the background SWR reload triggered in step 3 records lastJwksFailureAt
    await new Promise((r) => setTimeout(r, 30))
    const rotatedDuringOutage = await testApp.fetch(
      new Request("http://test/api/v1/ping", { headers: { Authorization: `Bearer ${rotatedToken}` } })
    )
    assert.equal(rotatedDuringOutage.status, 503)
  })
})

describe("rateLimitMiddleware: normalized buckets, anti-spoofing, internal SWR bypass", () => {
  afterEach(() => {
    resetRuntimeAdapters()
    clearMemoryRateLimitBucketsForTesting()
  })

  it("collapses dynamic IDs and unifies v1/v2 into shared route buckets", () => {
    assert.equal(resolveRateLimitRule("/api/v1/movie/101").bucket, "details")
    assert.equal(resolveRateLimitRule("/api/v1/movie/202").bucket, "details")
    assert.equal(resolveRateLimitRule("/api/v2/tv/999").bucket, "details")
    assert.equal(resolveRateLimitRule("/api/v1/person/55").bucket, "details")
    assert.equal(resolveRateLimitRule("/api/v1/streams/alloha").bucket, resolveRateLimitRule("/api/v2/streams/alloha").bucket)
    assert.equal(resolveRateLimitRule("/api/v1/config/streams").bucket, resolveRateLimitRule("/api/v2/config/streams").bucket)
    assert.equal(resolveRateLimitRule("/api/v1/tv/popular").bucket, "catalog")
    assert.equal(resolveRateLimitRule("/api/v1/collection/marvel").bucket, "catalog")
    assert.equal(resolveRateLimitRule("/api/v1/images/tmdb/w500/a.jpg").bucket, "images:tmdb")
    assert.ok(resolveRateLimitRule("/api/v1/images/tmdb/w500/a.jpg").max >= 3000)
  })

  it("ignores spoofed CF-Connecting-IP / X-Vercel-Forwarded-For / leftmost XFF in node-docker runtime", () => {
    const headers = new Headers({
      "cf-connecting-ip": "198.51.100.77",
      "x-vercel-forwarded-for": "203.0.113.5",
      "x-forwarded-for": "198.51.100.99, 10.0.0.2",
      "x-real-ip": "185.12.34.56",
    })
    assert.equal(extractClientIp((n) => headers.get(n) ?? undefined, "node-docker"), "185.12.34.56")
    // Edge runtime still respects CF-Connecting-IP
    assert.equal(extractClientIp((n) => headers.get(n) ?? undefined, "edge"), "198.51.100.77")
  })

  it("skips rate limiting for trusted internal SWR revalidations, but charges external x-sloosh-revalidate: 1", async () => {
    const seenKeys: string[] = []
    const adapter: RateLimitAdapter = {
      async increment(key) {
        seenKeys.push(key)
        return { count: seenKeys.length, resetSec: 60 }
      },
    }
    setRuntimeAdapters({ rateLimit: adapter, runtimeName: "node-docker" })

    const testApp = new Hono()
    testApp.use("/api/*", rateLimitMiddleware)
    testApp.get("/api/v1/popular", (c) => c.json({ ok: true }))
    testApp.get("/api/v1/images/tmdb/:size/*", (c) => c.text("ok"))

    // Trusted internal revalidation -> 0 rate-limit charges
    const internal = await testApp.fetch(
      new Request("http://test/api/v1/popular", {
        headers: { [INTERNAL_REVALIDATE_HEADER]: getInternalRevalidateHeaderValue() },
      })
    )
    assert.equal(internal.status, 200)
    assert.equal(seenKeys.length, 0)

    // External fake header -> MUST be charged against x-real-ip (ignoring spoofed cf-connecting-ip)
    const external = await testApp.fetch(
      new Request("http://test/api/v1/popular", {
        headers: {
          "x-sloosh-revalidate": "1",
          "cf-connecting-ip": "198.51.100.1",
          "x-real-ip": "91.200.10.20",
        },
      })
    )
    assert.equal(external.status, 200)
    assert.deepEqual(seenKeys, ["ip:91.200.10.20:catalog"])

    // Static TMDB image proxy uses zero-RTT in-memory rate limiting (no Redis round-trip per poster)
    const imgRes = await testApp.fetch(
      new Request("http://test/api/v1/images/tmdb/w500/poster.jpg", {
        headers: { "x-real-ip": "91.200.10.20" },
      })
    )
    assert.equal(imgRes.status, 200)
    assert.deepEqual(seenKeys, ["ip:91.200.10.20:catalog"])
  })
})

describe("responseCacheMiddleware: coalescing, anti-bypass, clean STALE-IF-ERROR & ETag 304", () => {
  afterEach(() => {
    resetRuntimeAdapters()
    resetResponseCacheMiddlewareStateForTesting()
  })

  it("coalesces concurrent cold misses onto 1 origin execution and rejects external x-sloosh-revalidate: 1", async () => {
    const { adapter } = createMemoryResponseCache()
    setRuntimeAdapters({ responseCache: adapter })

    let originCalls = 0
    const testApp = new Hono()
    testApp.use("/api/*", createResponseCacheMiddleware((req) => Promise.resolve(testApp.fetch(req))))
    testApp.get("/api/v1/popular", async (c) => {
      originCalls += 1
      await new Promise((r) => setTimeout(r, 30))
      return c.json({ status: "success", data: { items: [{ id: `movie_${originCalls}` }] } })
    })

    const responses = await Promise.all(
      Array.from({ length: 12 }, () => testApp.fetch(new Request("http://test/api/v1/popular?page=1")))
    )
    assert.equal(originCalls, 1)
    for (const res of responses) {
      assert.equal(res.status, 200)
      const json = (await res.json()) as any
      assert.equal(json.data.items[0].id, "movie_1")
    }
    const cacheHeaders = responses.map((r) => r.headers.get("X-Cache"))
    assert.equal(cacheHeaders.filter((h) => h === "MISS").length, 1)
    assert.equal(cacheHeaders.filter((h) => h === "COALESCED").length, 11)

    // External x-sloosh-revalidate: 1 MUST NOT bypass Redis
    const spoofed = await testApp.fetch(
      new Request("http://test/api/v1/popular?page=1", { headers: { "x-sloosh-revalidate": "1" } })
    )
    assert.equal(spoofed.headers.get("X-Cache"), "HIT")
    assert.equal(originCalls, 1)
  })

  it("returns ETag + 304 Not Modified, preserves X-Search-Contract on HIT, and never leaks 502 error headers on STALE-IF-ERROR", async () => {
    const { adapter, store } = createMemoryResponseCache()
    setRuntimeAdapters({ responseCache: adapter })

    let fail = false
    const testApp = new Hono()
    testApp.use("*", cors({ origin: "*" }))
    testApp.use("/api/*", createResponseCacheMiddleware((req) => Promise.resolve(testApp.fetch(req))))
    testApp.get("/api/v1/search", (c) => {
      if (fail) {
        c.header("Cache-Control", "no-store")
        c.header("X-Search-Cache", "bypass")
        c.header("X-Search-Source", "error")
        return c.json({ status: "error" }, 502)
      }
      c.header("X-Search-Contract", "2026-11-16")
      c.header("X-Search-Source", "title")
      return c.json({ status: "success", data: { results: [{ id: "1" }], items: [{ id: "1" }] } })
    })

    const miss = await testApp.fetch(new Request("http://test/api/v1/search?query=dune"))
    assert.equal(miss.status, 200)
    const etag = miss.headers.get("ETag")
    assert.ok(etag && etag.startsWith('W/"'))

    // HIT preserves X-Search-Contract and CORS
    const hit = await testApp.fetch(new Request("http://test/api/v1/search?query=dune"))
    assert.equal(hit.status, 200)
    assert.equal(hit.headers.get("X-Cache"), "HIT")
    assert.equal(hit.headers.get("X-Search-Contract"), "2026-11-16")
    assert.equal(hit.headers.get("Access-Control-Allow-Origin"), "*")

    // Matching If-None-Match returns 304 with empty body
    const notMod = await testApp.fetch(
      new Request("http://test/api/v1/search?query=dune", { headers: { "If-None-Match": etag! } })
    )
    assert.equal(notMod.status, 304)
    assert.equal(await notMod.text(), "")
    assert.equal(notMod.headers.get("ETag"), etag)

    // Age past staleUntil and fail upstream -> STALE-IF-ERROR must NOT leak error headers!
    const key = "e0:/api/v1/search?query=dune"
    const entry = store.get(key)!
    store.set(key, { ...entry, freshUntil: Date.now() - 10_000, staleUntil: Date.now() - 1_000 })
    fail = true

    const rescued = await testApp.fetch(new Request("http://test/api/v1/search?query=dune"))
    assert.equal(rescued.status, 200)
    assert.equal(rescued.headers.get("X-Cache"), "STALE-IF-ERROR")
    assert.equal(rescued.headers.get("Access-Control-Allow-Origin"), "*")
    assert.equal(rescued.headers.get("X-Search-Contract"), "2026-11-16")
    assert.equal(rescued.headers.get("X-Search-Source"), "title")
    assert.equal(rescued.headers.get("X-Search-Cache"), null)
    assert.doesNotMatch(rescued.headers.get("Cache-Control") || "", /no-store/)
  })

  it("applies short 45s TTL to empty catalog lists including /tv/popular, /tv/top-rated, and /related/studio", () => {
    const emptyJson = JSON.stringify({ status: "success", data: { results: [], items: [] } })
    const nonEmptyJson = JSON.stringify({ status: "success", data: { results: [{ id: "1" }], items: [{ id: "1" }] } })

    assert.deepEqual(resolveResponseCachePolicy("/api/v1/popular", emptyJson), { freshSec: 45, staleSec: 60 })
    assert.deepEqual(resolveResponseCachePolicy("/api/v1/tv/popular", emptyJson), { freshSec: 45, staleSec: 60 })
    assert.deepEqual(resolveResponseCachePolicy("/api/v1/tv/top-rated", emptyJson), { freshSec: 45, staleSec: 60 })
    assert.deepEqual(resolveResponseCachePolicy("/api/v1/media/movie/123/related/studio", emptyJson), { freshSec: 45, staleSec: 60 })

    assert.deepEqual(resolveResponseCachePolicy("/api/v1/tv/popular", nonEmptyJson), { freshSec: 600, staleSec: 86_400 })
    assert.deepEqual(resolveResponseCachePolicy("/api/v1/tv/top-rated", nonEmptyJson), { freshSec: 600, staleSec: 86_400 })
    assert.deepEqual(resolveResponseCachePolicy("/api/v1/media/movie/123/related/studio", nonEmptyJson), { freshSec: 600, staleSec: 86_400 })
    assert.deepEqual(resolveResponseCachePolicy("/api/v1/tv/1396", nonEmptyJson), { freshSec: 7_200, staleSec: 604_800 })
  })

  it("sets Cache-Control: no-store on coalesced follower error responses", async () => {
    const { adapter } = createMemoryResponseCache()
    setRuntimeAdapters({ responseCache: adapter })

    const testApp = new Hono()
    testApp.use("/api/*", createResponseCacheMiddleware((req) => Promise.resolve(testApp.fetch(req))))
    testApp.get("/api/v1/movie/502", async (c) => {
      await new Promise((r) => setTimeout(r, 25))
      return c.json({ status: "error", message: "Upstream error" }, 502)
    })

    const [r1, r2] = await Promise.all([
      testApp.fetch(new Request("http://test/api/v1/movie/502")),
      testApp.fetch(new Request("http://test/api/v1/movie/502")),
    ])
    assert.equal(r1.status, 502)
    assert.equal(r2.status, 502)
    assert.equal(r2.headers.get("Cache-Control"), "no-store")
  })
})

describe("image proxy & ImageDiskCache: single-write dedup, mutable Cache-Control, size validation, non-blocking stats", () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    detailsCache.clear()
    imageNotFoundCache.clear()
    resetOverridesStateForTesting()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    resetRuntimeAdapters()
    detailsCache.clear()
    imageNotFoundCache.clear()
    resetOverridesStateForTesting()
  })

  it("writes NVMe disk ONCE for 15 concurrent cold requests, keeps stats accurate, and returns identical bytes", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "sloosh-img-dedup-"))
    const diskCache = new ImageDiskCache({ dir: tempDir, maxBytes: 10 * 1024 * 1024, pruneIntervalMs: 0 })
    let diskSetCalls = 0
    const origSet = diskCache.set.bind(diskCache)
    diskCache.set = async (k, body, ct) => {
      diskSetCalls += 1
      return origSet(k, body, ct)
    }
    setRuntimeAdapters({ imageCache: diskCache })

    let upstreamCalls = 0
    const fakeJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 11, 22, 33, 44, 55, 66])
    globalThis.fetch = (async () => {
      upstreamCalls += 1
      await new Promise((r) => setTimeout(r, 25))
      return new Response(fakeJpeg, { status: 200, headers: { "Content-Type": "image/jpeg" } })
    }) as typeof fetch

    try {
      const responses = await Promise.all(
        Array.from({ length: 15 }, () =>
          app.fetch(new Request("http://test/api/v1/images/tmdb/w500/concurrent_single_write.jpg"))
        )
      )
      await new Promise((r) => setTimeout(r, 40))

      assert.equal(upstreamCalls, 1)
      assert.equal(diskSetCalls, 1)
      const stats = await diskCache.stats()
      assert.equal(stats.files, 1)
      assert.equal(stats.bytes, fakeJpeg.byteLength)

      for (const res of responses) {
        assert.equal(res.status, 200)
        assert.equal(res.headers.get("Cache-Control"), "public, max-age=31536000, immutable")
        assert.equal(res.headers.get("Vary"), null)
        const bytes = new Uint8Array(await res.arrayBuffer())
        assert.deepEqual(Array.from(bytes), Array.from(fakeJpeg))
      }
    } finally {
      await diskCache.close()
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it("validates :size on mutable image proxies, uses mutable Cache-Control, never poisons 404 on 503, and enforces movie/tv isolation", async () => {
    const fakePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])

    // Seed typed tv_550 with a logo, movie_550 WITHOUT a logo -> movie_550 MUST NOT get tv_550's logo!
    detailsCache.set("tv:v6:550", {
      id: "550",
      title: "Some TV Show",
      type: "tv",
      logo: "https://image.tmdb.org/t/p/original/tv_only_logo.png",
      backdrop: "https://image.tmdb.org/t/p/original/tv_backdrop.jpg",
    })
    detailsCache.set("movie:v6:550", {
      id: "550",
      title: "Fight Club",
      type: "movie",
      logo: null,
      textlessPoster: "https://image.tmdb.org/t/p/w500/fight_club_clean.jpg",
    })

    const requestedUrls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      requestedUrls.push(url)
      if (url.includes("firebaseio.com") || url.includes("github")) {
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } })
      }
      if (url.includes("/movie/999001")) {
        return new Response("TMDB down", { status: 503 })
      }
      if (url.includes("image.tmdb.org")) {
        return new Response(fakePng, { status: 200, headers: { "Content-Type": "image/png" } })
      }
      return new Response("Not Found", { status: 404 })
    }) as typeof fetch

    // 1. Bogus :size on textless poster -> 400 and does NOT poison imageNotFoundCache
    const badSize = await app.fetch(new Request("http://test/api/v1/images/posters/movie_550/bogus_size/textless"))
    assert.equal(badSize.status, 400)
    assert.equal(imageNotFoundCache.has("poster:movie_550"), false)

    // 2. Valid :size succeeds with mutable Cache-Control (NOT 1-year immutable!)
    const validPoster = await app.fetch(new Request("http://test/api/v1/images/posters/movie_550/w500/textless"))
    assert.equal(validPoster.status, 200)
    assert.equal(validPoster.headers.get("Cache-Control"), "public, max-age=300, stale-while-revalidate=86400")

    // 3. movie_550 has no logo -> MUST return 404, NEVER tv_550's logo
    const movieLogo = await app.fetch(new Request("http://test/api/v1/images/logos/movie_550/w300"))
    assert.equal(movieLogo.status, 404)
    assert.equal(requestedUrls.some((u) => u.includes("tv_only_logo.png")), false)

    // 4. Backdrop route supports tv_ prefix, reads tv:v6:550, and honors :size (w780)
    const tvBackdrop = await app.fetch(new Request("http://test/api/v1/images/backdrops/tv_550/w780"))
    assert.equal(tvBackdrop.status, 200)
    assert.equal(tvBackdrop.headers.get("Cache-Control"), "public, max-age=300, stale-while-revalidate=86400")
    assert.equal(requestedUrls.some((u) => u.includes("/t/p/w780/tv_backdrop.jpg")), true)

    // 5. Transient TMDB 503 on logo lookup -> returns 502 no-store and NEVER poisons imageNotFoundCache
    const logo503 = await app.fetch(new Request("http://test/api/v1/images/logos/movie_999001/w300"))
    assert.equal(logo503.status, 502)
    assert.equal(logo503.headers.get("Cache-Control"), "no-store")
    assert.equal(imageNotFoundCache.has("logo:movie_999001"), false)
  })

  it("sweeps stale orphaned .tmp files during ImageDiskCache.pruneIfNeeded and handles overwrites without inflating file count", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "sloosh-img-prune-"))
    const diskCache = new ImageDiskCache({ dir: tempDir, maxBytes: 10 * 1024 * 1024, pruneIntervalMs: 0 })
    try {
      const url = "https://image.tmdb.org/t/p/w500/overwrite_me.jpg"
      await diskCache.set(url, new Uint8Array([1, 2, 3, 4]), "image/jpeg")
      await diskCache.set(url, new Uint8Array([1, 2, 3, 4, 5, 6]), "image/jpeg")
      const stats = await diskCache.stats()
      assert.equal(stats.files, 1)
      assert.equal(stats.bytes, 6)

      // Create an orphaned .tmp file aged 10 minutes in shard "aa"
      const shardDir = join(tempDir, "aa")
      const orphan = join(shardDir, "deadbeef.bin.123.tmp")
      await writeFile(join(tempDir, "placeholder"), "")
      const { mkdir } = await import("node:fs/promises")
      await mkdir(shardDir, { recursive: true })
      await writeFile(orphan, "stale")
      const oldDate = new Date(Date.now() - 10 * 60 * 1000)
      await utimes(orphan, oldDate, oldDate)

      await diskCache.pruneIfNeeded()
      await assert.rejects(() => stat(orphan))
    } finally {
      await diskCache.close()
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it("streams YouTube trailer thumbnails with zero disk writes, validates videoId/quality, and falls back maxresdefault -> hqdefault", async () => {
    const fakeJpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
    let diskSetCalls = 0
    let diskGetCalls = 0
    setRuntimeAdapters({
      imageCache: {
        async get() {
          diskGetCalls += 1
          return null
        },
        async set() {
          diskSetCalls += 1
        },
        async stats() {
          return { enabled: true, files: 0, bytes: 0 }
        },
        async close() {},
      },
    })

    const upstreamUrls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      upstreamUrls.push(url)
      if (url === "https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg") {
        return new Response("Not Found", { status: 404 })
      }
      if (url === "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg") {
        return new Response(fakeJpg, {
          status: 200,
          headers: { "Content-Type": "image/jpeg", "Content-Length": String(fakeJpg.byteLength) },
        })
      }
      return new Response("Not Found", { status: 404 })
    }) as typeof fetch

    // 1. Invalid video ID & invalid quality rejected with 400 before touching upstream
    const badId = await app.fetch(new Request("http://test/api/v1/images/yt/short/hqdefault.jpg"))
    assert.equal(badId.status, 400)
    const badQuality = await app.fetch(new Request("http://test/api/v1/images/yt/dQw4w9WgXcQ/evil.jpg"))
    assert.equal(badQuality.status, 400)
    assert.equal(upstreamUrls.length, 0)

    // 2. maxresdefault 404 transparently falls back to hqdefault with zero disk cache writes
    const fallbackRes = await app.fetch(new Request("http://test/api/v1/images/yt/dQw4w9WgXcQ/maxresdefault.jpg"))
    assert.equal(fallbackRes.status, 200)
    assert.equal(fallbackRes.headers.get("X-Image-Cache"), "PASS")
    assert.equal(fallbackRes.headers.get("Cache-Control"), "public, max-age=604800, s-maxage=604800, stale-while-revalidate=2592000")
    assert.equal((await fallbackRes.arrayBuffer()).byteLength, fakeJpg.byteLength)
    assert.deepEqual(upstreamUrls, [
      "https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg",
      "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
    ])

    // 3. Default route without quality segment works & never touches NVMe disk cache
    const defaultRes = await app.fetch(new Request("http://test/api/v1/images/yt/dQw4w9WgXcQ"))
    assert.equal(defaultRes.status, 200)
    assert.equal(defaultRes.headers.get("X-Image-Cache"), "PASS")
    assert.equal(diskGetCalls, 0)
    assert.equal(diskSetCalls, 0)
  })
})

describe("mediaRouter & overrides: non-404 no cross-media poisoning, typed isolation, durable writes, non-mutating listCache", () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    detailsCache.clear()
    listCache.clear()
    clearTmdbSubrequestCache()
    resetOverridesStateForTesting()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    detailsCache.clear()
    listCache.clear()
    clearTmdbSubrequestCache()
    resetOverridesStateForTesting()
    setOverridesInvalidator(null)
  })

  it("never falls back to TV or poisons detailsCache when TMDB returns 503 on /movie/:id, and sanitizes error text", async () => {
    const calledEndpoints: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      calledEndpoints.push(url)
      if (url.includes("firebaseio.com") || url.includes("github")) {
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } })
      }
      if (url.includes("/movie/77777")) {
        return new Response("Service Unavailable", { status: 503 })
      }
      if (url.includes("/tv/77777")) {
        return new Response(JSON.stringify({ id: 77777, name: "Wrong TV Show" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      return new Response("Not Found", { status: 404 })
    }) as typeof fetch

    const testApp = new Hono()
    testApp.route("/api/v1", mediaRouter)

    const res = await testApp.fetch(new Request("http://test/api/v1/movie/77777"))
    assert.equal(res.status, 502)
    const body = (await res.json()) as any
    assert.equal(body.status, "error")
    assert.equal(String(body.message).toLowerCase().includes("tmdb"), false)
    assert.equal(calledEndpoints.some((u) => u.includes("/tv/77777")), false)
    assert.equal(detailsCache.get("movie:v6:77777"), undefined)
  })

  it("isolates typed tv_550 overrides from movie 550, never mutates listCache in place, and propagates RTDB write failures", async () => {
    let invalidations = 0
    setOverridesInvalidator(() => {
      invalidations += 1
    })

    let rtdbSnapshot = JSON.stringify({
      tv_550: {
        mediaId: "tv_550",
        tmdbId: 550,
        posterUrl: "https://cdn.example.com/tv550_override.jpg",
      },
    })
    let putStatus = 500
    let delStatus = 403

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (init?.method === "PUT") {
        return new Response("Write error", { status: putStatus })
      }
      if (init?.method === "DELETE") {
        return new Response("Denied", { status: delStatus })
      }
      if (url.includes("firebaseio.com")) {
        return new Response(rtdbSnapshot, { status: 200, headers: { "Content-Type": "application/json" } })
      }
      return new Response("Not Found", { status: 404 })
    }) as typeof fetch

    await fetchRemoteOverridesIfNeeded(true)

    // Typed isolation: tv_550 override applies to TV 550, NEVER to Movie 550
    assert.ok(getOverride("550", 550, undefined, "tv"))
    assert.equal(getOverride("550", 550, undefined, "movie"), undefined)

    const movieDetails: any = { id: "550", type: "movie", poster: "https://orig/movie550.jpg", externalIds: { tmdb: 550 } }
    applyOverridesToDetails(movieDetails)
    assert.equal(movieDetails.poster, "https://orig/movie550.jpg")

    // Non-mutating list copy: cached object retains original poster while returned copy gets override
    const cachedList = {
      results: [{ id: "550", title: "TV 550", type: "tv" as const, poster: "https://orig/tv550.jpg", externalIds: { tmdb: 550 } }],
      items: [{ id: "550", title: "TV 550", type: "tv" as const, poster: "https://orig/tv550.jpg", externalIds: { tmdb: 550 } }],
      page: 1,
      total_pages: 1,
      total_results: 1,
    }
    const overriddenView = applyOverridesToMediaResponseCopy(cachedList)
    assert.equal(overriddenView.results[0].poster, "https://cdn.example.com/tv550_override.jpg")
    assert.equal(cachedList.results[0].poster, "https://orig/tv550.jpg")

    // Durable write errors MUST throw instead of silently mutating memory
    await assert.rejects(() =>
      saveOverride({ mediaId: "movie_550", tmdbId: 550, posterUrl: "https://cdn.example.com/bad.jpg" })
    )
    assert.equal(getOverride("movie_550", 550, undefined, "movie"), undefined)
    await assert.rejects(() => deleteOverride("tv_550"))
    assert.ok(getOverride("tv_550", 550, undefined, "tv"))

    // RTDB snapshot change during background sync triggers invalidation callback
    rtdbSnapshot = JSON.stringify({})
    await fetchRemoteOverridesIfNeeded(true)
    assert.equal(invalidations, 1)
    assert.equal(getOverride("tv_550", 550, undefined, "tv"), undefined)
  })

  it("enriches image-warmed detailsCache entries with Alloha/ids and applies short 60s Redis TTL without leaking internal headers when Alloha fails", async () => {
    const { adapter, store } = createMemoryResponseCache()
    setRuntimeAdapters({ responseCache: adapter })
    const origAllohaToken = process.env.ALLOHA_TOKEN
    process.env.ALLOHA_TOKEN = "test-alloha-token-123"

    let tmdbMovieCalls = 0
    let allohaMode: "ok" | "fail" | "not-found" = "ok"

    // Pre-seed detailsCache with raw TMDB details (no `ids`/`alloha`) as image proxies do
    detailsCache.set("movie:v6:88801", {
      id: "88801",
      title: "Warm Movie",
      type: "movie",
      externalIds: { tmdb: 88801 },
    })

    detailsCache.set("tv:v6:88803", {
      id: "88803",
      title: "Warm Series",
      type: "tv",
      externalIds: { tmdb: 88803 },
    })
    detailsCache.set("movie:v6:88804", {
      id: "88804",
      title: "Film without a matching source",
      type: "movie",
      externalIds: { tmdb: 88804 },
    })

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes("firebaseio.com") || url.includes("github")) {
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } })
      }
      if (url.includes("api.alloha.tv")) {
        if (allohaMode === "fail") {
          return new Response("Service Unavailable", { status: 503 })
        }
        if (allohaMode === "not-found") {
          return new Response(JSON.stringify({status: "error", error_info: "not movie"}), {
            status: 200, headers: { "Content-Type": "application/json" },
          })
        }
        return new Response(
          JSON.stringify({
            status: "success",
            data: { id_kp: 444555, id_imdb: "tt1234567", iframe: "https://player.example/embed/1", category: 1 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      }
      if (url.includes("/movie/88802")) {
        tmdbMovieCalls += 1
        return new Response(
          JSON.stringify({
            id: 88802,
            title: "Degraded Alloha Movie",
            release_date: "2024-01-01",
            genres: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      }
      return new Response("Not Found", { status: 404 })
    }) as typeof fetch

    const testApp = new Hono()
    testApp.use("/api/*", createResponseCacheMiddleware((req) => Promise.resolve(testApp.fetch(req))))
    testApp.route("/api/v1", mediaRouter)
    testApp.route("/api/v2", mediaRouter)

    try {
      // 1. Warmed detailsCache entry without `ids` MUST still attach Alloha/ids/externalIds.kp without extra TMDB call
      const resOk = await testApp.fetch(new Request("http://test/api/v1/movie/88801"))
      assert.equal(resOk.status, 200)
      const bodyOk = (await resOk.json()) as any
      assert.equal(bodyOk.data.ids?.kp, 444555)
      assert.equal(bodyOk.data.externalIds?.kp, 444555)
      assert.equal(bodyOk.data.alloha?.kpId, 444555)
      assert.equal("degraded" in (bodyOk.data.alloha || {}), false)
      assert.equal(resOk.headers.get("x-sloosh-short-ttl"), null)
      assert.equal(tmdbMovieCalls, 0)
      const healthyAlias = await testApp.request("/api/v2/movie/88801")
      assert.equal(healthyAlias.status, 200)
      assert.deepEqual(await healthyAlias.json(), bodyOk)
      const healthyAliasEntry = store.get("e0:/api/v2/movie/88801")!
      assert.equal((healthyAliasEntry.freshUntil - healthyAliasEntry.storedAt) / 1000, 7200)

      // 2. When Alloha fails with 503, response is cached in Redis with short 60s TTL (not 7200s!) and leaks no internal header
      allohaMode = "fail"
      const resDegraded = await testApp.fetch(new Request("http://test/api/v1/movie/88802"))
      assert.equal(resDegraded.status, 200)
      assert.equal(resDegraded.headers.get("x-sloosh-short-ttl"), null)
      const originalDegraded = await resDegraded.json()
      const entry = store.get("e0:/api/v1/movie/88802")
      assert.ok(entry)
      const freshDurationSec = Math.round((entry.freshUntil - entry.storedAt) / 1000)
      assert.equal(freshDurationSec, 60)
      for (const path of ["/api/v2/movie/88802", "/api/v1/media/88802"]) {
        const alias = await testApp.request(path)
        assert.equal(alias.status, 200)
        assert.deepEqual(await alias.json(), originalDegraded)
        assert.equal(alias.headers.get("x-sloosh-short-ttl"), null)
        const entry = store.get("e0:" + path)!
        assert.equal((entry.freshUntil - entry.storedAt) / 1000, 60)
        assert.equal((entry.staleUntil - entry.storedAt) / 1000, 300)
        assert.equal("degraded" in JSON.parse(entry.body).data, false)
      }
      assert.equal(tmdbMovieCalls, 1)
      // TV/image-warmed entries take exactly the same policy across different API aliases.
      const warmTv = await testApp.request("/api/v1/tv/88803")
      assert.equal(warmTv.status, 200)
      const tvBody = await warmTv.json() as any
      assert.equal(tvBody.data.ids.tmdb, 88803)
      assert.equal(tvBody.data.alloha, undefined)
      for (const path of ["/api/v2/tv/88803", "/api/v1/media/88803?type=tv"]) {
        const alias = await testApp.request(path)
        assert.equal(alias.status, 200)
        assert.deepEqual(await alias.json(), tvBody)
        const entry = store.get("e0:" + path)!
        assert.equal((entry.freshUntil - entry.storedAt) / 1000, 60)
        assert.equal((entry.staleUntil - entry.storedAt) / 1000, 300)
      }
      // A genuine absence of a matching source is not an upstream outage.
      allohaMode = "not-found"
      const missingSource = await testApp.request("/api/v1/movie/88804")
      assert.equal(missingSource.status, 200)
      const noSourceBody = await missingSource.json() as any
      assert.equal(noSourceBody.data.alloha, undefined)
      const missingAlias = await testApp.request("/api/v2/movie/88804")
      assert.equal(missingAlias.status, 200)
      assert.deepEqual(await missingAlias.json(), noSourceBody)
      for (const path of ["/api/v1/movie/88804", "/api/v2/movie/88804"]) {
        const entry = store.get("e0:" + path)!
        assert.equal((entry.freshUntil - entry.storedAt) / 1000, 7200)
      }
      // A recovered entry is not accidentally left on a short TTL.
      detailsCache.delete("movie:v6:88802")
      allohaMode = "ok"
      const recovered = await testApp.request("/api/v2/media/88802")
      assert.equal(recovered.status, 200)
      const normal = store.get("e0:/api/v2/media/88802")!
      assert.equal((normal.freshUntil - normal.storedAt) / 1000, 7200)
      assert.ok(JSON.parse(normal.body).data.alloha)

    } finally {
      if (origAllohaToken !== undefined) process.env.ALLOHA_TOKEN = origAllohaToken
      else delete process.env.ALLOHA_TOKEN
      resetRuntimeAdapters()
    }
  })

  it("evicts movie:v6:<tmdbId> from detailsCache when deleting a kp_* override", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (init?.method === "DELETE") {
        return new Response("null", { status: 200 })
      }
      if (url.includes("firebaseio.com")) {
        return new Response(
          JSON.stringify({
            kp_7001: { mediaId: "kp_7001", kpId: 7001, tmdbId: 9001, posterUrl: "https://cdn.example/p.jpg" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      }
      return new Response("Not Found", { status: 404 })
    }) as typeof fetch

    await fetchRemoteOverridesIfNeeded(true)
    detailsCache.set("movie:v6:9001", { id: "9001", title: "Linked Movie", type: "movie", ids: { tmdb: 9001, kp: 7001 } })

    const testApp = new Hono()
    testApp.route("/api/v1", mediaRouter)
    const delRes = await testApp.fetch(new Request("http://test/api/v1/overrides/kp_7001", { method: "DELETE" }))
    assert.equal(delRes.status, 200)
    assert.equal(detailsCache.get("movie:v6:9001"), undefined)
  })
})

describe("search performance & resilience: precomputed vocabulary keys, discover page caching, sanitized errors", () => {
  afterEach(() => {
    clearVocabulary()
    resetSearchState()
  })

  it("scans 5,000 vocabulary entries quickly via precomputed keys without blocking the event loop", () => {
    clearVocabulary()
    for (let i = 0; i < 5000; i++) {
      rememberTitle({
        id: String(i),
        type: i % 2 === 0 ? "movie" : "tv",
        title: i === 4242 ? "Матрица" : `Невероятное приключение номер ${i}`,
        originalTitle: i === 4242 ? "The Matrix" : `Incredible Adventure Number ${i}`,
        popularity: i,
      })
    }

    const t0 = performance.now()
    const sug = dictionarySuggestions("матр", 8)
    const fuzzy = fuzzyTitleCandidates("матрицаа", 3)
    const elapsedMs = performance.now() - t0

    assert.equal(sug[0]?.entry.id, "4242")
    assert.equal(fuzzy[0]?.entry.id, "4242")
    assert.ok(elapsedMs < 50, `Expected <50ms vocabulary scan, got ${elapsedMs.toFixed(1)}ms`)
  })

  it("reuses cached upstream discover pages across mixed-discover pagination and hides provider names on error", async () => {
    resetSearchState()
    const catalog = installMockCatalog(buildFixtures())
    try {
      const now = new Date("2026-11-16T00:00:00Z")
      const discoverCalls = () => catalog.calls.filter((c) => c.endpoint.startsWith("/discover/"))
      await executeSearch({ type: "ALL", order: "NUM_VOTE", page: "1" }, { now })
      assert.equal(discoverCalls().length, 2) // movie p1 + tv p1

      // Page 2 needs movie p1..2 + tv p1..2 -> p1 MUST be served from tmdbSubrequestCache (only +2 discover calls, not +4!)
      await executeSearch({ type: "ALL", order: "NUM_VOTE", page: "2" }, { now })
      assert.equal(discoverCalls().length, 4)

      // Page 3 needs movie p1..3 + tv p1..3 -> p1..2 MUST be cached (only +2 discover calls, total 6 instead of 12!)
      await executeSearch({ type: "ALL", order: "NUM_VOTE", page: "3" }, { now })
      assert.equal(discoverCalls().length, 6)

      // Upstream error message must never leak "TMDB"
      catalog.failOn = (ep) => ep.startsWith("/search/")
      const failed = await executeSearch({ query: "уникальный-запрос-ошибки" }, { now })
      assert.equal(failed.status, 502)
      assert.equal(String(failed.error?.message || "").toLowerCase().includes("tmdb"), false)
    } finally {
      catalog.restore()
    }
  })
})
