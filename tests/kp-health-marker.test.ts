import assert from "node:assert/strict"
import { it } from "node:test"
import app from "../src/index"
import { setRuntimeAdapters, resetRuntimeAdapters } from "../src/services/runtimeAdapters"

it("advertises the corrected KP contract on uncached public health without changing liveness JSON", async () => {
  let redisOk = true
  setRuntimeAdapters({
    runtimeName: "fixture",
    responseCache: {
      async get() { throw Error("health must not access the response cache") },
      async set() { throw Error("health must not populate the response cache") },
      async getEpoch() { throw Error("health must not access the response epoch") },
      async bumpEpoch() { throw Error("health must not invalidate cache") },
      async ping() { return redisOk },
      async close() {},
    },
  })
  try {
    for (const expected of ["ok", "degraded"]) {
      redisOk = expected === "ok"
      // No JWT or provider request; nonce also distinguishes each observation.
      const res = await app.request("/health?contract_check=" + expected)
      assert.equal(res.status, 200)
      assert.equal(res.headers.get("X-Sloosh-KP-Identity"), "1")
      assert.equal(res.headers.get("Cache-Control"), "no-store")
      const body: any = await res.json()
      assert.deepEqual(Object.keys(body).sort(), ["imageCache", "redis", "runtime", "status", "uptimeSec"])
      assert.equal(body.status, "ok")
      assert.equal(body.runtime, "fixture")
      assert.equal(body.redis, expected)
      assert.equal(typeof body.uptimeSec, "number")
      assert.deepEqual(body.imageCache, {enabled:false,files:0,mb:0})
    }
  } finally { resetRuntimeAdapters() }
})
