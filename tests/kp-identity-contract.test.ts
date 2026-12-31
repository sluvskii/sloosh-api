import assert from "node:assert/strict"
import { it } from "node:test"
import { closeIdentityProvider, startIdentityProvider, tokenFor } from "./helpers/identity"
import type { CachedHttpEntry, ResponseCacheAdapter } from "../src/services/runtimeAdapters"

it("keeps all explicit KP routes on the mapped title and leaves old numeric clients unchanged", async () => {
  const previous = globalThis.fetch
  const oldToken = process.env.ALLOHA_TOKEN
  await startIdentityProvider()
  process.env.ALLOHA_TOKEN = "release-qa-fixture"
  const visited: string[] = []
  const json = (body: any, status = 200) => Response.json(body, { status })
  let transientArtworkFails = true
  let invalidMappingFails = true
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.hostname === "127.0.0.1") return previous(input, init)
    if (url.hostname.includes("firebase") || url.hostname.includes("github")) return json(null)
    if (url.hostname.includes("alloha")) {
      const kp = url.searchParams.get("kp")
      const tmdb = Number(url.searchParams.get("tmdb"))
      if (kp === "70057" || (kp === "70064" && transientArtworkFails)) return json({}, 503)
      if (kp === "70058") return json({ status: "error", error_info: "not movie" })
      if (kp === "70060" && invalidMappingFails) return json({ status: "success", data: { id_tmdb: -1, id_kp: 70060, category: 1 } })
      if (kp === "70063") return json({ status: "success", data: { id_tmdb: 70052, id_kp: 70041, category: 1 } })
      const tv = kp === "70042" || tmdb === 70062
      const mappedId = kp === "70059" ? 70061 : tv ? 70062 : 70052
      return json({ status: "success", data: { id_tmdb: mappedId, id_kp: kp ? Number(kp) : tv ? 70042 : 70041, category: tv ? 2 : 1 } })
    }
    if (url.hostname.includes("image.tmdb.org")) {
      return new Response(new Uint8Array([137,80,78,71,13,10,26,10]), { headers: { "content-type": "image/png" } })
    }
    const p = url.pathname.replace(/^\/3/, "")
    visited.push(p)
    const m = p.match(/^\/movie\/(\d+)$/)
    if (m) {
      const id = Number(m[1])
      if (id === 70061) return json({}, 404)
      const companyId = id === 70052 ? 70 : 60
      return json({ id, title: "Movie "+id, release_date: "2020-01-01", genres: [], production_companies: [{id:companyId,name:"Studio "+companyId}], belongs_to_collection:{id:companyId*10}, backdrop_path: "/correct"+id+".jpg" })
    }
    if (p === "/tv/70061") return json({id:70061,name:"Different TV show", genres:[]})
    if (p === "/tv/70062") return json({id:70062,name:"Correct TV", genres:[], networks:[{id:80,name:"Network 80"}]})
    if (p === "/tv/70062/season/1") return json({id:100001,name:"Mapped season",season_number:1,episodes:[]})
    if (p === "/tv/70062/season/1/episode/1") return json({id:100002,name:"Mapped episode",season_number:1,episode_number:1})
    if (p === "/movie/70052/images" || p === "/tv/70062/images") return json({ id: 70052, posters:[], backdrops:[], logos:[] })
    if (p.startsWith("/collection/")) { const id=Number(p.split("/").at(-1)); return json({id,name:"Collection "+id,parts:[]}) }
    if (p === "/discover/movie" || p === "/discover/tv") return json({ results: [{id:70065,title:"Film",name:"Show",poster_path:"/p"}],page:1,total_results:1,total_pages:1 })
    return json({},404)
  }
  const store = new Map<string, CachedHttpEntry>()
  let bumps = 0
  const cache: ResponseCacheAdapter = {
    async get(key) { return store.get(key) ?? null },
    async set(key, entry) { store.set(key, entry) },
    async getEpoch() { return "0" },
    async bumpEpoch() { bumps += 1; return "1" },
    async ping() { return true },
    async close() {},
  }
  const staleWrong = { status:"success", data:{ ids:{tmdb:70041}, label:"Studio 60", name:"Wrong cached title" } }
  const seed = (path: string, value: any) => {
    const now = Date.now()
    const entry = {status:200, body:JSON.stringify(value), contentType:"application/json", storedAt:now, freshUntil:now+60_000, staleUntil:now+100_000}
    store.set("e0:"+path, entry)
    return entry
  }
  const kpPaths = [
    "/api/v1/movie/kp_70041",
    "/api/v2/tv/kp_70041",
    "/api/v1/media/kp_70041",
    "/api/v2/media/movie/kp_70041/related/studio",
    "/api/v1/media/movie/kp_70041/collection",
    "/api/v1/media/kp_70041/images",
    "/api/v2/tv/kp_70042/season/1",
    "/api/v1/tv/kp_70042/season/1/episode/1",
    "/api/v1/movie/kp_70057",
    "/api/v1/movie/k%70_70041",
  ]
  const oldEntries = kpPaths.map(path=>[path, seed(path,staleWrong)] as const)
  const unaffected = seed("/api/v1/popular?page=1", { status:"success",data:{items:[{id:"unaffected"}]} })
  try {
    const {default:app} = await import("../src/index")
    const {setRuntimeAdapters, resetRuntimeAdapters} = await import("../src/services/runtimeAdapters")
    setRuntimeAdapters({ responseCache:cache })
    const t = await tokenFor("fixture-catalog-user")
    const get = async (p:string) => {
      const res = await app.request(p,{headers:{Authorization:"Bearer "+t}})
      const data:any = await res.json()
      return {status:res.status,data:data.data,cache:res.headers.get("X-Cache"), marker:res.headers.get("X-Sloosh-KP-Identity"),etag:res.headers.get("ETag")}
    }
    try {
      const details = await get(kpPaths[0])
      assert.equal(details.data.ids.tmdb, 70052)
      assert.equal(details.data.ids.kp, 70041)
      assert.equal(details.data.externalIds.kp, 70041)
      assert.equal(details.data.productionCompanies[0].name,"Studio 70")
      assert.equal(details.cache,"MISS")
      assert.equal(details.marker,"1")
      const hit = await get(kpPaths[0])
      assert.equal(hit.cache,"HIT")
      assert.equal(hit.marker,"1")
      const conditional = await app.request(kpPaths[0],{headers:{Authorization:"Bearer "+t,"If-None-Match":details.etag!}})
      assert.equal(conditional.status,304)
      assert.equal(conditional.headers.get("X-Sloosh-KP-Identity"),"1")
      assert.equal(await conditional.text(),"")
      const head = await app.request(kpPaths[0],{method:"HEAD",headers:{Authorization:"Bearer "+t}})
      assert.equal(head.status,200)
      assert.equal(head.headers.get("X-Sloosh-KP-Identity"),"1")
      const variants = [
        kpPaths[1], kpPaths[2], kpPaths[3], kpPaths[4], kpPaths[5], kpPaths[6], kpPaths[7], kpPaths[9],
        "/api/v2/movie/kp_70041/images", "/api/v1/tv/kp_70042/images",
        "/api/v1/tv/kp_70042/season/1/episode/0",
        "/api/v1/media/tv/kp_70042/related/studio",
        "/api/v1/movie/%6b%70_70041?kpContract=1",
      ]
      for (const path of variants) {
        const response = await get(path)
        assert.equal(response.status,200,path)
        assert.equal(response.marker,"1",path)
      }
      assert.equal((await get(kpPaths[1])).data.ids.tmdb,70052)
      assert.equal((await get(kpPaths[2])).data.ids.tmdb,70052)
      const related = await get(kpPaths[3])
      assert.equal(related.data.label, "Studio 70")
      const collection = await get(kpPaths[4])
      assert.equal(collection.data.name, "Collection 700")
      assert.equal((await get(kpPaths[5])).status,200)
      assert.equal(visited.includes("/movie/70052/images"),true)
      assert.equal((await get(kpPaths[6])).data.id,100001)
      assert.equal((await get(kpPaths[7])).data.id,100002)
      assert.equal((await get(kpPaths[9])).data.ids.tmdb,70052)
      assert.equal(visited.includes("/movie/70041"),false)
      // Plain numeric/TMDB clients must continue treating the same integer in their own namespace.
      assert.equal((await get("/api/v1/media/movie/70041/related/studio")).data.label,"Studio 60")
      const legacy = await get("/api/v1/movie/70041")
      assert.equal(legacy.data.ids.tmdb,70041)
      assert.equal(legacy.marker,null)
      assert.equal((await get("/api/v1/media/movie/70041/related/studio")).marker,null)
      assert.equal((await get("/api/v1/popular?page=1")).marker,null)
      assert.equal((await get("/api/v1/popular?page=1")).data.items[0].id,"unaffected")
      assert.equal((await get("/api/v1/popular?page=1")).cache,"HIT")
      assert.equal(store.get("e0:/api/v1/popular?page=1"),unaffected)
      assert.equal(bumps,0)
      for (const [path,entry] of oldEntries) assert.equal(store.get("e0:"+path),entry,"Leave original cache entries untouched")
      assert.equal((await get("/api/v1/media/tv/kp_70042/related/studio")).data.label,"Network 80")
      assert.equal((await get("/api/v1/media/movie/kp_70042/collection")).status,404)
      assert.equal((await get("/api/v1/tv/kp_70041/season/1")).status,404)
      for (const [id,status] of [[70057,502],[70058,404]]) {
        for (const p of [
          "/movie/kp_"+id, "/tv/kp_"+id, "/media/kp_"+id+"/images", "/tv/kp_"+id+"/season/1",
          "/tv/kp_"+id+"/season/1/episode/1", "/media/movie/kp_"+id+"/related/studio", "/media/movie/kp_"+id+"/collection",
        ]) {
          const err = await get("/api/v1"+p)
          assert.equal(err.status,status,p)
          assert.equal(err.marker,"1",p)
        }
        assert.equal(visited.some(p=>p.includes(String(id))),false)
      }
      assert.equal((await get("/api/v1/movie/kp_70059")).status,404)
      assert.equal(visited.includes("/tv/70061"),false)
      assert.equal((await get("/api/v1/movie/kp_70060")).status,502)
      invalidMappingFails = false
      const alias = await get("/api/v1/movie/kp_70060")
      assert.equal(alias.data.ids.tmdb,70052)
      assert.equal(alias.data.ids.kp,70060)
      assert.equal(alias.data.externalIds.kp,70060)
      assert.equal(alias.data.alloha, undefined, "Do not attach a conflicting source iframe")
      const canonical = await get("/api/v2/movie/70052")
      assert.equal(canonical.data.ids.kp,70041, "Alias must not mutate canonical cache identity")
      assert.equal(canonical.data.alloha.kpId,70041)
      assert.equal((await get("/api/v1/movie/kp_70063")).status,502)
      for (const id of ["kp_0","kp_70041oops","kp_-70041"]) {
        const invalid = await get("/api/v1/movie/"+id)
        assert.equal(invalid.status,400)
        assert.equal(invalid.marker,"1")
        assert.equal((await get("/api/v1/media/movie/"+id+"/collection")).status,400)
      }
      // Mutable artwork must not negatively cache an upstream mapping outage as a missing poster.
      const art = "/api/v1/images/backdrops/kp_70064/w780"
      const firstArt = await app.request(art,{headers:{Authorization:"Bearer "+t}})
      assert.equal(firstArt.status,502)
      assert.equal(firstArt.headers.get("X-Sloosh-KP-Identity"),"1")
      transientArtworkFails = false
      const nextArt = await app.request(art,{headers:{Authorization:"Bearer "+t}})
      assert.equal(nextArt.status,200)
      assert.equal(nextArt.headers.get("X-Sloosh-KP-Identity"),"1")
      for (const path of [
        "/api/v1/images/logos/kp_70041", "/api/v1/images/logos/kp_70041/w300",
        "/api/v1/images/posters/kp_70041/textless", "/api/v1/images/posters/kp_70041/w500/textless",
      ]) {
        const response = await app.request(path,{headers:{Authorization:"Bearer "+t}})
        assert.ok([200,404].includes(response.status),path)
        assert.equal(response.headers.get("X-Sloosh-KP-Identity"),"1",path)
      }
      const unauthorized = await app.request("/api/v2/media/movie/kp_70041/collection")
      assert.equal(unauthorized.status,401)
      assert.equal(unauthorized.headers.get("X-Sloosh-KP-Identity"),"1")
      for (const path of [
        "/api/v1/media/kp_70041/unknown",
        "/api/v1/person/kp_70041",
        "/api/v1/collection/kp_70041",
        "/api/v1/media/movie/kp_70041/related/cast",
        "/api/v2/images/backdrops/kp_70041/w780",
        "/api/v3/movie/kp_70041",
        "/api/v1/images/tmdb/w500/kp_70041.jpg",
        "/api/v1/movie/kp_70041/season/1",
      ]) assert.equal((await app.request(path)).headers.get("X-Sloosh-KP-Identity"),null,path)
      assert.equal((await app.request("/api/v1/movie/kp_70041",{method:"POST"})).headers.get("X-Sloosh-KP-Identity"),null)
    } finally { resetRuntimeAdapters() }
  } finally {
    globalThis.fetch = previous
    if (oldToken === undefined) delete process.env.ALLOHA_TOKEN
    else process.env.ALLOHA_TOKEN = oldToken
    await closeIdentityProvider()
  }
})
