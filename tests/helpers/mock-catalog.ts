/**
 * Deterministic in-memory stand-in for the TMDB catalog.
 *
 * It implements the subset of `/search/*`, `/discover/*`, `/movie/:id` and
 * `/tv/:id` semantics the API depends on — including the upstream constraint that
 * `vote_average.desc` needs a vote floor, and the fact that discover cards carry no
 * production countries while detail responses do.
 *
 * Used by the automated tests and by the preview server. It never talks to the
 * real catalog.
 */

export interface Fixture {
  id: number
  type: "movie" | "tv"
  title: string
  originalTitle?: string
  releaseDate?: string | null
  poster?: string | null
  rating?: number
  votes?: number
  popularity?: number
  genreIds?: number[]
  countries?: string[]
  originalLanguage?: string
  companies?: number[]
  networks?: number[]
  overview?: string
}

const PAGE_SIZE = 20

function searchKeyText(value: string | undefined | null): string {
  return String(value || "")
    .normalize("NFC")
    .replace(/й/g, "\u0001")
    .replace(/Й/g, "\u0002")
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .replace(/\u0001/g, "й")
    .replace(/\u0002/g, "Й")
    .normalize("NFC")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
}

function matchesQuery(fixture: Fixture, query: string): boolean {
  const needle = searchKeyText(query)
  if (!needle) return false
  const haystack = `${searchKeyText(fixture.title)} ${searchKeyText(fixture.originalTitle)}`.trim()
  return needle.split(" ").every((token) => haystack.includes(token))
}

function card(fixture: Fixture, withMediaType: boolean): Record<string, unknown> {
  const isTv = fixture.type === "tv"
  const base: Record<string, unknown> = {
    id: fixture.id,
    overview: fixture.overview || "",
    poster_path: fixture.poster === null ? null : fixture.poster ?? `/poster_${fixture.id}.jpg`,
    backdrop_path: fixture.poster === null ? null : `/backdrop_${fixture.id}.jpg`,
    vote_average: fixture.rating ?? 0,
    vote_count: fixture.votes ?? 0,
    popularity: fixture.popularity ?? fixture.votes ?? 0,
    genre_ids: fixture.genreIds || [],
    original_language: fixture.originalLanguage || (isTv ? "en" : "en"),
  }
  if (isTv) {
    base.name = fixture.title
    base.original_name = fixture.originalTitle || fixture.title
    base.first_air_date = fixture.releaseDate ?? null
    base.origin_country = fixture.countries || []
  } else {
    base.title = fixture.title
    base.original_title = fixture.originalTitle || fixture.title
    base.release_date = fixture.releaseDate ?? null
  }
  if (withMediaType) base.media_type = fixture.type
  return base
}

function detail(fixture: Fixture): Record<string, unknown> {
  const isTv = fixture.type === "tv"
  const base = card(fixture, false)
  return {
    ...base,
    genres: (fixture.genreIds || []).map((id) => ({ id })),
    production_countries: (fixture.countries || []).map((iso_3166_1) => ({ iso_3166_1 })),
    ...(isTv ? { origin_country: fixture.countries || [] } : {}),
    production_companies: (fixture.companies || []).map((id) => ({ id, name: `Company ${id}` })),
    networks: (fixture.networks || []).map((id) => ({ id, name: `Network ${id}` })),
    status: "Released",
  }
}

function parseIntParam(value: string | null): number | undefined {
  if (value === null || value === "") return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function applyDiscoverFilters(items: Fixture[], params: URLSearchParams): Fixture[] {
  let result = items.slice()

  const withGenres = params.get("with_genres")
  if (withGenres) {
    const groups = withGenres.split(",").map((token) => token.split("|").map(Number))
    result = result.filter((item) => groups.every((group) => group.some((id) => (item.genreIds || []).includes(id))))
  }
  const withoutGenres = params.get("without_genres")
  if (withoutGenres) {
    const excluded = withoutGenres.split(",").map(Number)
    result = result.filter((item) => !(item.genreIds || []).some((id) => excluded.includes(id)))
  }
  const language = params.get("with_original_language")
  if (language) {
    result = result.filter((item) => item.originalLanguage === language)
  }
  const countries = params.get("with_origin_country")
  if (countries) {
    const codes = countries.split("|")
    result = result.filter((item) => (item.countries || []).some((code) => codes.includes(code)))
  }
  const companies = params.get("with_companies")
  if (companies) {
    const ids = companies.split("|").map(Number)
    result = result.filter((item) => (item.companies || []).some((id) => ids.includes(id)))
  }
  const networks = params.get("with_networks")
  if (networks) {
    const ids = networks.split("|").map(Number)
    result = result.filter((item) => (item.networks || []).some((id) => ids.includes(id)))
  }

  const isTv = items.length > 0 && items[0].type === "tv"
  const gteKey = isTv ? "first_air_date.gte" : "primary_release_date.gte"
  const lteKey = isTv ? "first_air_date.lte" : "primary_release_date.lte"
  const yearKey = isTv ? "first_air_date_year" : "primary_release_year"
  const gte = params.get(gteKey)
  const lte = params.get(lteKey)
  const year = params.get(yearKey)
  if (gte) result = result.filter((item) => Boolean(item.releaseDate) && (item.releaseDate as string) >= gte)
  if (lte) result = result.filter((item) => Boolean(item.releaseDate) && (item.releaseDate as string) <= lte)
  if (year) result = result.filter((item) => (item.releaseDate || "").slice(0, 4) === year)

  const ratingGte = params.get("vote_average.gte")
  const ratingLte = params.get("vote_average.lte")
  if (ratingGte) result = result.filter((item) => (item.rating ?? 0) >= Number(ratingGte))
  if (ratingLte) result = result.filter((item) => (item.rating ?? 0) <= Number(ratingLte))

  const votesGte = params.get("vote_count.gte")
  if (votesGte) result = result.filter((item) => (item.votes ?? 0) >= Number(votesGte))

  return result
}

function sortFixtures(items: Fixture[], sortBy: string | null): Fixture[] {
  const sorted = items.slice()
  const byId = (a: Fixture, b: Fixture) => b.id - a.id
  switch (sortBy) {
    case "vote_average.desc":
      sorted.sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0) || (b.votes ?? 0) - (a.votes ?? 0) || byId(a, b))
      break
    case "vote_count.desc":
      sorted.sort((a, b) => (b.votes ?? 0) - (a.votes ?? 0) || byId(a, b))
      break
    case "primary_release_date.desc":
    case "first_air_date.desc":
      sorted.sort((a, b) => String(b.releaseDate || "").localeCompare(String(a.releaseDate || "")) || byId(a, b))
      break
    case "popularity.desc":
    default:
      sorted.sort((a, b) => (b.popularity ?? 0) - (a.popularity ?? 0) || byId(a, b))
      break
  }
  return sorted
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

export interface MockCall {
  endpoint: string
  params: Record<string, string>
}

export interface MockCatalogController {
  calls: MockCall[]
  fixtures: Fixture[]
  failOn?: (endpoint: string) => boolean
  /** The real fetch, for tests that must let a local identity provider through. */
  originalFetch: typeof fetch
  reset(): void
  restore(): void
  callsFor(path: string): MockCall[]
}

interface Person {
  id: number
  name: string
  known_for: Array<{ id: number; media_type: "movie" | "tv"; title?: string; name?: string }>
}

const PEOPLE: Person[] = [
  {
    id: 525,
    name: "Кристофер Нолан",
    known_for: [
      { id: 11, media_type: "movie", title: "Интерстеллар" },
      { id: 21, media_type: "movie", title: "Дюна" },
    ],
  },
]

export function installMockCatalog(fixtures: Fixture[]): MockCatalogController {
  const originalFetch = globalThis.fetch
  const calls: MockCall[] = []
  const controller: MockCatalogController = {
    calls,
    fixtures,
    originalFetch,
    reset() {
      calls.length = 0
    },
    restore() {
      globalThis.fetch = originalFetch
    },
    callsFor(path: string) {
      return calls.filter((call) => call.endpoint === path)
    },
  }

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url)
    const endpoint = url.pathname.replace(/^\/3/, "").replace(/^\/api/, "")
    const params = new URLSearchParams(url.search)
    const record: Record<string, string> = {}
    for (const [key, value] of params) record[key] = value
    calls.push({ endpoint, params: record })

    if (controller.failOn?.(endpoint)) {
      return new Response("upstream exploded", { status: 500 })
    }

    if (endpoint === "/search/multi") {
      const query = params.get("query") || ""
      const matchedMovies = fixtures.filter((item) => item.type === "movie" && matchesQuery(item, query))
      const matchedTv = fixtures.filter((item) => item.type === "tv" && matchesQuery(item, query))
      const people = PEOPLE.filter((person) => searchKeyText(person.name).includes(searchKeyText(query))).map((person) => ({
        ...person,
        media_type: "person",
      }))
      const results: unknown[] = []
      const max = Math.max(matchedMovies.length, matchedTv.length)
      for (let index = 0; index < max; index++) {
        if (matchedMovies[index]) results.push(card(matchedMovies[index], true))
        if (matchedTv[index]) results.push(card(matchedTv[index], true))
      }
      results.push(...people)
      const page = parseIntParam(params.get("page")) || 1
      return json({ page, results, total_pages: 1, total_results: results.length })
    }

    if (endpoint === "/search/movie" || endpoint === "/search/tv") {
      const isTv = endpoint === "/search/tv"
      const query = params.get("query") || ""
      const yearParam = isTv ? params.get("first_air_date_year") : params.get("primary_release_year")
      let matched = fixtures.filter((item) => item.type === (isTv ? "tv" : "movie") && matchesQuery(item, query))
      if (yearParam) matched = matched.filter((item) => (item.releaseDate || "").slice(0, 4) === yearParam)
      const page = parseIntParam(params.get("page")) || 1
      const start = (page - 1) * PAGE_SIZE
      return json({
        page,
        results: matched.slice(start, start + PAGE_SIZE).map((item) => card(item, false)),
        total_pages: Math.max(1, Math.ceil(matched.length / PAGE_SIZE)),
        total_results: matched.length,
      })
    }

    if (endpoint === "/discover/movie" || endpoint === "/discover/tv") {
      const isTv = endpoint === "/discover/tv"
      const branchItems = fixtures.filter((item) => item.type === (isTv ? "tv" : "movie"))
      const sortBy = params.get("sort_by")
      if (sortBy === "vote_average.desc" && !params.get("vote_count.gte")) {
        // Real upstream rejects this combination.
        return json({ status_message: "vote_count.gte is required for vote_average.desc" }, 400)
      }
      const filtered = sortFixtures(applyDiscoverFilters(branchItems, params), sortBy)
      const page = parseIntParam(params.get("page")) || 1
      const start = (page - 1) * PAGE_SIZE
      return json({
        page,
        results: filtered.slice(start, start + PAGE_SIZE).map((item) => card(item, false)),
        total_pages: Math.max(1, Math.ceil(filtered.length / PAGE_SIZE)),
        total_results: filtered.length,
      })
    }

    const movieMatch = endpoint.match(/^\/movie\/(\d+)$/)
    if (movieMatch) {
      const fixture = fixtures.find((item) => item.type === "movie" && item.id === Number(movieMatch[1]))
      return fixture ? json(detail(fixture)) : json({ status_message: "Not found" }, 404)
    }
    const tvMatch = endpoint.match(/^\/tv\/(\d+)$/)
    if (tvMatch) {
      const fixture = fixtures.find((item) => item.type === "tv" && item.id === Number(tvMatch[1]))
      return fixture ? json(detail(fixture)) : json({ status_message: "Not found" }, 404)
    }
    if (endpoint.startsWith("/trending") || endpoint.startsWith("/movie/popular") || endpoint.startsWith("/tv/popular")) {
      return json({ page: 1, results: [], total_pages: 1, total_results: 0 })
    }
    return json({ status_message: `mock: unsupported endpoint ${endpoint}` }, 404)
  }) as typeof fetch

  return controller
}

/**
 * The fixture catalog. Deliberately includes the cases the audit reproduced:
 * posterless announcements, a fresh low-vote release, an obscure 1925 film, anime
 * TV below an anime film by rating, same-name films of different years, a movie and
 * a TV show sharing a numeric id, and a person match.
 */
export function buildFixtures(): Fixture[] {
  const fixtures: Fixture[] = [
    { id: 11, type: "movie", title: "Интерстеллар", releaseDate: "2014-11-05", rating: 8.4, votes: 34000, popularity: 90, genreIds: [878, 12, 18], countries: ["US", "GB"], originalLanguage: "en", companies: [420] },
    { id: 12, type: "movie", title: "Матрица", releaseDate: "1999-03-31", rating: 8.7, votes: 25000, popularity: 120, genreIds: [878, 28], countries: ["US"], originalLanguage: "en", companies: [420] },
    { id: 13, type: "movie", title: "Матрица: Воскрешение", releaseDate: "2021-12-16", rating: 6.4, votes: 6000, popularity: 70, genreIds: [878, 28], countries: ["US"], originalLanguage: "en" },
    { id: 14, type: "movie", title: "Комедийный боевик", releaseDate: "2019-05-01", rating: 7.1, votes: 400, popularity: 40, genreIds: [28, 35], countries: ["RU"], originalLanguage: "ru" },
    { id: 15, type: "movie", title: "Ёлки", releaseDate: "2010-12-16", rating: 6.6, votes: 1200, popularity: 30, genreIds: [35], countries: ["RU"], originalLanguage: "ru" },
    { id: 16, type: "movie", title: "Дюна", releaseDate: "1984-12-14", rating: 6.1, votes: 3000, popularity: 20, genreIds: [878, 12], countries: ["US"], originalLanguage: "en" },
    { id: 17, type: "movie", title: "Дюна", releaseDate: "2021-09-15", rating: 8.0, votes: 20000, popularity: 110, genreIds: [878, 12], countries: ["US"], originalLanguage: "en" },
    { id: 18, type: "movie", title: "Броненосец Потёмкин", releaseDate: "1925-12-24", rating: 7.6, votes: 90, popularity: 3, genreIds: [18, 36], countries: ["SU"], originalLanguage: "ru" },
    { id: 19, type: "movie", title: "Новинка 2026", releaseDate: "2026-10-01", rating: 6.2, votes: 3, popularity: 200, genreIds: [18], countries: ["RU"], originalLanguage: "ru", poster: null },
    { id: 20, type: "movie", title: "Анонс без даты", releaseDate: null, rating: 0, votes: 0, popularity: 150, genreIds: [18], countries: ["RU"], originalLanguage: "ru", poster: null },
    { id: 21, type: "movie", title: "Совсем без метаданных", releaseDate: "2024-02-02", rating: 0, votes: 0, popularity: 5, genreIds: [], countries: [], originalLanguage: "ru" },
    { id: 22, type: "movie", title: "Скрытая страна", releaseDate: "2023-03-03", rating: 7.0, votes: 700, popularity: 25, genreIds: [18], countries: [], originalLanguage: "en" },

    { id: 12, type: "tv", title: "Матрица: сериал", releaseDate: "2019-09-09", rating: 5.0, votes: 200, popularity: 15, genreIds: [10765], countries: ["US"], originalLanguage: "en", networks: [213] },
    { id: 31, type: "tv", title: "Сериал про 2026", releaseDate: "2026-09-01", rating: 7.8, votes: 40, popularity: 60, genreIds: [18], countries: ["RU"], originalLanguage: "ru", networks: [213], poster: null },
    { id: 32, type: "tv", title: "Старый сериал", releaseDate: "1995-01-01", rating: 7.2, votes: 1500, popularity: 10, genreIds: [18], countries: ["US"], originalLanguage: "en" },

    { id: 41, type: "tv", title: "Аниме-сериал", releaseDate: "2020-04-04", rating: 1.0, votes: 900, popularity: 50, genreIds: [16], countries: ["JP"], originalLanguage: "ja", networks: [213] },
    { id: 42, type: "movie", title: "Аниме-фильм", releaseDate: "2026-01-10", rating: 9.0, votes: 800, popularity: 45, genreIds: [16], countries: ["JP"], originalLanguage: "ja" },
    { id: 43, type: "movie", title: "Мультик не аниме", releaseDate: "2018-06-01", rating: 7.5, votes: 3000, popularity: 80, genreIds: [16], countries: ["US"], originalLanguage: "en" },
    { id: 44, type: "tv", title: "Мультсериал не аниме", releaseDate: "2017-07-07", rating: 7.0, votes: 800, popularity: 35, genreIds: [16], countries: ["US"], originalLanguage: "en" },
    { id: 45, type: "movie", title: "Новости кино", releaseDate: "2022-02-02", rating: 5.5, votes: 30, popularity: 12, genreIds: [99], countries: ["US"], originalLanguage: "en" },

    { id: 60, type: "movie", title: "Будущее кино", releaseDate: "2027-05-05", rating: 0, votes: 0, popularity: 300, genreIds: [878], countries: ["US"], originalLanguage: "en", poster: null },
    { id: 61, type: "tv", title: "Будущий сериал", releaseDate: "2027-06-06", rating: 0, votes: 0, popularity: 280, genreIds: [18], countries: ["US"], originalLanguage: "en", poster: null },

    { id: 51, type: "movie", title: "Марвел-фильм", releaseDate: "2012-05-01", rating: 7.9, votes: 12000, popularity: 55, genreIds: [28, 12], countries: ["US"], originalLanguage: "en", companies: [420] },
    { id: 52, type: "tv", title: "Нетфликс-сериал", releaseDate: "2021-01-01", rating: 8.1, votes: 5000, popularity: 65, genreIds: [18], countries: ["US"], originalLanguage: "en", networks: [213] },
  ]

  // Deterministic extra titles so discover has several pages and "newest" has content.
  for (let index = 0; index < 44; index++) {
    const year = 1990 + (index % 35)
    fixtures.push({
      id: 1000 + index,
      type: "movie",
      title: `Каталожный фильм ${index + 1}`,
      releaseDate: `${year}-0${(index % 9) + 1}-1${index % 9}`,
      rating: 3 + (index % 7),
      votes: 10 + index * 37,
      popularity: 1 + ((index * 13) % 97),
      genreIds: [[28], [35], [18], [16], [878]][index % 5],
      countries: [["US"], ["RU"], ["FR"], ["JP"], ["GB"]][index % 5],
      originalLanguage: ["en", "ru", "fr", "ja", "en"][index % 5],
    })
  }
  for (let index = 0; index < 30; index++) {
    fixtures.push({
      id: 2000 + index,
      type: "tv",
      title: `Каталожный сериал ${index + 1}`,
      releaseDate: `${1992 + (index % 33)}-0${(index % 9) + 1}-2${index % 8}`,
      rating: 2 + (index % 8),
      votes: 5 + index * 41,
      popularity: 2 + ((index * 17) % 91),
      genreIds: [[18], [35], [10765], [16], [80]][index % 5],
      countries: [["US"], ["RU"], ["GB"], ["JP"], ["DE"]][index % 5],
      originalLanguage: ["en", "ru", "en", "ja", "de"][index % 5],
    })
  }

  return fixtures
}
