import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  SearchRequestError,
  describeAppliedFilters,
  parseSearchRequest,
} from "../src/search/contract"
import { searchCacheKey } from "../src/search/cache"

const NOW = new Date("2026-11-16T00:00:00Z")

function parse(params: Record<string, string>) {
  return parseSearchRequest(params, { now: NOW })
}

describe("search contract: parsing and validation", () => {
  it("does not treat an empty request as a discovery request", () => {
    const query = parse({})
    assert.equal(query.hasStructuredCriteria, false)
    assert.equal(query.isTitleSearch, false)
    assert.deepEqual(query.branches, ["movie", "tv"])
  })

  it("treats upper bounds without lower bounds as structured criteria", () => {
    assert.equal(parse({ yearTo: "2020" }).hasStructuredCriteria, true)
    assert.equal(parse({ ratingTo: "5" }).hasStructuredCriteria, true)
    assert.equal(parse({ yearTo: "2020" }).yearTo, 2020)
    assert.equal(parse({ ratingTo: "5" }).ratingTo, 5)
  })

  it("normalizes type aliases used by old and new clients", () => {
    assert.deepEqual(parse({ type: "FILM" }).branches, ["movie"])
    assert.deepEqual(parse({ type: "movie" }).branches, ["movie"])
    assert.deepEqual(parse({ type: "TV_SERIES" }).branches, ["tv"])
    assert.deepEqual(parse({ type: "tv" }).branches, ["tv"])
    assert.deepEqual(parse({ type: "CARTOON" }).branches, ["movie", "tv"])
    assert.deepEqual(parse({ type: "ANIME" }).branches, ["movie", "tv"])
    assert.deepEqual(parse({ type: "ALL" }).branches, ["movie", "tv"])
  })

  it("rejects unknown type and order instead of silently ignoring them", () => {
    assert.throws(() => parse({ type: "PODCAST" }), (error: unknown) => {
      assert.ok(error instanceof SearchRequestError)
      assert.equal(error.code, "unknown_type")
      assert.equal(error.status, 400)
      return true
    })
    assert.throws(() => parse({ order: "RANDOM" }), /Неизвестный порядок сортировки/)
  })

  it("rejects malformed numbers and out-of-range values", () => {
    assert.throws(() => parse({ ratingFrom: "abc" }), /должен быть числом/)
    assert.throws(() => parse({ ratingFrom: "11" }), /0\.\.10/)
    assert.throws(() => parse({ yearFrom: "1700" }), /должен быть в диапазоне/)
    assert.throws(() => parse({ yearTo: "2026.5" }), /целым числом/)
  })

  it("accepts a decimal comma and discloses it", () => {
    const query = parse({ ratingFrom: "7,5" })
    assert.equal(query.ratingFrom, 7.5)
    assert.ok(query.warnings.some((warning) => warning.code === "decimal_comma_accepted"))
  })

  it("swaps crossed ranges deterministically", () => {
    const query = parse({ yearFrom: "2020", yearTo: "2010", ratingFrom: "9", ratingTo: "5" })
    assert.equal(query.yearFrom, 2010)
    assert.equal(query.yearTo, 2020)
    assert.equal(query.ratingFrom, 5)
    assert.equal(query.ratingTo, 9)
    assert.ok(query.warnings.some((warning) => warning.code === "range_crossed_corrected"))
  })

  it("maps genres to per-branch upstream ids", () => {
    const query = parse({ genres: "фантастика", type: "ALL" })
    assert.equal(query.genreParamByBranch.movie, "878")
    assert.equal(query.genreParamByBranch.tv, "10765")
  })

  it("ANDs multiple genres into per-branch parameters", () => {
    const query = parse({ genres: "боевик,комедия" })
    assert.equal(query.genreParamByBranch.movie, "28,35")
    assert.equal(query.genreParamByBranch.tv, "10759,35")
  })

  it("maps a movie-only numeric genre id and rejects unknown genres", () => {
    assert.equal(parse({ genres: "10759", type: "FILM" }).genreParamByBranch.movie, "28|12")
    assert.throws(() => parse({ genres: "мыло" }), /Неизвестный жанр/)
  })

  it("drops a branch that cannot honour a selected genre", () => {
    const query = parse({ genres: "музыка", type: "ALL" })
    assert.deepEqual(query.branches, ["movie"])
    assert.ok(query.warnings.some((warning) => warning.code === "genre_scope_reduced"))
  })

  it("routes all 25 discoverable genre wordmarks through exact existing or branch-only genre aliases", () => {
    const expected: Array<[string, string | undefined, string | undefined]> = [
      ["Боевик", "28", "10759"], ["Комедия", "35", "35"], ["Драма", "18", "18"],
      ["Фантастика", "878", "10765"], ["Триллер", "53", "53"], ["Ужасы", "27", "27"],
      ["Детектив", "9648", "9648"], ["Мелодрама", "10749", "10749"], ["Приключения", "12", "10759"],
      ["Фэнтези", "14", "10765"], ["Мультфильм", "16", "16"], ["Криминал", "80", "80"],
      ["Семейный", "10751", "10751"], ["Аниме", "16", "16"],
      ["Документальный", "99", "99"], ["history_movie", "36", undefined],
      ["Музыка", "10402", undefined], ["Военный", "10752", "10768"], ["Вестерн", "37", "37"],
      ["Телефильм", "10770", undefined], ["kids_tv", undefined, "10762"],
      ["Реалити", undefined, "10764"], ["Ток-шоу", undefined, "10767"],
      ["Новости", undefined, "10763"], ["Мыльная опера", undefined, "10766"],
    ]
    for (const [genres, movie, tv] of expected) {
      const query = parse({ genres })
      assert.equal(query.genreParamByBranch.movie, movie, genres)
      assert.equal(query.genreParamByBranch.tv, tv, genres)
      assert.deepEqual(query.branches, [...(movie ? ["movie"] : []), ...(tv ? ["tv"] : [])], genres)
      assert.equal(query.typeParam, undefined, "Do not exclude animation by selecting a live-action type")
    }
    assert.equal(parse({ genres: "Аниме" }).animeOnly, true)
  })

  it("preserves old kids/history aliases and numeric ids without sharing new branch-only cache keys", () => {
    const oldKids = parse({ genres: "детский" })
    const oldHistory = parse({ genres: "история" })
    assert.deepEqual(oldKids.branches, ["movie", "tv"])
    assert.deepEqual(oldKids.genreParamByBranch, { movie: "10751", tv: "10762" })
    assert.deepEqual(oldHistory.branches, ["movie", "tv"])
    assert.deepEqual(oldHistory.genreParamByBranch, { movie: "36", tv: "36" })
    assert.deepEqual(parse({ genres: "10762" }).genreKeys, ["kids"])
    assert.deepEqual(parse({ genres: "36" }).genreKeys, ["history"])
    assert.notEqual(searchCacheKey(oldKids), searchCacheKey(parse({ genres: "kids_tv" })))
    assert.notEqual(searchCacheKey(oldHistory), searchCacheKey(parse({ genres: "history_movie" })))
    assert.throws(() => parse({ genres: "kids_tv", type: "FILM" }), /не поддерживаются/)
    assert.throws(() => parse({ genres: "history_movie", type: "TV_SERIES" }), /не поддерживаются/)
  })

  it("widens FILM/CARTOON with an explicit animation genre instead of failing", () => {
    const film = parse({ type: "FILM", genres: "мультфильм" })
    assert.equal(film.allowAnimation, true)
    assert.ok(film.warnings.some((warning) => warning.code === "type_scope_widened_animation"))

    const cartoon = parse({ type: "CARTOON", genres: "аниме" })
    assert.equal(cartoon.allowAnimeInCartoon, true)
    assert.ok(cartoon.warnings.some((warning) => warning.code === "type_scope_widened_anime"))
  })

  it("resolves country names and codes and rejects unknown countries", () => {
    assert.deepEqual(parse({ countries: "США" }).countryCodes, ["US"])
    assert.deepEqual(parse({ countries: "ru,us" }).countryCodes, ["RU", "US"])
    assert.deepEqual(parse({ countries: "usa" }).countryCodes, ["US"])
    assert.throws(() => parse({ countries: "Атлантида" }), /Неизвестная страна/)
  })

  it("resolves studios incl. explicit company/network ids", () => {
    assert.equal(parse({ studio: "netflix" }).studio?.networkId, 213)
    assert.equal(parse({ studio: "marvel" }).studio?.companyId, 420)
    assert.equal(parse({ studio: "company:99" }).studio?.companyId, 99)
    assert.equal(parse({ studio: "network:77" }).studio?.isNetwork, true)
    assert.throws(() => parse({ studio: "unknown-studio" }), /не поддерживается/)
  })

  it("restricts network studios to the TV branch", () => {
    const query = parse({ studio: "netflix", type: "ALL" })
    assert.deepEqual(query.branches, ["tv"])
    assert.ok(query.warnings.some((warning) => warning.code === "studio_network_tv_only"))
  })

  it("refuses title + studio and title + global sort instead of ignoring them", () => {
    assert.throws(() => parse({ query: "матрица", studio: "marvel" }), (error: unknown) => {
      assert.ok(error instanceof SearchRequestError)
      assert.equal(error.code, "unsupported_filter_combination")
      return true
    })
    assert.throws(() => parse({ query: "матрица", order: "RATING" }), (error: unknown) => {
      assert.ok(error instanceof SearchRequestError)
      assert.equal(error.code, "unsupported_filter_combination")
      return true
    })
    assert.doesNotThrow(() => parse({ query: "матрица", order: "RELEVANCE" }))
  })

  it("keeps title search filters in the contract", () => {
    const query = parse({ query: "матрица", type: "FILM", yearFrom: "2000", ratingFrom: "5", genres: "фантастика" })
    assert.equal(query.isTitleSearch, true)
    assert.equal(query.branches[0], "movie")
    assert.equal(query.hasStructuredCriteria, true)
  })

  it("clamps page/limit and reports the page clamp", () => {
    assert.equal(parse({ page: "9000" }).page, 500)
    assert.ok(parse({ page: "9000" }).warnings.some((warning) => warning.code === "page_clamped"))
    assert.equal(parse({ limit: "999" }).limit, 50)
    assert.equal(parse({ limit: "0" }).limit, 1)
  })

  it("adds every result-changing field to the cache key", () => {
    const base = { type: "FILM", page: "1" }
    const first = parse({ ...base, yearTo: "2020", ratingTo: "5" })
    const second = parse({ ...base, yearTo: "2026", ratingTo: "9" })
    assert.notEqual(searchCacheKey(first), searchCacheKey(second))
    assert.notEqual(first.fingerprint, second.fingerprint)

    const pageTwo = parse({ ...base, yearTo: "2020", ratingTo: "5", page: "2" })
    assert.notEqual(searchCacheKey(first), searchCacheKey(pageTwo))

    const withGenre = parse({ ...base, yearTo: "2020", ratingTo: "5", genres: "комедия" })
    assert.notEqual(searchCacheKey(first), searchCacheKey(withGenre))

    const withCountry = parse({ ...base, yearTo: "2020", ratingTo: "5", countries: "US" })
    assert.notEqual(searchCacheKey(first), searchCacheKey(withCountry))

    const withMinVotes = parse({ ...base, yearTo: "2020", ratingTo: "5", minVotes: "10" })
    assert.notEqual(searchCacheKey(first), searchCacheKey(withMinVotes))

    const withRelease = parse({ ...base, yearTo: "2020", ratingTo: "5", release: "released" })
    assert.notEqual(searchCacheKey(first), searchCacheKey(withRelease))

    const stable = parse({ ...base, yearTo: "2020", ratingTo: "5" })
    assert.equal(searchCacheKey(first), searchCacheKey(stable))
  })

  it("rejects stale or foreign cursors", () => {
    assert.throws(() => parse({ cursor: "definitely-not-a-cursor" }), /Курсор/)
    const valid = parse({ type: "ALL", cursor: undefined as unknown as string })
    assert.equal(valid.page, 1)
  })

  it("echoes applied filters without leaking internals", () => {
    const applied = describeAppliedFilters(parse({ type: "ANIME", order: "RATING", minVotes: "5" }))
    assert.equal(applied.type, "ANIME")
    assert.equal(applied.order, "RATING")
    assert.deepEqual(applied.branches, ["movie", "tv"])
    assert.equal(applied.minVotes, 5)
  })
})
