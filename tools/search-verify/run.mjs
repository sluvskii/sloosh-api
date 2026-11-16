#!/usr/bin/env node
/**
 * Catalog search acceptance run against a *running* server.
 *
 * Unlike the audit tool that reproduced the old defects, every check here asserts
 * the expected *fixed* behavior of the current code. It talks to the real routes
 * with a real Authorization header, so the Firebase middleware is exercised.
 *
 * Usage:
 *   node tools/search-verify/run.mjs                       # http://127.0.0.1:3000 + preview token endpoint
 *   BASE_URL=https://... SLOOSH_ID_TOKEN=... node tools/search-verify/run.mjs
 *
 * The token is read from the environment or from the preview identity bridge; it is
 * never printed and never written to the report.
 */
import { writeFile } from "node:fs/promises"

const BASE_URL = (process.env.BASE_URL || "http://127.0.0.1:3000").replace(/\/$/, "")
const REPORT_PATH = process.env.REPORT || "docs/search-verification.preview.json"

async function resolveToken() {
  if (process.env.SLOOSH_ID_TOKEN) return { token: process.env.SLOOSH_ID_TOKEN, source: "env:SLOOSH_ID_TOKEN" }
  const response = await fetch(`${BASE_URL}/preview/token?uid=verify-user`)
  if (!response.ok) throw new Error(`cannot obtain a preview token (${response.status}); set SLOOSH_ID_TOKEN for a real environment`)
  const data = await response.json()
  return { token: data.token, source: "preview:/preview/token" }
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

async function request(path, options = {}) {
  const started = performance.now()
  const response = await fetch(`${BASE_URL}${path}`, options)
  const elapsedMs = Math.round(performance.now() - started)
  let body = null
  const text = await response.text()
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = { raw: text.slice(0, 200) }
  }
  return { status: response.status, headers: response.headers, body, elapsedMs }
}

const checks = []
const check = (name, run) => checks.push({ name, run })

let token = null
const authHeaders = () => ({ Authorization: `Bearer ${token}` })
const search = (params) => request(`/api/v1/search?${new URLSearchParams(params)}`, { headers: authHeaders() })
const identities = (body) => (body?.data?.results || []).map((item) => `${item.type}_${item.id}`)
const ratingsDescending = (body) => (body?.data?.results || []).map((item) => item.rating ?? 0)

check("title search keeps the legacy envelope", async () => {
  const result = await search({ query: "матрица" })
  assert(result.status === 200, `status ${result.status}`)
  assert(result.body.status === "success", "status field")
  const data = result.body.data
  assert(Array.isArray(data.results) && Array.isArray(data.items), "results/items arrays")
  assert(typeof data.page === "number" && typeof data.total_pages === "number", "pagination fields")
  assert(data.results.length > 0, "results present")
  assert(result.headers.get("x-search-contract"), "contract header")
  return { results: data.results.length, contract: result.headers.get("x-search-contract") }
})

check("movie and TV sharing a numeric id stay distinct", async () => {
  const result = await search({ query: "матрица" })
  const ids = identities(result.body)
  assert(ids.includes("movie_12"), `movie_12 missing in ${ids.join(",")}`)
  assert(ids.includes("tv_12"), `tv_12 missing in ${ids.join(",")}`)
  return { ids: ids.slice(0, 6) }
})

check("structural filters apply to a title query", async () => {
  const result = await search({ query: "матрица", type: "TV_SERIES" })
  const items = result.body.data.results
  assert(items.length > 0, "expected TV results")
  assert(items.every((item) => item.type === "tv"), "a movie leaked into a TV scope")
  return { items: items.length }
})

check("year range applies to a title query", async () => {
  const result = await search({ query: "матрица", type: "FILM", yearFrom: "2000" })
  const ids = identities(result.body)
  assert(ids.length === 1 && ids[0] === "movie_13", `expected only movie_13, got ${ids.join(",")}`)
  return { ids }
})

check("rating range applies to a title query and reports the reason", async () => {
  const result = await search({ query: "матрица", type: "FILM", ratingFrom: "9.5" })
  assert(result.status === 200, `status ${result.status}`)
  assert(result.body.data.results.length === 0, "expected no matches")
  const filtered = result.body.data.meta.filteredOut || {}
  assert(Object.values(filtered).some((count) => count > 0), `no filteredOut evidence: ${JSON.stringify(filtered)}`)
  return { filteredOut: filtered }
})

check("upper-only rating bound triggers discovery", async () => {
  const result = await search({ ratingTo: "5", type: "FILM" })
  assert(result.status === 200, `status ${result.status}`)
  assert(result.body.data.results.length > 0, "empty answer for ratingTo-only")
  assert(result.body.data.meta.source === "discover", `source ${result.body.data.meta.source}`)
  return { source: result.body.data.meta.source, results: result.body.data.results.length }
})

check("upper-only year bound triggers discovery", async () => {
  const result = await search({ yearTo: "1990", type: "FILM" })
  assert(result.status === 200, `status ${result.status}`)
  assert(result.body.data.results.length > 0, "empty answer for yearTo-only")
  return { results: result.body.data.results.length }
})

check("an all-types catalog queries both branches", async () => {
  const result = await search({ order: "NUM_VOTE" })
  const branches = result.body.data.meta.branches
  assert(Array.isArray(branches) && branches.includes("movie") && branches.includes("tv"), `branches ${JSON.stringify(branches)}`)
  assert(result.body.data.results.some((item) => item.type === "tv"), "no series in an all-types catalog")
  return { branches }
})

check("mixed anime search is globally ordered by rating", async () => {
  const result = await search({ type: "ANIME", order: "RATING" })
  const ratings = ratingsDescending(result.body)
  const sorted = ratings.slice().sort((a, b) => b - a)
  assert(JSON.stringify(ratings) === JSON.stringify(sorted), `ratings not descending: ${ratings.join(",")}`)
  const ids = identities(result.body)
  const tvIndex = ids.indexOf("tv_41")
  const movieIndex = ids.indexOf("movie_42")
  assert(movieIndex !== -1, "anime film missing")
  if (tvIndex !== -1) assert(tvIndex > movieIndex, `rating-1 series (${tvIndex}) placed before rating-9 film (${movieIndex})`)
  assert(result.body.data.meta.globalSort === true, "globalSort flag")
  return { sortScope: result.body.data.meta.sortScope, top: ids.slice(0, 4) }
})

check("fresh, low-vote, posterless releases survive the newest order", async () => {
  const result = await search({ type: "FILM", order: "YEAR", yearFrom: "2024" })
  const ids = identities(result.body)
  assert(ids.includes("movie_19"), `fresh posterless release missing: ${ids.join(",")}`)
  assert(ids.includes("movie_60"), `2027 announcement missing: ${ids.join(",")}`)
  return { ids: ids.slice(0, 6) }
})

check("announcements are reachable without a poster", async () => {
  const result = await search({ query: "анонс без даты" })
  const items = result.body.data.results
  assert(items.length === 1, `expected one announcement, got ${items.length}`)
  return { title: items[0].title }
})

check("different filters never share one cached answer", async () => {
  const first = await search({ type: "FILM", yearTo: "2020", ratingTo: "5" })
  const second = await search({ type: "FILM", yearTo: "2026", ratingTo: "9" })
  const firstIds = identities(first.body)
  const secondIds = identities(second.body)
  assert(JSON.stringify(firstIds) !== JSON.stringify(secondIds), "the same answer was served for different filters")
  return { first: firstIds.length, second: secondIds.length }
})

check("empty answers are cached briefly, not for an hour", async () => {
  const params = { query: "совершенно-несуществующее-название-xyz" }
  await search(params)
  const repeat = await search(params)
  assert(repeat.status === 200, `status ${repeat.status}`)
  assert(repeat.headers.get("x-search-cache") === "hit", "second identical request was not cached")
  const ttl = Number(repeat.body.data.meta.ttlSeconds)
  assert(Number.isFinite(ttl) && ttl > 0 && ttl <= 60, `empty TTL ${ttl}s`)
  return { ttlSeconds: ttl }
})

check("a typo correction is disclosed and only used for empty results", async () => {
  await search({ query: "матрица" })
  const typo = await search({ query: "матрицаа" })
  const data = typo.body.data
  assert(data.query.corrected === true, "correction was not applied")
  assert(data.query.correction && data.query.correction.to, "correction details missing")
  assert(data.results.length > 0, "correction returned no results")
  const normal = await search({ query: "дюна" })
  assert(normal.body.data.query.corrected === false, "a non-empty query was replaced by a guess")
  return { correction: `${data.query.correction.from} → ${data.query.correction.to}`, kind: data.query.correction.kind }
})

check("suggestions are server-side and ranked", async () => {
  await search({ query: "матрица" })
  const result = await request(`/api/v1/search/suggestions?query=${encodeURIComponent("мат")}&limit=5`, { headers: authHeaders() })
  assert(result.status === 200, `status ${result.status}`)
  const suggestions = result.body.data.suggestions
  assert(Array.isArray(suggestions) && suggestions.length > 0, "no suggestions")
  assert(suggestions.some((entry) => entry.title.startsWith("Матрица")), JSON.stringify(suggestions.map((entry) => entry.title)))
  return { titles: suggestions.map((entry) => entry.title) }
})

check("invalid filters return a machine-readable 400", async () => {
  const type = await search({ type: "PODCAST" })
  assert(type.status === 400 && type.body.code === "unknown_type", `${type.status} ${type.body.code}`)
  assert(type.headers.get("cache-control") === "no-store", "errors must not be CDN-cached")
  const range = await search({ ratingFrom: "abc" })
  assert(range.status === 400 && range.body.code === "invalid_parameter", `${range.status} ${range.body.code}`)
  return { codes: [type.body.code, range.body.code] }
})

check("an upstream failure is not reported as an empty catalog", async () => {
  const toggle = await request("/preview/catalog-fail?on=1")
  if (!toggle.body || toggle.body.failing !== true) return { skipped: "no failure toggle in this environment" }
  try {
    // Unique text so a previously cached answer cannot mask the failure mode.
    const failure = await search({ query: `upstream-failure-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` })
    assert(failure.status >= 500, `expected 5xx, got ${failure.status}`)
    assert(failure.body.code === "upstream_error" || failure.body.code === "upstream_timeout", `code ${failure.body.code}`)
    assert(failure.headers.get("cache-control") === "no-store", "failure was cached")
    return { status: failure.status, code: failure.body.code }
  } finally {
    await request("/preview/catalog-fail?on=0")
  }
})

check("pagination across a mixed scope has no overlaps", async () => {
  const page1 = await search({ order: "NUM_VOTE", page: "1" })
  const page2 = await search({ order: "NUM_VOTE", page: "2" })
  const ids1 = identities(page1.body)
  const ids2 = identities(page2.body)
  assert(ids1.length > 0 && ids2.length > 0, "empty page")
  assert(!ids1.some((id) => ids2.includes(id)), "pages overlap")
  return { page1: ids1.length, page2: ids2.length }
})

check("v1 and v2 return the same contract", async () => {
  const v1 = await search({ query: "матрица", type: "FILM" })
  const v2 = await request(`/api/v2/search?${new URLSearchParams({ query: "матрица", type: "FILM" })}`, { headers: authHeaders() })
  assert(v1.status === 200 && v2.status === 200, `${v1.status}/${v2.status}`)
  assert(JSON.stringify(identities(v1.body)) === JSON.stringify(identities(v2.body)), "v1 and v2 diverge")
  return { ids: identities(v1.body) }
})

check("authentication is still required", async () => {
  const anonymous = await request("/api/v1/search?query=матрица")
  assert(anonymous.status === 401, `status ${anonymous.status}`)
  const guarded = await request("/api/v1/admin/overrides", {
    method: "POST",
    headers: { ...authHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify({ mediaId: "movie_12", posterUrl: "https://example.com/p.jpg" }),
  })
  assert(guarded.status === 403, `admin guard returned ${guarded.status}`)
  return { anonymous: anonymous.status, admin: guarded.status }
})

const startedAt = new Date().toISOString()
const session = await resolveToken()
token = session.token

const results = []
for (const { name, run } of checks) {
  const started = performance.now()
  try {
    const details = await run()
    results.push({ name, ok: true, details, elapsedMs: Math.round(performance.now() - started) })
    console.log(`PASS  ${name}${details && Object.keys(details).length ? `  ${JSON.stringify(details)}` : ""}`)
  } catch (error) {
    results.push({ name, ok: false, error: String(error?.message || error), elapsedMs: Math.round(performance.now() - started) })
    console.log(`FAIL  ${name}\n      ${error?.message || error}`)
  }
}

const passed = results.filter((result) => result.ok).length
const failed = results.length - passed
console.log(`\n${passed}/${results.length} checks passed against ${BASE_URL}`)

const report = {
  generatedAt: new Date().toISOString(),
  startedAt,
  baseUrl: BASE_URL,
  tokenSource: session.source,
  summary: { total: results.length, passed, failed },
  results,
}
await writeFile(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, "utf8")
console.log(`report: ${REPORT_PATH}`)

process.exit(failed === 0 ? 0 : 1)
