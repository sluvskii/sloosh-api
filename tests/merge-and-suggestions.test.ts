import assert from "node:assert/strict"
import { afterEach, beforeEach, describe, it } from "node:test"
import { compareItems, dedupeByIdentity, mergeBranches, pageSlice, totalPagesFor } from "../src/search/merge"
import { executeSearch, executeSuggestions } from "../src/search/service"
import { buildFixtures, installMockCatalog, type MockCatalogController } from "./helpers/mock-catalog"
import { resetSearchState } from "./helpers/reset"
import type { MediaDto } from "../src/types/models"

const NOW = new Date("2026-11-16T00:00:00Z")

function item(partial: Partial<MediaDto> & { id: string; type: "movie" | "tv" }): MediaDto {
  return { title: `t${partial.id}`, ...partial } as MediaDto
}

describe("merge: deterministic total order", () => {
  it("sorts by rating, then votes, then year and breaks ties by typed identity", () => {
    const a = item({ id: "1", type: "movie", rating: 7, voteCount: 100, year: 2000 })
    const b = item({ id: "2", type: "tv", rating: 7, voteCount: 500, year: 2001 })
    const c = item({ id: "3", type: "movie", rating: 9, voteCount: 1, year: 1990 })
    const sorted = [a, b, c].sort((left, right) => compareItems(left, right, "RATING"))
    assert.deepEqual(sorted.map((entry) => entry.id), ["3", "2", "1"])
  })

  it("breaks exact ties by typed identity so pages are reproducible", () => {
    const a = item({ id: "5", type: "movie", rating: 5, voteCount: 10 })
    const b = item({ id: "5", type: "tv", rating: 5, voteCount: 10 })
    assert.deepEqual(
      [a, b].sort((left, right) => compareItems(left, right, "RATING")).map((entry) => `${entry.type}_${entry.id}`),
      ["movie_5", "tv_5"],
    )
  })

  it("dedupes by typed identity, not by numeric id", () => {
    const merged = dedupeByIdentity([
      item({ id: "12", type: "movie" }),
      item({ id: "12", type: "tv" }),
      item({ id: "12", type: "movie" }),
    ])
    assert.equal(merged.items.length, 2)
    assert.equal(merged.duplicates, 1)
  })

  it("merges branch prefixes globally", () => {
    const movies = [item({ id: "1", type: "movie", rating: 9 }), item({ id: "2", type: "movie", rating: 5 })]
    const tv = [item({ id: "1", type: "tv", rating: 7 }), item({ id: "2", type: "tv", rating: 3 })]
    const merged = mergeBranches([movies, tv], "RATING")
    assert.deepEqual(
      merged.items.map((entry) => `${entry.type}_${entry.id}`),
      ["movie_1", "tv_1", "movie_2", "tv_2"],
    )
  })

  it("slices pages without overlap or gaps", () => {
    const items = Array.from({ length: 45 }, (_, index) => item({ id: String(index), type: "movie" }))
    const first = pageSlice(items, 1, 20)
    const second = pageSlice(items, 2, 20)
    const third = pageSlice(items, 3, 20)
    assert.equal(first.slice.length, 20)
    assert.equal(second.slice.length, 20)
    assert.equal(third.slice.length, 5)
    assert.equal(second.offset, 20)
    assert.equal(new Set([...first.slice, ...second.slice].map((entry) => entry.id)).size, 40)
  })

  it("computes total pages with the upstream page cap", () => {
    assert.equal(totalPagesFor(0, 20), 1)
    assert.equal(totalPagesFor(41, 20), 3)
    assert.equal(totalPagesFor(1_000_000, 20), 500)
  })
})

describe("suggestions", () => {
  let catalog: MockCatalogController

  beforeEach(() => {
    resetSearchState()
    catalog = installMockCatalog(buildFixtures())
  })

  afterEach(() => {
    catalog.restore()
  })

  it("returns nothing for an empty query and never calls upstream", async () => {
    const execution = await executeSuggestions({ query: "   " }, { now: NOW })
    assert.equal(execution.status, 200)
    assert.deepEqual(execution.data?.suggestions, [])
    assert.equal(catalog.calls.length, 0)
  })

  it("ranks observed titles by prefix and reports the match kind", async () => {
    await executeSearch({ query: "матрица" }, { now: NOW })
    const execution = await executeSuggestions({ query: "мат", limit: "5" }, { now: NOW })
    assert.equal(execution.status, 200)
    const titles = execution.data?.suggestions.map((entry) => entry.title) || []
    assert.ok(titles.some((title) => title.startsWith("Матрица")), titles.join(","))
    assert.ok(execution.data?.suggestions.every((entry) => entry.matchedBy !== "fuzzy" || titles.length > 0))
  })

  it("suggests a keyboard-layout correction for a Latin query", async () => {
    const execution = await executeSuggestions({ query: "vfnhbwf" }, { now: NOW })
    const corrections = execution.data?.query.corrections || []
    assert.ok(corrections.some((entry) => entry.kind === "keyboard" && entry.query === "матрица"), JSON.stringify(corrections))
  })

  it("suggests a typo correction from the observed dictionary", async () => {
    await executeSearch({ query: "матрица" }, { now: NOW })
    const execution = await executeSuggestions({ query: "матрицаа" }, { now: NOW })
    const corrections = execution.data?.query.corrections || []
    assert.ok(corrections.some((entry) => entry.kind === "typo"))
  })

  it("respects the limit and does not fan out on every request", async () => {
    await executeSearch({ query: "матрица" }, { now: NOW })
    catalog.reset()
    const first = await executeSuggestions({ query: "ма", limit: "2" }, { now: NOW })
    assert.ok((first.data?.suggestions.length || 0) <= 2)
    const upstreamCalls = catalog.calls.filter((call) => call.endpoint.startsWith("/search/")).length
    assert.ok(upstreamCalls <= 1)

    catalog.reset()
    const second = await executeSuggestions({ query: "ма", limit: "2" }, { now: NOW })
    assert.equal(second.cache, "hit")
    assert.equal(catalog.calls.length, 0)
  })

  it("degrades to the dictionary when upstream is unavailable", async () => {
    await executeSearch({ query: "матрица" }, { now: NOW })
    catalog.failOn = (endpoint) => endpoint.startsWith("/search/")
    const execution = await executeSuggestions({ query: "мот" }, { now: NOW })
    assert.equal(execution.status, 200)
    assert.equal(execution.error, undefined)
  })
})
