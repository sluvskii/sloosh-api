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

async function discover(params: Record<string, string>): Promise<SearchResponseData> {
  const execution = await executeSearch(params, { now: NOW })
  assert.equal(execution.status, 200, JSON.stringify(execution.error))
  assert.ok(execution.data)
  return execution.data
}

function paramsFor(endpoint: string): Record<string, string>[] {
  return catalog.calls.filter((call) => call.endpoint === endpoint).map((call) => call.params)
}

describe("discover: trigger and scope", () => {
  it("runs discovery for upper-only bounds (audit case 3)", async () => {
    const byRating = await discover({ ratingTo: "5", type: "FILM" })
    assert.ok(byRating.results.length > 0, "ratingTo alone must not produce an empty answer")
    assert.equal(byRating.meta.source, "discover")

    const byYear = await discover({ yearTo: "1990", type: "FILM" })
    assert.ok(byYear.results.length > 0)
    assert.equal(byYear.meta.source, "discover")
  })

  it("queries both branches when no type is selected (audit case 7)", async () => {
    const data = await discover({ genres: "драма" })
    assert.equal(paramsFor("/discover/movie").length > 0, true, "movie branch requested")
    assert.equal(paramsFor("/discover/tv").length > 0, true, "tv branch requested")
    assert.deepEqual(data.meta.branches, ["movie", "tv"])
    assert.ok(data.results.some((item) => item.type === "tv"), "series are part of an all-types catalog")
  })

  it("builds TV parameters for the TV branch and movie parameters for the movie branch (audit case 9)", async () => {
    await discover({ type: "TV_SERIES", yearFrom: "2015", yearTo: "2025", order: "YEAR" })
    const tvParams = paramsFor("/discover/tv")
    assert.ok(tvParams.length > 0)
    for (const params of tvParams) {
      assert.equal(params["first_air_date.gte"], "2015-01-01")
      assert.equal(params["first_air_date.lte"], "2025-12-31")
      assert.equal(params.sort_by, "first_air_date.desc")
      assert.equal(params["primary_release_date.gte"], undefined)
      assert.equal(params["primary_release_date.lte"], undefined)
      assert.equal(params.primary_release_year, undefined)
    }
    assert.equal(paramsFor("/discover/movie").length, 0)
  })

  it("maps genres per branch inside a mixed anime search", async () => {
    await discover({ type: "ANIME", genres: "фантастика", order: "RATING" })
    const tvParams = paramsFor("/discover/tv")[0]
    const movieParams = paramsFor("/discover/movie")[0]
    assert.ok(tvParams.with_genres.includes("10765"), `tv genres: ${tvParams.with_genres}`)
    assert.ok(movieParams.with_genres.includes("878"), `movie genres: ${movieParams.with_genres}`)
    assert.ok(tvParams.with_genres.includes("16"))
    assert.equal(tvParams.with_original_language, "ja")
    assert.equal(movieParams.with_original_language, "ja")
    assert.equal(tvParams["primary_release_date.gte"], undefined)
  })

  it("discovers TV Kids including animation, not family movies or ordinary TV family", async () => {
    catalog.fixtures.push(
      { id: 10001, type: "tv", title: "Kids animation", genreIds: [10762, 16], popularity: 90000 },
      { id: 10002, type: "tv", title: "Kids live action", genreIds: [10762], popularity: 89999 },
      { id: 10003, type: "movie", title: "Family movie", genreIds: [10751], popularity: 90001 },
      { id: 10004, type: "tv", title: "Family series", genreIds: [10751], popularity: 90002 },
    )
    const data = await discover({ genres: "kids_tv" })
    assert.deepEqual(data.meta.branches, ["tv"])
    assert.equal(paramsFor("/discover/movie").length, 0)
    assert.ok(paramsFor("/discover/tv").length > 0)
    for (const params of paramsFor("/discover/tv")) {
      assert.equal(params.with_genres, "10762")
      assert.equal(params.without_genres, undefined)
    }
    assert.deepEqual(data.results.map((item) => item.id).sort(), ["10001", "10002"])
    assert.ok(data.results.every((item) => item.type === "tv"))
  })

  it("discovers only movie History, retaining animated historical films", async () => {
    catalog.fixtures.push(
      { id: 10011, type: "movie", title: "Historical animation", genreIds: [36, 16], popularity: 90000 },
      { id: 10012, type: "movie", title: "History film", genreIds: [36], popularity: 89999 },
      { id: 10013, type: "tv", title: "Legacy history TV", genreIds: [36], popularity: 90002 },
    )
    const data = await discover({ genres: "history_movie" })
    assert.deepEqual(data.meta.branches, ["movie"])
    assert.equal(paramsFor("/discover/tv").length, 0)
    for (const params of paramsFor("/discover/movie")) {
      assert.equal(params.with_genres, "36")
      assert.equal(params.without_genres, undefined)
    }
    assert.deepEqual(data.results.map((item) => item.id).sort(), ["10011", "10012", "18"])
    assert.ok(data.results.every((item) => item.type === "movie"))
  })

  it("applies the studio scope per branch", async () => {
    const network = await discover({ studio: "netflix", type: "ALL" })
    assert.deepEqual(network.meta.branches, ["tv"])
    assert.ok(network.warnings.some((warning) => warning.code === "studio_network_tv_only"))
    assert.equal(paramsFor("/discover/tv")[0].with_networks, "213")
    assert.equal(paramsFor("/discover/movie").length, 0)

    const company = await discover({ studio: "marvel", type: "FILM" })
    assert.equal(paramsFor("/discover/movie")[0].with_companies, "420")
    assert.ok(company.results.every((item) => item.id === "51" || item.id === "11" || item.id === "12"))
  })

  it("passes country filters upstream", async () => {
    await discover({ type: "FILM", countries: "RU" })
    const params = paramsFor("/discover/movie")[0]
    assert.equal(params.with_origin_country, "RU")
  })
})

describe("discover: no hidden quality gates", () => {
  it("does not add an implicit vote floor or a release-date ceiling for popularity (audit case 8)", async () => {
    await discover({ type: "FILM" })
    const params = paramsFor("/discover/movie")[0]
    assert.equal(params["vote_count.gte"], undefined)
    assert.equal(params["primary_release_date.lte"], undefined)
    assert.equal(params.sort_by, "popularity.desc")
  })

  it("does not add a vote floor or date ceiling for the year order", async () => {
    await discover({ type: "FILM", order: "YEAR" })
    const params = paramsFor("/discover/movie")[0]
    assert.equal(params["vote_count.gte"], undefined)
    assert.equal(params["primary_release_date.lte"], undefined)
    assert.equal(params.sort_by, "primary_release_date.desc")
  })

  it("keeps the single upstream-required vote floor for the rating order and discloses it", async () => {
    const data = await discover({ type: "FILM", order: "RATING" })
    const params = paramsFor("/discover/movie")[0]
    assert.equal(params["vote_count.gte"], "1")
    assert.ok(data.meta.disclosures.includes("upstream_requires_vote_floor_for_rating_sort"))
    assert.equal(data.results[0].rating, 9)
  })

  it("surfaces fresh, low-vote, posterless releases in the newest order", async () => {
    const data = await discover({ type: "FILM", order: "YEAR", yearFrom: "2024" })
    const ids = data.results.map((item) => item.id)
    assert.ok(ids.includes("19"), "fresh 2026 release with 3 votes and no poster")
    assert.ok(ids.includes("60"), "2027 announcement with no votes and no poster")
    assert.equal(data.results[0].releaseDate?.startsWith("2027"), true)
  })

  it("keeps posterless announcements in the default popularity order", async () => {
    const data = await discover({ type: "ALL" })
    const ids = data.results.map((item) => item.id)
    assert.ok(ids.includes("60") || ids.includes("19"))
    assert.ok(data.results.some((item) => !item.poster))
  })

  it("separates release state from ordering", async () => {
    const upcoming = await discover({ type: "ALL", release: "upcoming" })
    const today = NOW.toISOString().slice(0, 10)
    assert.ok(upcoming.results.length > 0)
    assert.ok(upcoming.results.every((item) => (item.releaseDate || "") > today))

    const released = await discover({ type: "ALL", release: "released" })
    assert.ok(released.results.every((item) => (item.releaseDate || "") <= today))
    const releasedMovieParams = paramsFor("/discover/movie").at(-1) as Record<string, string>
    assert.equal(releasedMovieParams["primary_release_date.lte"], today)
  })

  it("honours an explicit vote floor", async () => {
    await discover({ type: "FILM", minVotes: "10000" })
    assert.equal(paramsFor("/discover/movie")[0]["vote_count.gte"], "10000")
  })
})

describe("discover: global ordering and stable pagination", () => {
  it("globally orders mixed results instead of alternating branches (audit case 10)", async () => {
    const data = await discover({ type: "ANIME", order: "RATING" })
    assert.equal(data.meta.globalSort, true)
    assert.equal(data.meta.sortScope, "global_prefix")
    const ratings = data.results.map((item) => item.rating ?? 0)
    const sorted = ratings.slice().sort((a, b) => b - a)
    assert.deepEqual(ratings, sorted)
    // Audit case: the anime series with rating 1.0 must not come before the anime
    // film with rating 9.0, which the old TV/TV/movie interleave produced.
    const animeTvIndex = data.results.findIndex((item) => item.type === "tv" && item.id === "41")
    const animeMovieIndex = data.results.findIndex((item) => item.type === "movie" && item.id === "42")
    assert.ok(animeTvIndex > animeMovieIndex, `tv ${animeTvIndex} should follow movie ${animeMovieIndex}`)
    assert.equal(data.results[animeMovieIndex].rating, 9)
  })

  it("does not repeat or skip items across pages of a mixed scope", async () => {
    const page1 = await discover({ type: "ALL", order: "NUM_VOTE", page: "1" })
    const page2 = await discover({ type: "ALL", order: "NUM_VOTE", page: "2" })
    const ids1 = page1.results.map((item) => `${item.type}_${item.id}`)
    const ids2 = page2.results.map((item) => `${item.type}_${item.id}`)
    assert.equal(ids1.length, 20)
    assert.equal(ids2.length, 20)
    assert.equal(ids1.some((id) => ids2.includes(id)), false, "pages must not overlap")
    const votes1 = page1.results.map((item) => item.voteCount || 0)
    assert.deepEqual(votes1, votes1.slice().sort((a, b) => b - a))
  })

  it("returns the same page for identical requests and the same page via cursor", async () => {
    const first = await discover({ type: "ALL", order: "RATING", page: "1" })
    assert.ok(first.nextCursor)
    const viaPage = await discover({ type: "ALL", order: "RATING", page: "2" })
    const viaCursor = await discover({ type: "ALL", order: "RATING", cursor: first.nextCursor as string })
    assert.deepEqual(
      viaCursor.results.map((item) => item.id),
      viaPage.results.map((item) => item.id),
    )
  })

  it("rejects a cursor that belongs to different filters", async () => {
    const first = await discover({ type: "ALL", order: "RATING", page: "1" })
    const execution = await executeSearch({ type: "ALL", order: "RATING", cursor: first.nextCursor as string, ratingTo: "5" }, { now: NOW })
    assert.equal(execution.status, 400)
    assert.equal(execution.error?.code, "cursor_mismatch")
  })

  it("keeps a deterministic first item across identical requests", async () => {
    const a = await discover({ type: "ALL", order: "YEAR", page: "2" })
    resetSearchState()
    const b = await discover({ type: "ALL", order: "YEAR", page: "2" })
    assert.deepEqual(a.results.map((item) => item.id), b.results.map((item) => item.id))
  })
})

describe("discover: cache correctness", () => {
  it("never serves one filter set for another (audit case 4)", async () => {
    const first = await executeSearch({ type: "FILM", yearTo: "2020", ratingTo: "5" }, { now: NOW })
    const second = await executeSearch({ type: "FILM", yearTo: "2026", ratingTo: "9" }, { now: NOW })
    assert.equal(first.cache, "miss")
    assert.equal(second.cache, "miss")
    assert.notDeepEqual(
      first.data?.results.map((item) => item.id),
      second.data?.results.map((item) => item.id),
    )
  })

  it("caches an empty discovery briefly, not for an hour", async () => {
    const empty = await executeSearch({ type: "FILM", yearFrom: "2035" }, { now: NOW })
    assert.equal(empty.status, 200)
    assert.equal(empty.data?.results.length, 0)
    assert.ok((empty.ttlMs || 0) <= 60_000)
    const repeat = await executeSearch({ type: "FILM", yearFrom: "2035" }, { now: NOW })
    assert.equal(repeat.cache, "hit")
  })
})
