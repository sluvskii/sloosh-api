import { config } from "../config"
import { resolveCountryToken } from "./countries"
import { fingerprint, decodeCursor, encodeCursor, type SearchCursor } from "./cursor"
import { GENRE_KEYS, buildGenreParam, resolveGenreToken, resolveNumericGenre, type MediaBranch } from "./genres"
import { MAX_QUERY_LENGTH, normalizeText, searchKey } from "./text"

/**
 * Single normalized search contract shared by /search and /discover on v1 and v2.
 *
 * Design rules (see docs/search-contract.md):
 *   - the upstream service never receives a filter it cannot honour;
 *   - an unsupported or malformed parameter is a 400 with a machine-readable code,
 *     never a silently ignored filter;
 *   - every field that changes the result set is part of the cache key and of the
 *     pagination cursor fingerprint.
 */

export const SEARCH_CONTRACT_VERSION = "2026-11-16"
export const SEARCH_CONTRACT_MAJOR = 2
export const MIN_YEAR = 1874
export const MAX_PAGE = 500
export const DEFAULT_LIMIT = 20
export const MAX_LIMIT = 50

export type SearchOrder = "RELEVANCE" | "POPULARITY" | "YEAR" | "RATING" | "NUM_VOTE"
export type ReleaseFilter = "all" | "released" | "upcoming"
export type SearchTypeParam = "FILM" | "TV_SERIES" | "CARTOON" | "ANIME" | "ALL"

export interface SearchWarning {
  code: string
  message: string
  param?: string
}

export interface SearchIssue {
  code: string
  message: string
  param?: string
  value?: string
  expected?: string
}

export class SearchRequestError extends Error {
  status = 400
  code: string
  details: Record<string, unknown>

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.name = "SearchRequestError"
    this.code = code
    this.details = details
  }

  toBody(): Record<string, unknown> {
    return {
      status: "error",
      code: this.code,
      message: this.message,
      details: this.details,
    }
  }
}

export interface ResolvedStudio {
  id: string
  name: string
  slug: string
  companyId?: number
  networkId?: number
  isNetwork: boolean
}

export interface NormalizedSearchQuery {
  contractVersion: string
  /** Normalized transport text (may be a correction; see `correction`). */
  text: string
  /** Comparison key for the text. */
  textKey: string
  /** Text exactly as the client sent it, before any correction. */
  originalText: string
  typeParam?: SearchTypeParam
  branches: MediaBranch[]
  animeOnly: boolean
  cartoonOnly: boolean
  /** Explicit animation/anime genre widens FILM/TV_SERIES scopes. */
  allowAnimation: boolean
  /** Explicit anime genre widens the CARTOON scope. */
  allowAnimeInCartoon: boolean
  order: SearchOrder
  orderExplicit: boolean
  genreKeys: string[]
  genreParamByBranch: Partial<Record<MediaBranch, string>>
  genreUnsupportedBranches: Partial<Record<MediaBranch, string[]>>
  countryCodes: string[]
  studio?: ResolvedStudio
  ratingFrom?: number
  ratingTo?: number
  year?: number
  yearFrom?: number
  yearTo?: number
  minVotes: number
  release: ReleaseFilter
  page: number
  limit: number
  cursor?: SearchCursor
  includeUnknownMetadata: boolean
  isTitleSearch: boolean
  hasStructuredCriteria: boolean
  warnings: SearchWarning[]
  fingerprint: string
}

const TYPE_ALIASES: Record<string, { branches: MediaBranch[]; param: SearchTypeParam; anime?: boolean; cartoon?: boolean }> = {
  all: { branches: ["movie", "tv"], param: "ALL" },
  any: { branches: ["movie", "tv"], param: "ALL" },
  mixed: { branches: ["movie", "tv"], param: "ALL" },
  film: { branches: ["movie"], param: "FILM" },
  films: { branches: ["movie"], param: "FILM" },
  movie: { branches: ["movie"], param: "FILM" },
  movies: { branches: ["movie"], param: "FILM" },
  фильм: { branches: ["movie"], param: "FILM" },
  фильмы: { branches: ["movie"], param: "FILM" },
  tv: { branches: ["tv"], param: "TV_SERIES" },
  tv_series: { branches: ["tv"], param: "TV_SERIES" },
  tvseries: { branches: ["tv"], param: "TV_SERIES" },
  series: { branches: ["tv"], param: "TV_SERIES" },
  serial: { branches: ["tv"], param: "TV_SERIES" },
  сериал: { branches: ["tv"], param: "TV_SERIES" },
  сериалы: { branches: ["tv"], param: "TV_SERIES" },
  cartoon: { branches: ["movie", "tv"], param: "CARTOON", cartoon: true },
  cartoons: { branches: ["movie", "tv"], param: "CARTOON", cartoon: true },
  animation: { branches: ["movie", "tv"], param: "CARTOON", cartoon: true },
  animated: { branches: ["movie", "tv"], param: "CARTOON", cartoon: true },
  мультфильм: { branches: ["movie", "tv"], param: "CARTOON", cartoon: true },
  мультфильмы: { branches: ["movie", "tv"], param: "CARTOON", cartoon: true },
  мультик: { branches: ["movie", "tv"], param: "CARTOON", cartoon: true },
  anime: { branches: ["movie", "tv"], param: "ANIME", anime: true },
  аниме: { branches: ["movie", "tv"], param: "ANIME", anime: true },
}

const ORDER_ALIASES: Record<string, SearchOrder> = {
  relevance: "RELEVANCE",
  relevant: "RELEVANCE",
  релевантность: "RELEVANCE",
  default: "RELEVANCE",
  popularity: "POPULARITY",
  "popularity.desc": "POPULARITY",
  популярность: "POPULARITY",
  year: "YEAR",
  "primary_release_date.desc": "YEAR",
  "first_air_date.desc": "YEAR",
  год: "YEAR",
  rating: "RATING",
  "vote_average.desc": "RATING",
  рейтинг: "RATING",
  num_vote: "NUM_VOTE",
  "vote_count.desc": "NUM_VOTE",
  votes: "NUM_VOTE",
  голоса: "NUM_VOTE",
}

const RELEASE_ALIASES: Record<string, ReleaseFilter> = {
  all: "all",
  any: "all",
  released: "released",
  release: "released",
  out: "released",
  вышедшие: "released",
  upcoming: "upcoming",
  soon: "upcoming",
  анонсы: "upcoming",
  скоро: "upcoming",
}

function firstParam(raw: Record<string, string | undefined>, names: string[]): string | undefined {
  for (const name of names) {
    const value = raw[name]
    if (value !== undefined && String(value).trim() !== "") return String(value)
  }
  return undefined
}

function parseDecimal(raw: Record<string, string | undefined>, names: string[], warnings: SearchWarning[]): number | undefined {
  const value = firstParam(raw, names)
  if (value === undefined) return undefined
  const trimmed = value.trim()
  const normalized = trimmed.replace(",", ".")
  if (!/^-?\d+(\.\d+)?$/.test(normalized)) {
    throw new SearchRequestError("invalid_parameter", `Параметр «${names[0]}» должен быть числом, получено «${value}».`, {
      param: names[0],
      value,
      expected: "number 0..10",
    })
  }
  if (normalized !== trimmed) {
    warnings.push({ code: "decimal_comma_accepted", message: `Запятая в «${names[0]}» принята как десятичный разделитель.`, param: names[0] })
  }
  return Number(normalized)
}

function parseInteger(raw: Record<string, string | undefined>, names: string[], warnings: SearchWarning[]): number | undefined {
  const value = firstParam(raw, names)
  if (value === undefined) return undefined
  const trimmed = value.trim()
  if (!/^-?\d+$/.test(trimmed)) {
    throw new SearchRequestError("invalid_parameter", `Параметр «${names[0]}» должен быть целым числом, получено «${value}».`, {
      param: names[0],
      value,
      expected: "integer",
    })
  }
  void warnings
  return Number(trimmed)
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function resolveType(rawType: string | undefined): { branches: MediaBranch[]; param?: SearchTypeParam; anime: boolean; cartoon: boolean } {
  if (!rawType) return { branches: ["movie", "tv"], anime: false, cartoon: false }
  const entry = TYPE_ALIASES[rawType.trim().toLowerCase()]
  if (!entry) {
    throw new SearchRequestError(
      "unknown_type",
      `Неизвестный тип «${rawType}». Поддерживаются: FILM, TV_SERIES, CARTOON, ANIME, ALL.`,
      { param: "type", value: rawType, allowed: ["FILM", "TV_SERIES", "CARTOON", "ANIME", "ALL"] },
    )
  }
  return { branches: [...entry.branches], param: entry.param, anime: Boolean(entry.anime), cartoon: Boolean(entry.cartoon) }
}

function resolveOrder(rawOrder: string | undefined): { order: SearchOrder; explicit: boolean } {
  if (!rawOrder) return { order: "RELEVANCE", explicit: false }
  const key = rawOrder.trim().toLowerCase()
  const order = ORDER_ALIASES[key]
  if (!order) {
    throw new SearchRequestError(
      "unknown_order",
      `Неизвестный порядок сортировки «${rawOrder}». Поддерживаются: RELEVANCE, POPULARITY, YEAR, RATING, NUM_VOTE.`,
      { param: "order", value: rawOrder, allowed: ["RELEVANCE", "POPULARITY", "YEAR", "RATING", "NUM_VOTE"] },
    )
  }
  return { order, explicit: true }
}

function resolveStudio(raw: string | undefined): ResolvedStudio | undefined {
  if (!raw) return undefined
  const token = raw.trim()
  if (!token) return undefined
  const normalized = searchKey(token)

  const known = config.studios.find(
    (studio) =>
      searchKey(studio.id) === normalized ||
      searchKey(studio.slug) === normalized ||
      searchKey(studio.name) === normalized ||
      String(studio.tmdbCompanyId ?? "") === token ||
      String(studio.tmdbNetworkId ?? "") === token,
  )
  if (known) {
    return {
      id: known.id,
      name: known.name,
      slug: known.slug,
      companyId: known.tmdbCompanyId ?? undefined,
      networkId: known.tmdbNetworkId ?? undefined,
      isNetwork: known.isNetwork,
    }
  }

  const explicitCompany = token.match(/^company:(\d+)$/i)
  if (explicitCompany) {
    const companyId = Number(explicitCompany[1])
    return { id: `company_${companyId}`, name: `Company ${companyId}`, slug: `company-${companyId}`, companyId, isNetwork: false }
  }
  const explicitNetwork = token.match(/^network:(\d+)$/i)
  if (explicitNetwork) {
    const networkId = Number(explicitNetwork[1])
    return { id: `network_${networkId}`, name: `Network ${networkId}`, slug: `network-${networkId}`, networkId, isNetwork: true }
  }
  if (/^\d+$/.test(token)) {
    const companyId = Number(token)
    return { id: `company_${companyId}`, name: `Company ${companyId}`, slug: `company-${companyId}`, companyId, isNetwork: false }
  }

  throw new SearchRequestError(
    "unknown_studio",
    `Студия «${token}» не поддерживается. Используйте известный слаг (${config.studios.map((s) => s.slug).join(", ")}) или company:<id>/network:<id>.`,
    { param: "studio", value: token, allowed: config.studios.map((s) => s.slug) },
  )
}

function parseGenres(rawGenres: string | undefined): { keys: string[]; anime: boolean } {
  if (!rawGenres) return { keys: [], anime: false }
  const keys: string[] = []
  let anime = false
  for (const token of rawGenres.split(/[,|]/).map((part) => part.trim()).filter(Boolean)) {
    const resolved = resolveGenreToken(token)
    if (resolved.anime) anime = true
    if (resolved.key) {
      if (!keys.includes(resolved.key)) keys.push(resolved.key)
      continue
    }
    if (resolved.numeric) {
      // Numeric ids are accepted only when they map to a known genre.
      const key = resolveNumericGenre(resolved.numeric)
      if (!key || !GENRE_KEYS.includes(key)) {
        throw new SearchRequestError("unknown_genre", `Неизвестный жанр «${token}».`, {
          param: "genres",
          value: token,
          allowed: GENRE_KEYS,
        })
      }
      if (!keys.includes(key)) keys.push(key)
      continue
    }
    throw new SearchRequestError("unknown_genre", `Неизвестный жанр «${token}».`, {
      param: "genres",
      value: token,
      allowed: GENRE_KEYS,
    })
  }
  return { keys, anime }
}

function parseCountries(rawCountries: string | undefined): string[] {
  if (!rawCountries) return []
  const codes: string[] = []
  const unknown: string[] = []
  for (const token of rawCountries.split(/[,|]/).map((part) => part.trim()).filter(Boolean)) {
    const code = resolveCountryToken(token)
    if (!code) {
      unknown.push(token)
      continue
    }
    if (!codes.includes(code)) codes.push(code)
  }
  if (unknown.length > 0) {
    throw new SearchRequestError("unknown_country", `Неизвестная страна: ${unknown.join(", ")}. Используйте ISO-код или русское название.`, {
      param: "countries",
      value: unknown.join(","),
    })
  }
  return codes
}

export interface ParseOptions {
  /** Current year used for range validation (tests pin it). */
  now?: Date
}

export function parseSearchRequest(
  raw: Record<string, string | undefined>,
  options: ParseOptions = {},
): NormalizedSearchQuery {
  const warnings: SearchWarning[] = []
  const now = options.now || new Date()
  const currentYear = now.getUTCFullYear()

  const rawQuery = firstParam(raw, ["query", "q", "text"]) ?? ""
  const originalText = rawQuery
  const normalizedFull = normalizeText(rawQuery, MAX_QUERY_LENGTH * 4)
  if (normalizedFull.length > MAX_QUERY_LENGTH) {
    warnings.push({
      code: "query_truncated",
      message: `Поисковый запрос обрезан до ${MAX_QUERY_LENGTH} символов.`,
      param: "query",
    })
  }
  const text = normalizedFull.slice(0, MAX_QUERY_LENGTH).trim()
  const textKey = searchKey(text)

  const type = resolveType(firstParam(raw, ["type", "mediaType"]))
  const branches: MediaBranch[] = [...type.branches]
  const { order, explicit: orderExplicit } = resolveOrder(firstParam(raw, ["order", "sort", "sortBy"]))

  const parsedGenres = parseGenres(firstParam(raw, ["genres", "genre"]))
  const genreKeys = parsedGenres.keys
  const animeOnly = Boolean(type.anime) || parsedGenres.anime
  const cartoonOnly = Boolean(type.cartoon) && !animeOnly

  const countryCodes = parseCountries(firstParam(raw, ["countries", "country"]))
  const studio = resolveStudio(firstParam(raw, ["studio"]))

  const ratingFromRaw = parseDecimal(raw, ["ratingFrom", "rating_from", "ratingGte"], warnings)
  const ratingToRaw = parseDecimal(raw, ["ratingTo", "rating_to", "ratingLte"], warnings)
  for (const [param, value] of [["ratingFrom", ratingFromRaw], ["ratingTo", ratingToRaw]] as const) {
    if (value !== undefined && (value < 0 || value > 10)) {
      throw new SearchRequestError("invalid_parameter", `Параметр «${param}» должен быть в диапазоне 0..10.`, {
        param,
        value: String(value),
        expected: "0..10",
      })
    }
  }

  const year = parseInteger(raw, ["year"], warnings)
  let yearFrom = parseInteger(raw, ["yearFrom", "year_from"], warnings)
  let yearTo = parseInteger(raw, ["yearTo", "year_to"], warnings)
  for (const [param, value] of [["year", year], ["yearFrom", yearFrom], ["yearTo", yearTo]] as const) {
    if (value !== undefined && (value < MIN_YEAR || value > currentYear + 10)) {
      throw new SearchRequestError(
        "invalid_parameter",
        `Параметр «${param}» должен быть в диапазоне ${MIN_YEAR}..${currentYear + 10}.`,
        { param, value: String(value), expected: `${MIN_YEAR}..${currentYear + 10}` },
      )
    }
  }
  if (yearFrom !== undefined && yearTo !== undefined && yearFrom > yearTo) {
    ;[yearFrom, yearTo] = [yearTo, yearFrom]
    warnings.push({ code: "range_crossed_corrected", message: "Границы года были переставлены: from больше to.", param: "yearFrom" })
  }
  if (ratingFromRaw !== undefined && ratingToRaw !== undefined && ratingFromRaw > ratingToRaw) {
    warnings.push({ code: "range_crossed_corrected", message: "Границы рейтинга были переставлены: from больше to.", param: "ratingFrom" })
  }
  const ratingFrom = ratingToRaw !== undefined && ratingFromRaw !== undefined ? Math.min(ratingFromRaw, ratingToRaw) : ratingFromRaw
  const ratingTo = ratingToRaw !== undefined && ratingFromRaw !== undefined ? Math.max(ratingFromRaw, ratingToRaw) : ratingToRaw

  const minVotesRaw = parseInteger(raw, ["minVotes", "min_votes", "voteCountFrom"], warnings)
  if (minVotesRaw !== undefined && (minVotesRaw < 0 || minVotesRaw > 1_000_000)) {
    throw new SearchRequestError("invalid_parameter", "Параметр «minVotes» должен быть в диапазоне 0..1000000.", {
      param: "minVotes",
      value: String(minVotesRaw),
      expected: "0..1000000",
    })
  }

  const releaseRaw = firstParam(raw, ["release", "releaseStatus", "released"])
  let release: ReleaseFilter = "all"
  if (releaseRaw) {
    const mapped = RELEASE_ALIASES[releaseRaw.trim().toLowerCase()]
    if (!mapped) {
      throw new SearchRequestError(
        "invalid_parameter",
        `Неизвестное состояние релиза «${releaseRaw}». Поддерживаются: all, released, upcoming.`,
        { param: "release", value: releaseRaw, expected: "all|released|upcoming" },
      )
    }
    release = mapped
  }

  const pageRaw = parseInteger(raw, ["page"], warnings)
  let page = pageRaw === undefined ? 1 : pageRaw
  if (page < 1) {
    throw new SearchRequestError("invalid_parameter", "Параметр «page» должен быть >= 1.", { param: "page", value: String(page) })
  }
  if (page > MAX_PAGE) {
    page = MAX_PAGE
    warnings.push({ code: "page_clamped", message: `Страница ограничена ${MAX_PAGE}.`, param: "page" })
  }

  const limitRaw = parseInteger(raw, ["limit", "perPage", "pageSize"], warnings)
  const limit = limitRaw === undefined ? DEFAULT_LIMIT : clampNumber(limitRaw, 1, MAX_LIMIT)

  const includeUnknownRaw = firstParam(raw, ["includeUnknownMetadata", "unknownMetadata", "unknown"])
  const includeUnknownMetadata = includeUnknownRaw ? ["1", "true", "yes", "on"].includes(includeUnknownRaw.toLowerCase()) : false

  const isTitleSearch = text.length > 0

  // Studio + text has no honest server implementation (search cards carry no
  // production company, and guessing is worse than an explicit error).
  if (studio && isTitleSearch) {
    throw new SearchRequestError(
      "unsupported_filter_combination",
      "Поиск по названию внутри студии сервером не поддерживается: откройте подборку студии отдельно.",
      { param: "studio", conflict: "query", alternatives: ["отправить запрос без query", "отправить запрос без studio"] },
    )
  }
  // Global ordering of a post-filtered relevance search cannot be honest.
  if (isTitleSearch && orderExplicit && order !== "RELEVANCE") {
    throw new SearchRequestError(
      "unsupported_filter_combination",
      `Сортировка ${order} для поиска по названию сервером не поддерживается: сохраняется релевантность каталога, сортируйте загруженные результаты на клиенте.`,
      { param: "order", conflict: "query", alternatives: ["order=RELEVANCE", "сортировать на клиенте"] },
    )
  }

  // A network can only be queried on the TV branch.
  if (studio?.isNetwork && !studio.companyId) {
    const onlyTv = branches.filter((branch) => branch === "tv")
    if (onlyTv.length !== branches.length) {
      branches.length = 0
      branches.push("tv")
      warnings.push({
        code: "studio_network_tv_only",
        message: "Сетевые студии доступны только для сериалов; тип ограничен TV_SERIES.",
        param: "type",
      })
    }
  }

  // The client's type semantics: FILM/TV are live-action scopes, CARTOON excludes
  // anime, ANIME requires animation. Contradictions are rejected, not ignored.
  // An explicitly selected animation/anime genre wins over the implicit scope of
  // FILM/TV_SERIES/CARTOON (which excludes animation/anime). Older clients send
  // exactly this combination, so it is widened with a warning instead of a 400.
  const allowAnimation = genreKeys.includes("animation") || genreKeys.includes("anime")
  const allowAnimeInCartoon = genreKeys.includes("anime")
  if ((type.param === "FILM" || type.param === "TV_SERIES") && allowAnimation) {
    warnings.push({
      code: "type_scope_widened_animation",
      message: `Тип ${type.param} обычно исключает анимацию, но выбран жанр анимации: анимация включена в выдачу.`,
      param: "genres",
    })
  }
  if (type.param === "CARTOON" && allowAnimeInCartoon) {
    warnings.push({
      code: "type_scope_widened_anime",
      message: "Тип CARTOON обычно исключает аниме, но выбран жанр «аниме»: аниме включено в выдачу.",
      param: "genres",
    })
  }

  const genreParamByBranch: Partial<Record<MediaBranch, string>> = {}
  const genreUnsupportedBranches: Partial<Record<MediaBranch, string[]>> = {}
  for (const branch of branches) {
    const built = buildGenreParam(genreKeys, branch)
    if (built.value) genreParamByBranch[branch] = built.value
    if (built.unsupported.length > 0) genreUnsupportedBranches[branch] = built.unsupported
  }

  // A branch that cannot honour *all* selected genres is dropped from the scope
  // instead of quietly returning results that ignore one of them.
  if (genreKeys.length > 0) {
    const applicable = branches.filter((branch) => (genreUnsupportedBranches[branch] || []).length === 0)
    if (applicable.length === 0) {
      throw new SearchRequestError(
        "genre_scope_empty",
        "Выбранные жанры не поддерживаются ни для одного из выбранных типов.",
        { param: "genres", value: genreKeys.join(","), branches },
      )
    }
    if (applicable.length !== branches.length) {
      const dropped = branches.filter((branch) => !applicable.includes(branch))
      branches.length = 0
      branches.push(...applicable)
      warnings.push({
        code: "genre_scope_reduced",
        message: `Жанры не поддерживаются для ветки ${dropped.join(", ")}: ветка исключена из выдачи.`,
        param: "genres",
      })
    }
  }

  const hasStructuredCriteria =
    Boolean(type.param) ||
    orderExplicit ||
    genreKeys.length > 0 ||
    countryCodes.length > 0 ||
    Boolean(studio) ||
    ratingFrom !== undefined ||
    ratingTo !== undefined ||
    year !== undefined ||
    yearFrom !== undefined ||
    yearTo !== undefined ||
    (minVotesRaw !== undefined && minVotesRaw > 0) ||
    release !== "all"

  const cursorRaw = firstParam(raw, ["cursor"])
  let cursor: SearchCursor | undefined
  if (cursorRaw) {
    const decoded = decodeCursor(cursorRaw)
    if (!decoded) {
      throw new SearchRequestError("cursor_invalid", "Курсор пагинации повреждён или устарел.", { param: "cursor" })
    }
    if (isTitleSearch) {
      throw new SearchRequestError("cursor_not_supported", "Курсор поддерживается только для подбора по фильтрам.", { param: "cursor" })
    }
    cursor = decoded
  }

  const criteriaFingerprint = fingerprint(
    [
      SEARCH_CONTRACT_VERSION,
      textKey,
      type.param || "ALL",
      order,
      genreKeys.slice().sort().join(","),
      countryCodes.slice().sort().join(","),
      studio ? `${studio.id}` : "",
      ratingFrom ?? "",
      ratingTo ?? "",
      year ?? "",
      yearFrom ?? "",
      yearTo ?? "",
      minVotesRaw ?? 0,
      release,
      includeUnknownMetadata ? "unknown" : "",
    ].join("|"),
  )

  if (cursor) {
    if (cursor.q !== criteriaFingerprint) {
      throw new SearchRequestError("cursor_mismatch", "Курсор относится к другим фильтрам. Начните поиск заново.", {
        param: "cursor",
      })
    }
    page = cursor.page
  }

  if (branches.length === 0) {
    // Only reachable when all requested branches are impossible for the filters.
    throw new SearchRequestError("empty_scope", "Выбранные фильтры не применимы ни к фильмам, ни к сериалам.", { param: "type" })
  }

  return {
    contractVersion: SEARCH_CONTRACT_VERSION,
    text,
    textKey,
    originalText,
    typeParam: type.param,
    branches,
    animeOnly,
    cartoonOnly,
    allowAnimation,
    allowAnimeInCartoon,
    order,
    orderExplicit,
    genreKeys,
    genreParamByBranch,
    genreUnsupportedBranches,
    countryCodes,
    studio,
    ratingFrom,
    ratingTo,
    year,
    yearFrom,
    yearTo,
    minVotes: minVotesRaw ?? 0,
    release,
    page,
    limit,
    cursor,
    includeUnknownMetadata,
    isTitleSearch,
    hasStructuredCriteria,
    warnings,
    fingerprint: criteriaFingerprint,
  }
}

/** Public echo of the applied filters, safe to expose to clients. */
export function describeAppliedFilters(query: NormalizedSearchQuery): Record<string, unknown> {
  return {
    type: query.typeParam || "ALL",
    branches: query.branches,
    order: query.order,
    query: query.text || null,
    genres: query.genreKeys,
    countries: query.countryCodes,
    studio: query.studio ? { id: query.studio.id, name: query.studio.name, isNetwork: query.studio.isNetwork } : null,
    ratingFrom: query.ratingFrom ?? null,
    ratingTo: query.ratingTo ?? null,
    year: query.year ?? null,
    yearFrom: query.yearFrom ?? null,
    yearTo: query.yearTo ?? null,
    minVotes: query.minVotes,
    release: query.release,
    includeUnknownMetadata: query.includeUnknownMetadata,
  }
}

export function nextCursorFor(query: NormalizedSearchQuery, nextPage: number): string | undefined {
  if (nextPage > MAX_PAGE) return undefined
  return encodeCursor({ v: 1, q: query.fingerprint, page: nextPage })
}
