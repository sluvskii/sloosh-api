import { Hono } from "hono"
import { executeSearch, executeSuggestions, type SearchExecution, type SuggestionExecution } from "../search/service"
import { SEARCH_CONTRACT_VERSION } from "../search/contract"

/**
 * Catalog search routes (mounted on both /api/v1 and /api/v2).
 *
 * Both versions intentionally share one implementation: v1 and v2 were already
 * aliases, and pretending that v2 is a different engine caused several of the
 * audited contract mistakes. The response is a strict superset of the legacy
 * envelope (results/items/page/total_pages/pages/total_results).
 */
export const searchRouter = new Hono()

function queryParams(url: string): Record<string, string | undefined> {
  const params: Record<string, string | undefined> = {}
  for (const [key, value] of new URL(url).searchParams) {
    // Repeated parameters are not part of the contract; last value wins.
    params[key] = value
  }
  return params
}

function cacheControl(exec: SearchExecution): string {
  // Never let a CDN keep an error or an invalid-request answer.
  if (exec.status >= 400) return "no-store"
  const count = exec.data?.results.length ?? 0
  if (count > 0) return "public, max-age=30, s-maxage=120, stale-while-revalidate=300"
  // Empty answers are cached briefly: a new title must appear quickly.
  return "public, max-age=10, s-maxage=30, stale-while-revalidate=60"
}

function applySearchHeaders(c: any, exec: SearchExecution): void {
  c.header("Cache-Control", cacheControl(exec))
  c.header("X-Search-Cache", exec.cache)
  c.header("X-Search-Contract", SEARCH_CONTRACT_VERSION)
  if (exec.data) {
    c.header("X-Search-Source", exec.data.meta.source)
    c.header("X-Search-Ttl", String(exec.data.meta.ttlSeconds))
    c.header("X-Search-Sort-Scope", exec.data.meta.sortScope)
  } else {
    c.header("X-Search-Source", "error")
  }
}

const handleSearch = async (c: any) => {
  const exec = await executeSearch(queryParams(c.req.url))
  applySearchHeaders(c, exec)
  if (exec.error) return c.json(exec.error, exec.status as any)
  return c.json({ status: "success", data: exec.data }, exec.status as any)
}

searchRouter.get("/search", handleSearch)
searchRouter.get("/discover", handleSearch)

// GET /api/v1/search/suggestions?query=...&limit=8
const handleSuggestions = async (c: any) => {
  const exec: SuggestionExecution = await executeSuggestions(queryParams(c.req.url))
  c.header("Cache-Control", exec.status >= 500 ? "no-store" : "public, max-age=60, s-maxage=300, stale-while-revalidate=600")
  c.header("X-Search-Cache", exec.cache)
  c.header("X-Search-Contract", SEARCH_CONTRACT_VERSION)
  if (exec.error) return c.json(exec.error, exec.status as any)
  return c.json({ status: "success", data: exec.data }, exec.status as any)
}

searchRouter.get("/search/suggestions", handleSuggestions)
// Alias kept for clients that prefer a dedicated noun.
searchRouter.get("/suggestions", handleSuggestions)
