import assert from "node:assert/strict"
import { afterEach, beforeEach, describe, it } from "node:test"
import { executeSearch, type SearchResponseData } from "../src/search/service"
import { buildFixtures, installMockCatalog, type MockCatalogController } from "./helpers/mock-catalog"
import { resetSearchState } from "./helpers/reset"

const NOW = new Date("2026-11-16T00:00:00Z")

let catalog: MockCatalogController

beforeEach(() => {
  resetSearchState()
  catalog = installMockCatalog(buildFixtures())
})

afterEach(() => {
  catalog.restore()
})

async function search(params: Record<string, string>): Promise<SearchResponseData> {
  const execution = await executeSearch(params, { now: NOW })
  assert.equal(execution.status, 200, JSON.stringify(execution.error))
  assert.ok(execution.data)
  return execution.data
}

describe("title search: filters are actually applied", () => {
  it("returns both media types for a mixed title query and keeps typed identities", async () => {
    const data = await search({ query: "матрица" })
    const identities = data.results.map((item) => `${item.type}_${item.id}`)
    assert.ok(identities.includes("movie_12"), "movie 12")
    assert.ok(identities.includes("movie_13"), "movie 13")
    assert.ok(identities.includes("tv_12"), "tv 12 shares the numeric id but is a different title")
    assert.equal(data.meta.source, "title")
    assert.equal(data.meta.sortScope, "upstream_relevance")
  })

  it("applies the type filter to a title query (audit case 2)", async () => {
    const data = await search({ query: "матрица", type: "TV_SERIES" })
    assert.ok(data.results.length > 0)
    assert.ok(data.results.every((item) => item.type === "tv"), "no movies leak into a TV scope")
    assert.equal(catalog.calls.some((call) => call.endpoint === "/search/movie"), false)
  })

  it("applies year and rating ranges to a title query", async () => {
    const byYear = await search({ query: "матрица", type: "FILM", yearFrom: "2000" })
    assert.deepEqual(byYear.results.map((item) => item.id), ["13"])

    const byRating = await search({ query: "матрица", type: "FILM", ratingFrom: "8" })
    assert.deepEqual(byRating.results.map((item) => item.id), ["12"])

    const impossible = await search({ query: "матрица", type: "FILM", ratingFrom: "9.5" })
    assert.equal(impossible.results.length, 0)
    assert.ok((impossible.meta.filteredOut.rating || 0) > 0)
  })

  it("applies genre filters with AND semantics", async () => {
    const both = await search({ query: "комедийный", type: "FILM", genres: "боевик,комедия" })
    assert.deepEqual(both.results.map((item) => item.id), ["14"])

    const onlyComedy = await search({ query: "комедийный", type: "FILM", genres: "боевик" })
    assert.deepEqual(onlyComedy.results.map((item) => item.id), ["14"])

    const none = await search({ query: "комедийный", type: "FILM", genres: "ужасы" })
    assert.equal(none.results.length, 0)
  })

  it("enriches missing country metadata instead of dropping a real match", async () => {
    const data = await search({ query: "интерстеллар", type: "FILM", countries: "США" })
    assert.equal(data.results.length, 1)
    assert.equal(data.results[0].id, "11")
    assert.equal(data.results[0].metadata, "partial")
    assert.equal(data.meta.enriched, 1)
    assert.ok(catalog.calls.some((call) => call.endpoint === "/movie/11"), "details enrichment was used")
  })

  it("counts unknown metadata separately from a definitive mismatch", async () => {
    const strict = await search({ query: "скрытая страна", type: "FILM", countries: "США" })
    assert.equal(strict.results.length, 0)
    assert.equal(strict.meta.insufficientMetadata, 1)
    assert.ok((strict.meta.filteredOut.unknown_country || 0) >= 1)

    const relaxed = await search({ query: "скрытая страна", type: "FILM", countries: "США", includeUnknownMetadata: "1" })
    assert.equal(relaxed.results.length, 1)
    assert.equal(relaxed.meta.insufficientMetadata, 0)
  })

  it("keeps posterless announcements and undated announcements", async () => {
    const posterless = await search({ query: "новинка 2026" })
    assert.equal(posterless.results.length, 1)
    assert.ok(!posterless.results[0].poster)

    const undated = await search({ query: "анонс без даты" })
    assert.equal(undated.results.length, 1)
    assert.ok(!undated.results[0].releaseDate)
  })

  it("does not expand person matches into unrelated titles (audit case 13)", async () => {
    const data = await search({ query: "нолан" })
    assert.equal(data.results.length, 0)
    assert.equal(data.meta.source, "title")
    assert.equal(data.query.corrected, false)
  })

  it("reports upstream totals for unfiltered search and page counts for filtered search", async () => {
    const unfiltered = await search({ query: "матрица" })
    assert.equal(unfiltered.total_results, unfiltered.meta.upstreamTotalResults)

    const filtered = await search({ query: "матрица", type: "FILM", ratingFrom: "8" })
    assert.equal(filtered.total_results, filtered.results.length)
  })
})

describe("title search: bounded corrections", () => {
  it("applies a typo correction only after a successful empty search and discloses it", async () => {
    await search({ query: "матрица" }) // observe the title
    const corrected = await search({ query: "матрицаа" })
    assert.equal(corrected.query.corrected, true)
    assert.equal(corrected.query.correction?.kind, "typo")
    assert.equal(corrected.query.correction?.from, "матрицаа")
    assert.equal(corrected.query.resolved, "матрица")
    assert.ok(corrected.results.some((item) => item.id === "12"))
  })

  it("recovers a wrong keyboard layout", async () => {
    const data = await search({ query: "vfnhbwf" })
    assert.equal(data.query.corrected, true)
    assert.equal(data.query.correction?.kind, "keyboard")
    assert.equal(data.query.resolved, "матрица")
    assert.ok(data.results.length > 0)
  })

  it("never replaces non-empty primary results with a guess", async () => {
    const data = await search({ query: "дюна" })
    assert.equal(data.query.corrected, false)
    assert.equal(data.query.correction, undefined)
    assert.equal(data.results.length, 2)
  })

  it("does not guess when structured filters are active", async () => {
    const data = await search({ query: "матрицаа", type: "FILM", ratingFrom: "7" })
    assert.equal(data.query.corrected, false)
    assert.equal(data.meta.correctionAttempts, 0)
    assert.equal(data.results.length, 0)
  })

  it("bounds the number of upstream attempts", async () => {
    catalog.reset()
    const data = await search({ query: "итерстелар" })
    const searchCalls = catalog.calls.filter((call) => call.endpoint.startsWith("/search/"))
    assert.ok(searchCalls.length <= 3, `expected at most 1 primary + 2 corrections, got ${searchCalls.length}`)
    assert.ok((data.meta.correctionAttempts || 0) <= 2)
  })

  it("preserves Cyrillic й cleanly and never turns a Russian query into Latin transliteration", async () => {
    const miss = await search({ query: "первый мститель" })
    const sentQueries = catalog.calls
      .filter((call) => call.endpoint.startsWith("/search/"))
      .map((call) => call.params.query)
    assert.equal(sentQueries[0], "первый мститель")
    assert.equal(sentQueries.some((value) => value.includes("pervy")), false)
    assert.equal(miss.query.corrected, false)
  })
})

describe("title search: caching and freshness", () => {
  it("caches identical requests but never mixes different filters (audit cases 4/5)", async () => {
    const first = await executeSearch({ query: "матрица", type: "FILM", ratingFrom: "8" }, { now: NOW })
    const second = await executeSearch({ query: "матрица", type: "FILM", ratingFrom: "8" }, { now: NOW })
    assert.equal(first.cache, "miss")
    assert.equal(second.cache, "hit")

    const different = await executeSearch({ query: "матрица", type: "FILM", ratingFrom: "9.5" }, { now: NOW })
    assert.equal(different.cache, "miss")
    assert.equal(different.data?.results.length, 0)
    assert.ok((different.ttlMs || 0) <= 60_000, "empty answers must be cached for under a minute")
  })

  it("does not cache upstream failures", async () => {
    catalog.failOn = (endpoint) => endpoint.startsWith("/search/")
    const failure = await executeSearch({ query: "матрица" }, { now: NOW })
    assert.equal(failure.status, 502)
    assert.equal(failure.error?.code, "upstream_error")
    assert.equal(failure.cache, "bypass")
    assert.equal(failure.headers["Cache-Control"], "no-store")

    catalog.failOn = undefined
    const recovered = await executeSearch({ query: "матрица" }, { now: NOW })
    assert.equal(recovered.status, 200)
    assert.equal(recovered.cache, "miss")
  })
})
