import assert from "node:assert/strict"
import { after, afterEach, beforeEach, describe, it } from "node:test"
import { buildFixtures, installMockCatalog, type MockCatalogController } from "./helpers/mock-catalog"
import { closeIdentityProvider, startIdentityProvider, tokenFor } from "./helpers/identity"

/**
 * End-to-end HTTP checks with a *real* JWT verification path.
 *
 * The preview/test environment points FIREBASE_JWKS_URL at a locally generated
 * identity provider. Verification still checks the RS256 signature, issuer and
 * audience — no bypass flag, no mock of the middleware. Production keeps the
 * Google JWKS default.
 */

await startIdentityProvider()
const { default: app } = await import("../src/index")
const { resetSearchState } = await import("./helpers/reset")

let catalog: MockCatalogController

beforeEach(() => {
  resetSearchState()
  catalog = installMockCatalog(buildFixtures())
  // Keep the loopback identity provider reachable through the catalog mock; every
  // catalog call still goes to the mock.
  const mockFetch = globalThis.fetch
  const realFetch = catalog.originalFetch
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    if (url.includes("127.0.0.1")) return realFetch(input, init)
    return mockFetch(input, init)
  }) as typeof fetch
})

afterEach(() => {
  catalog.restore()
})

after(async () => {
  await closeIdentityProvider()
})

async function get(path: string, token?: string): Promise<Response> {
  const headers: Record<string, string> = {}
  if (token) headers.Authorization = `Bearer ${token}`
  return app.request(path, { headers })
}

describe("http: authentication is unchanged", () => {
  it("rejects unauthenticated catalog requests", async () => {
    for (const path of ["/api/v1/search?query=матрица", "/api/v1/search/suggestions?query=мат", "/api/v2/search?type=FILM"]) {
      const response = await get(path)
      assert.equal(response.status, 401, path)
      const body = (await response.json()) as any
      assert.equal(body.status, "error")
    }
  })

  it("rejects a token with the wrong audience or issuer", async () => {
    const wrongAudience = await tokenFor("user-1", { audience: "another-project" })
    assert.equal((await get("/api/v1/search?query=матрица", wrongAudience)).status, 401)
    const wrongIssuer = await tokenFor("user-1", { issuer: "https://securetoken.google.com/other" })
    assert.equal((await get("/api/v1/search?query=матрица", wrongIssuer)).status, 401)
    assert.equal((await get("/api/v1/search?query=матрица", "not-a-jwt")).status, 401)
  })

  it("keeps admin mutations restricted to whitelisted UIDs", async () => {
    const userToken = await tokenFor("user-1")
    const userAttempt = await app.request("/api/v1/admin/overrides", {
      method: "POST",
      headers: { Authorization: `Bearer ${userToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ mediaId: "movie_12", posterUrl: "https://example.com/p.jpg" }),
    })
    assert.equal(userAttempt.status, 403)

    const anonymous = await app.request("/api/v1/admin/overrides", { method: "POST" })
    assert.equal(anonymous.status, 401)
  })

  it("keeps public endpoints public", async () => {
    assert.equal((await app.request("/health")).status, 200)
    assert.equal((await app.request("/")).status, 200)
  })
})

describe("http: search contract over the wire", () => {
  it("serves an authenticated title search with the legacy-compatible envelope", async () => {
    const token = await tokenFor("user-1")
    const response = await get("/api/v1/search?query=матрица", token)
    assert.equal(response.status, 200)
    const body = (await response.json()) as any
    assert.equal(body.status, "success")
    assert.ok(Array.isArray(body.data.results))
    assert.ok(Array.isArray(body.data.items))
    assert.equal(typeof body.data.page, "number")
    assert.equal(typeof body.data.total_pages, "number")
    assert.equal(typeof body.data.total_results, "number")
    assert.ok(body.data.results.length > 0)
    assert.equal(response.headers.get("X-Search-Contract"), body.data.meta.contractVersion)
    assert.match(response.headers.get("Cache-Control") || "", /s-maxage=120/)
  })

  it("returns the same contract on v2", async () => {
    const token = await tokenFor("user-1")
    const v1 = (await (await get("/api/v1/search?query=матрица&type=FILM", token)).json()) as any
    const v2 = (await (await get("/api/v2/search?query=матрица&type=FILM", token)).json()) as any
    assert.deepEqual(
      v2.data.results.map((item: any) => item.id),
      v1.data.results.map((item: any) => item.id),
    )
  })

  it("applies filters on a title query through HTTP", async () => {
    const token = await tokenFor("user-1")
    const body = (await (await get("/api/v1/search?query=матрица&type=TV_SERIES", token)).json()) as any
    assert.ok(body.data.results.length > 0)
    assert.ok(body.data.results.every((item: any) => item.type === "tv"))
  })

  it("returns machine-readable 400s for invalid filters", async () => {
    const token = await tokenFor("user-1")
    const unknownType = await get("/api/v1/search?type=PODCAST", token)
    assert.equal(unknownType.status, 400)
    const body = (await unknownType.json()) as any
    assert.equal(body.code, "unknown_type")
    assert.equal(unknownType.headers.get("Cache-Control"), "no-store")

    const badRange = await get("/api/v1/search?ratingFrom=abc", token)
    assert.equal(badRange.status, 400)
    assert.equal(((await badRange.json()) as any).code, "invalid_parameter")
  })

  it("distinguishes an upstream failure from an empty catalog", async () => {
    const token = await tokenFor("user-1")
    catalog.failOn = (endpoint) => endpoint.startsWith("/search/")
    const response = await get("/api/v1/search?query=матрица", token)
    assert.equal(response.status, 502)
    const body = (await response.json()) as any
    assert.equal(body.code, "upstream_error")
    assert.equal(response.headers.get("Cache-Control"), "no-store")
    assert.equal(response.headers.get("X-Search-Cache"), "bypass")
  })

  it("serves suggestions behind the same authentication", async () => {
    const token = await tokenFor("user-1")
    const search = await get("/api/v1/search?query=матрица", token)
    assert.equal(search.status, 200)
    const suggestions = await get("/api/v1/search/suggestions?query=мат&limit=5", token)
    assert.equal(suggestions.status, 200)
    const body = (await suggestions.json()) as any
    assert.ok(Array.isArray(body.data.suggestions))
    assert.ok(body.data.suggestions.length > 0)
  })

  it("shortens CDN caching for empty answers", async () => {
    const token = await tokenFor("user-1")
    const response = await get("/api/v1/search?query=совершенно-несуществующее-название-xyz", token)
    assert.equal(response.status, 200)
    assert.match(response.headers.get("Cache-Control") || "", /s-maxage=30/)
  })
})
