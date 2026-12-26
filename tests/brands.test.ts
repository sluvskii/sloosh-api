import assert from "node:assert/strict"
import { createHash } from "node:crypto"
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

  it("serves only Marvel company 420 in the dark appearance without mixing the TMDB cache", async () => {
    const original = globalThis.fetch
    const calls: string[] = []
    globalThis.fetch = async (input) => {
      const url = new URL(String(input))
      assert.equal(url.hostname, "api.themoviedb.org")
      calls.push(url.pathname)
      return Response.json({logo_path:"/original.png"})
    }
    try {
      const p = paths("company", 420)
      // Warm the default metadata cache first. Dark bytes must bypass it.
      for (const suffix of ["", "?appearance=light&v=2"]) {
        const original = await app.request(p + suffix)
        assert.equal(original.status, 302)
        assert.equal(original.headers.get("location"), "/api/v1/images/tmdb/w500/original.png")
      }
      const dark = await app.request(p + "?appearance=dark&v=2")
      assert.equal(dark.status, 200)
      assert.equal(dark.headers.get("content-type"), "image/png")
      const png = Buffer.from(await dark.arrayBuffer())
      assert.equal(createHash("sha256").update(png).digest("hex"), "349ea7caf377cde9932ab475240e0e60614b671d629f461723aa70062a72a22f")
      assert.equal(png.readUInt32BE(16), 900)
      assert.equal(png.readUInt32BE(20), 202)
      assert.equal(png[25], 6) // RGBA, including transparent background
      assert.equal((await app.request(p + "?appearance=light&v=2")).status, 302)
      assert.equal(calls.filter(s => s === "/3/company/420").length, 1)
      for (const path of [paths("network", 420), paths("company", 128064)]) {
        const unchanged = await app.request(path + "?appearance=dark&v=2")
        assert.equal(unchanged.status, 302)
        assert.equal(unchanged.headers.get("location"), "/api/v1/images/tmdb/w500/original.png")
      }
      assert.equal(isPathCacheable(p), false)
    } finally { globalThis.fetch = original }
  })

  it("serves six exact approved appearance PNGs without altering default logos or other brands", async () => {
    const original = globalThis.fetch
    const calls: string[] = []
    globalThis.fetch = async (input) => {
      const url = new URL(String(input))
      assert.equal(url.hostname, "api.themoviedb.org")
      calls.push(url.pathname)
      return Response.json({logo_path:"/original.png"})
    }
    const variants = [
      { id: 4, appearance: "dark", width: 1400, height: 201, sha: "1dc98cd0328e355a5836c694ee4d1c883fcd6bac9b630af2cd0d9334201f3289" },
      { id: 4, appearance: "light", width: 1400, height: 201, sha: "e250c4a706288acb656eabc8afd6f92660df3c112ce3bca7f32cd301c8c46632" },
      { id: 127928, appearance: "dark", width: 1400, height: 453, sha: "38e455d7d287637e5be18cde52f6cd31ae066d38c4346f025befac5bb9a4f0dd" },
      { id: 127928, appearance: "light", width: 1400, height: 453, sha: "4276f0542cda6250f4422ee6871b6e387db00ae10089255a2cc2ea287a5cb2f5" },
      { id: 521, appearance: "dark", width: 1000, height: 90, sha: "f3425a9ce141522c12dfcbeb6b97244905f966813b9c3ba1ece1663d83276750" },
      { id: 521, appearance: "light", width: 1000, height: 90, sha: "d9e691aa80566774f5bac18d26b3790cfca1d40528aa32d758036eb62f416c08" },
    ]
    try {
      // Populate the unqualified TMDB cache before asking for the same brand in both themes.
      for (const id of [4, 127928, 521]) {
        const response = await app.request(paths("company", id))
        assert.equal(response.status, 302)
        assert.equal(response.headers.get("location"), "/api/v1/images/tmdb/w500/original.png")
      }
      for (const variant of variants) {
        const path = paths("company", variant.id)
        // v is a client cache buster, not a feature flag; older callers remain supported.
        for (const suffix of ["&v=3", "&v=2", ""]) {
          const response = await app.request(path + "?appearance=" + variant.appearance + suffix)
          assert.equal(response.status, 200)
          assert.equal(response.headers.get("content-type"), "image/png")
          assert.match(response.headers.get("cache-control") || "", /public/)
          const png = Buffer.from(await response.arrayBuffer())
          assert.equal(createHash("sha256").update(png).digest("hex"), variant.sha)
          assert.equal(png.readUInt32BE(16), variant.width)
          assert.equal(png.readUInt32BE(20), variant.height)
          assert.equal(png[25], 6)
        }
        assert.equal((await app.request(path)).status, 302)
        assert.equal((await app.request(path + "?appearance=default&v=3")).status, 302)
        assert.equal(calls.filter(s => s === "/3/company/" + variant.id).length, 1)
      }
      for (const id of [4, 127928, 521]) {
        for (const appearance of ["dark", "light"]) {
          // Numeric collisions are separate typed identities.
          const response = await app.request(paths("network", id) + "?appearance=" + appearance + "&v=3")
          assert.equal(response.status, 302)
          assert.equal(response.headers.get("location"), "/api/v1/images/tmdb/w500/original.png")
        }
      }
      for (const appearance of ["dark", "light"]) {
        const response = await app.request(paths("company", 128064) + "?appearance=" + appearance + "&v=3")
        assert.equal(response.status, 302)
      }
      // The former dark-only Marvel override keeps its exact content and semantics.
      const marvel = await app.request(paths("company", 420) + "?appearance=dark&v=3")
      assert.equal(marvel.status, 200)
      assert.equal(createHash("sha256").update(Buffer.from(await marvel.arrayBuffer())).digest("hex"),
        "349ea7caf377cde9932ab475240e0e60614b671d629f461723aa70062a72a22f")
      assert.equal((await app.request(paths("company", 420) + "?appearance=light&v=3")).status, 302)
    } finally { globalThis.fetch = original }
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
