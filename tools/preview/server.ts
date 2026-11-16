import { serve } from "@hono/node-server"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { startIdentityProvider, tokenFor } from "../../tests/helpers/identity"
import { buildFixtures, installMockCatalog } from "../../tests/helpers/mock-catalog"

/**
 * Preview/dev server.
 *
 * Serves the real Hono app (same routers, same Firebase JWT middleware, same admin
 * guard) against a deterministic mock catalog, plus a small demo page and a local
 * identity provider so the preview can be exercised with *authenticated* requests.
 *
 * This file is development tooling only: the production entry point is `api/index.ts`
 * and it never imports anything from `tools/`. The server refuses to start in a
 * production environment.
 */
if (process.env.VERCEL || process.env.NODE_ENV === "production") {
  console.error("Refusing to start the preview server in a production environment.")
  process.exit(1)
}

const port = Number(process.env.PORT || 3000)
const hostname = process.env.HOST || "0.0.0.0"

await startIdentityProvider()

const catalog = installMockCatalog(buildFixtures())
const mockFetch = globalThis.fetch
const realFetch = catalog.originalFetch
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
  if (url.includes("127.0.0.1")) return realFetch(input, init)
  return mockFetch(input, init)
}) as typeof fetch

const { default: app } = await import("../../src/index")
const { cacheStats } = await import("../../src/search/cache")

const here = dirname(fileURLToPath(import.meta.url))
const demoPage = readFileSync(join(here, "index.html"), "utf8")

serve(
  {
    port,
    hostname,
    fetch: async (request: Request): Promise<Response> => {
      const url = new URL(request.url)

      if (url.pathname === "/preview" || url.pathname === "/preview/") {
        return new Response(demoPage, {
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
        })
      }

      // Local identity provider bridge: the preview page needs a real RS256 token.
      if (url.pathname === "/preview/token") {
        const uid = url.searchParams.get("uid") || "preview-user"
        const token = await tokenFor(uid)
        return Response.json({ uid, token }, { headers: { "cache-control": "no-store" } })
      }

      if (url.pathname === "/preview/stats") {
        return Response.json(
          { upstreamCalls: catalog.calls.length, calls: catalog.calls.slice(-20), cache: cacheStats() },
          { headers: { "cache-control": "no-store" } },
        )
      }

      // Lets the verification script prove that upstream failures are not "empty results".
      if (url.pathname === "/preview/catalog-fail") {
        const failing = url.searchParams.get("on") === "1"
        catalog.failOn = failing ? (endpoint: string) => endpoint.startsWith("/search/") || endpoint.startsWith("/discover/") : undefined
        return Response.json({ failing }, { headers: { "cache-control": "no-store" } })
      }

      return app.fetch(request)
    },
  },
  (info) => {
    console.log(`preview server listening on http://${hostname}:${info.port}`)
    console.log(`demo page: http://localhost:${info.port}/preview`)
  },
)
