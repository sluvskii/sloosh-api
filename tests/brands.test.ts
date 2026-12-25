import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { categoriesRouter } from "../src/routes/categories"
import { resolveBrandScope, brandLogoUrl, decodeBrandLogoOverride } from "../src/services/brands"
import { parseSearchRequest } from "../src/search/contract"
import { isPathCacheable } from "../src/services/runtimeAdapters"
import app from "../src/index"
import { installMockCatalog, buildFixtures } from "./helpers/mock-catalog"

const paths = (kind: string, id: number) => `/api/v1/brand-logos/${kind}/${id}`
describe("brand catalog and TMDB logos", () => {
  it("publishes 31 categories with safe lazy image URLs and no TMDB requests", async () => {
    const original = globalThis.fetch
    let requests = 0
    globalThis.fetch = async () => { requests++; throw Error("unexpected upstream call") }
    try {
      const response = await categoriesRouter.request("/categories")
      assert.equal(response.status, 200)
      const sections = (await response.json() as any).data
      assert.equal(sections.length, 2)
      assert.equal(sections[0].items.length, 19)
      assert.equal(sections[1].items.length, 12)
      const items = sections.flatMap((s: any) => s.items)
      assert.equal(new Set(items.map((b: any) => b.id)).size, 31)
      for (const b of items) {
        const scope = resolveBrandScope(b.slug)!
        assert.equal(b.tmdbId, scope.id)
        assert.equal(b.logo, brandLogoUrl(scope.kind, scope.id))
        assert.equal(new URL(b.logo).protocol, "https:")
        assert.equal(new URL(b.logo).pathname, paths(scope.kind, scope.id))
        assert.equal(b.type, scope.kind === "network" ? "tv" : "movie")
      }
      assert.equal(requests, 0)
    } finally { globalThis.fetch = original }
  })

  it("resolves legacy slugs, canonical slugs, typed scopes, and plus brands", () => {
    const pairs = [["sony","sony-pictures",34],["apple-tv","apple-tv-plus",2552],["amazon","prime-video",1024]] as const
    for (const [legacy, canonical, id] of pairs) {
      assert.equal(resolveBrandScope(legacy)?.brand?.id, canonical)
      assert.equal(resolveBrandScope(canonical)?.id, id)
      assert.equal(parseSearchRequest({studio: legacy}).studio?.id, canonical)
    }
    assert.equal(parseSearchRequest({studio: "Disney+"}).studio?.networkId, 2739)
    assert.equal(parseSearchRequest({studio: "Disney"}).studio?.companyId, 2)
    assert.equal(parseSearchRequest({studio: "Paramount+"}).studio?.networkId, 4330)
    assert.equal(parseSearchRequest({studio: "Paramount"}).studio?.companyId, 4)
    assert.equal(parseSearchRequest({studio: "HBO"}).studio?.networkId, 49)
    assert.equal(parseSearchRequest({studio: "HBO Max"}).studio?.networkId, 3186)
    assert.equal(resolveBrandScope("company:213")?.kind, "company")
    assert.equal(resolveBrandScope("network:213")?.kind, "network")
    assert.equal(resolveBrandScope("213")?.kind, "network")
    assert.equal(resolveBrandScope("56")?.kind, "company")
    assert.equal(resolveBrandScope("network:56")?.brand?.id, "cartoon-network")
    for (const invalid of ["company:0","network:99999999999999","123oops","network:-1","1/2"]) {
      assert.equal(resolveBrandScope(invalid), undefined, invalid)
    }
  })

  it("collection accepts typed unknown IDs, uses correct branch, and keeps aliases", async () => {
    const mock = installMockCatalog(buildFixtures())
    try {
      for (const [scope, path, filter, id] of [
        ["company:987654", "/discover/movie", "with_companies", "987654"],
        ["network:987654", "/discover/tv", "with_networks", "987654"],
        ["sony", "/discover/movie", "with_companies", "34"],
        ["prime-video", "/discover/tv", "with_networks", "1024"]
      ]) {
        const response = await categoriesRouter.request(`/collection/${scope}`)
        assert.equal(response.status, 200, scope)
        assert.ok(mock.callsFor(path).some((call) => call.params[filter] === id), scope)
      }
      assert.equal((await categoriesRouter.request("/collection/123oops")).status, 404)
    } finally { mock.restore() }
  })

  it("accepts only bounded PNG bytes for individually reviewed overrides", () => {
    const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jV1cAAAAASUVORK5CYII="
    assert.ok(decodeBrandLogoOverride(pixel))
    assert.equal(decodeBrandLogoOverride("PHN2Zz48L3N2Zz4="), undefined)
    assert.equal(decodeBrandLogoOverride("A".repeat(800000)), undefined)
  })

  it("public resolver coalesces upstream reads, caches negatives, and rejects arbitrary URLs", async () => {
    const original = globalThis.fetch
    const calls: string[] = []
    globalThis.fetch = async (input) => {
      const url = new URL(String(input))
      assert.equal(url.hostname, "api.themoviedb.org")
      calls.push(url.pathname)
      if (url.pathname.endsWith("/182001")) return Response.json({logo_path:"/same.png"})
      if (url.pathname.endsWith("/182002")) return Response.json({logo_path:null})
      if (url.pathname.endsWith("/182003")) return Response.json({logo_path:"https://bad.example/x.png"})
      if (url.pathname.endsWith("/182004")) return new Response("", {status:404})
      throw Error("unexpected upstream request")
    }
    try {
      assert.equal(isPathCacheable(paths("company", 182001)), false)
      const p = paths("company", 182001)
      const result = await Promise.all([app.request(p), app.request(p)])
      for (const res of result) {
        assert.equal(res.status, 302)
        assert.equal(res.headers.get("location"), "/api/v1/images/tmdb/w500/same.png")
      }
      assert.equal((await app.request(p)).status,302)
      assert.equal(calls.filter(s=>s==="/3/company/182001").length,1)
      for (const id of [182002,182003,182004]) {
        assert.equal((await app.request(paths("network", id))).status,404)
        assert.equal((await app.request(paths("network", id))).status,404)
        assert.equal(calls.filter(s=>s===`/3/network/${id}`).length,1)
      }
      assert.equal((await categoriesRouter.request("/brand-logos/company/0")).status,400)
      assert.equal((await categoriesRouter.request("/brand-logos/evil/182001")).status,400)
    } finally { globalThis.fetch = original }
  })
})
