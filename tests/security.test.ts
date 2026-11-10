import { describe, expect, test } from "bun:test"
import { Hono } from "hono"
import { securityMiddleware } from "../src/middleware/security"

const app = new Hono()
app.use("/api/*", securityMiddleware)
app.all("*", (c) => c.json({ reachedHandler: true }))

describe("API authentication compatibility", () => {
  test("catalog requires sign-in", async () => {
    const response = await app.request("/api/v1/popular")
    expect(response.status).toBe(401)
  })

  test("malformed JWT is rejected without exposing verifier details", async () => {
    const response = await app.request("/api/v1/config/streams", {
      headers: { Authorization: "Bearer not-a-jwt" },
    })
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({
      status: "error",
      message: "Unauthorized: Invalid Firebase token.",
    })
  })

  test("public image routes remain usable without App Check or sign-in", async () => {
    const response = await app.request("/api/v1/images/tmdb/w500/poster.jpg")
    expect(response.status).toBe(200)
  })

  test("CORS preflight still passes without credentials", async () => {
    const response = await app.request("/api/v1/config/streams", { method: "OPTIONS" })
    expect(response.status).toBe(200)
  })
})
