import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { after, describe, it } from "node:test"
import { closeIdentityProvider, startIdentityProvider, tokenFor } from "./helpers/identity"
import { isLegacyStreamTokenDistributionDisabled } from "../src/ops/stream-token-policy"

// Synthetic-only keys: no inherited provider env, no provider connection, local JWT issuer.
for (const name of Object.keys(process.env)) if (/^ALLOHA_(TOKEN|TOKENS|BACKUP_TOKEN|BACKUP_TOKENS)(_|$)/.test(name)) delete process.env[name]
const testPrimary = "synthetic-primary-6b01ab"
const testBackup = "synthetic-backup-1bc23a"
process.env.ALLOHA_TOKENS = `${testPrimary},${testBackup}`
process.env.DISABLE_CLIENT_STREAM_TOKENS = "false"
await startIdentityProvider()
const { default: app } = await import("../src/index")
const { config } = await import("../src/config")
const { AllohaTokenPool } = await import("../src/services/alloha")
const { setRuntimeAdapters, resetRuntimeAdapters } = await import("../src/services/runtimeAdapters")
const originalFetch = globalThis.fetch
const upstreamFixture = { id_kp: 90001, name: "Fixture", iframe: "https://example.test/iframe?token_movie=fixture-scoped", translation_iframe: { 1: { iframe: "https://example.test/iframe?token_movie=fixture-scoped", name:"Fixture voice" } } }
let upstreamCalls = 0
globalThis.fetch = (async (input, init) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
  if (url.hostname === "127.0.0.1" && url.pathname === "/jwks") return originalFetch(input, init)
  if (url.origin === config.alloha.baseUrl) {
    upstreamCalls++
    assert.equal(url.searchParams.get("token"), testPrimary)
    return Response.json({status:"success",data:upstreamFixture})
  }
  throw new Error("External network forbidden in stream-token regression tests")
}) as typeof fetch

after(async () => { globalThis.fetch=originalFetch; resetRuntimeAdapters(); await closeIdentityProvider() })
const get = (path: string, token?: string) => app.request(path, { headers: token ? { Authorization: `Bearer ${token}` } : {} })

describe("provider key retirement and private transport", () => {
  it("keeps exact flag semantics and local operator output to one boolean only", () => {
    for (const value of [undefined, "", "0", "false", "TRUE", " true ", "true"]) {
      const disabled = value === "true"
      assert.equal(isLegacyStreamTokenDistributionDisabled(value), disabled)
      const env: Record<string,string> = { PATH: process.env.PATH || "", ALLOHA_TOKENS: `${testPrimary},${testBackup}`, FIREBASE_PROJECT_ID: "synthetic-private-marker" }
      if (value !== undefined) env.DISABLE_CLIENT_STREAM_TOKENS = value
      const result = spawnSync(process.execPath,["--import","tsx","src/ops/check-stream-token-policy.ts"],{env, encoding:"utf8"})
      assert.equal(result.status,disabled?0:2)
      assert.equal(result.stdout.trim(),disabled?"LEGACY DISTRIBUTION DISABLED":"LEGACY DISTRIBUTION NOT DISABLED")
      assert.equal(result.stderr,"")
    }
  })
  it("rejects anonymous v1 and v2 config and proxy routes", async () => {
    for(const version of [1,2]) {
      assert.equal((await get(`/api/v${version}/config/streams`)).status,401)
      assert.equal((await get(`/api/v${version}/streams/alloha?kp=90001`)).status,401)
    }
  })
  it("preserves legacy response before cutover, denies whole pool after opt-in retirement, never caches", async () => {
    const token=await tokenFor("fixture-user")
    let cacheReads=0,cacheWrites=0
    setRuntimeAdapters({responseCache:{ async get(){cacheReads++;return null},async set(){cacheWrites++},async getEpoch(){return "fixture"},async bumpEpoch(){},async ping(){return true},async close(){} }})
    try {
      for(const version of [1,2]) {
        config.alloha.disableClientTokenDistribution=false
        let res=await get(`/api/v${version}/config/streams`,token)
        assert.equal(res.status,200)
        assert.deepEqual(await res.json(),{status:"success",data:{tokens:[testPrimary,testBackup]}})
        assert.match(res.headers.get("Cache-Control")??"", /private.*no-store/)
        config.alloha.disableClientTokenDistribution=true
        res=await get(`/api/v${version}/config/streams`,token)
        assert.equal(res.status,410)
        const body=await res.text()
        assert.ok(!body.includes(testPrimary)&&!body.includes(testBackup))
        assert.match(res.headers.get("Cache-Control")??"", /private.*no-store/)
      }
      assert.equal(cacheReads,0); assert.equal(cacheWrites,0)
    } finally {config.alloha.disableClientTokenDistribution=false;resetRuntimeAdapters()}
  })
  it("after flag opt-in retains server-side catalog proxy and movie-scoped iframe semantics", async () => {
    const token=await tokenFor("fixture-user")
    config.alloha.disableClientTokenDistribution=true
    try {
      for(const version of [1,2]) {
        const response=await get(`/api/v${version}/streams/alloha?kp=90001`,token)
        assert.equal(response.status,200)
        const body=await response.text()
        assert.ok(!body.includes(testPrimary)&&!body.includes(testBackup))
        assert.deepEqual(JSON.parse(body),{status:"success",data:upstreamFixture})
        assert.match(response.headers.get("Cache-Control")??"", /private.*no-store/)
      }
      assert.equal(upstreamCalls,1,"server-side cache keeps a single synthetic provider call")
    } finally {config.alloha.disableClientTokenDistribution=false}
  })
  it("logs a fixed cooldown message without credential or suffix", () => {
    const messages:string[]=[]
    const warn=console.warn; console.warn=(...args:unknown[])=>messages.push(args.map(String).join(" "))
    try {const pool=new AllohaTokenPool();pool.markFailed(testPrimary);assert.deepEqual(pool.getCandidates(),[testBackup])} finally {console.warn=warn}
    assert.equal(messages.length,1)
    assert.match(messages[0],/cooldown/)
    for(const fixture of [testPrimary,testBackup]) assert.ok(!messages[0].includes(fixture)&&!messages[0].includes(fixture.slice(-6)))
  })
})
