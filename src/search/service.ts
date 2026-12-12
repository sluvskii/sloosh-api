import { tmdbFetch, tmdbFetchCached, mapRawMovie, mapRawTv, TmdbHttpError } from "../services/tmdb"
import { fetchRemoteOverridesIfNeeded } from "../services/overrides"
import type { MediaDto } from "../types/models"
import {
  MAX_PAGE,
  SEARCH_CONTRACT_VERSION,
  SearchRequestError,
  describeAppliedFilters,
  nextCursorFor,
  parseSearchRequest,
  type NormalizedSearchQuery,
  type SearchOrder,
  type SearchWarning,
} from "./contract"
import {
  recordCacheHit,
  recordCacheMiss,
  recordCacheStore,
  searchCache,
  searchCacheKey,
  suggestionCache,
  suggestionCacheKey,
  SEARCH_CACHE_TTL,
  ttlForResultCount,
} from "./cache"
import { correctionCandidates, suggestedCorrections, MAX_CORRECTIONS, type CorrectionKind } from "./correction"
import { dedupeByIdentity, mergeBranches, pageSlice, totalPagesFor, typedIdentity } from "./merge"
import { discoverContradiction, evaluateTitleItem, withEnrichedMetadata } from "./filter"
import type { MediaBranch } from "./genres"
import {
  MAX_MERGE_DEPTH,
  fetchUpstreamPage,
  fetchUpstreamPages,
  planDiscoverBranch,
  planTitleSearch,
  type BranchPlan,
} from "./upstream"
import { dictionarySuggestions, rememberTitles, fuzzyTitleCandidates } from "./vocabulary"
import { normalizeText, searchKey } from "./text"

/**
 * Catalog search orchestration.
 *
 * The route layer stays thin: it maps this execution result to HTTP, including
 * status codes and Cache-Control. Everything that decides *content* lives here so
 * it can be exercised without HTTP, Firebase or a live catalog.
 */

const MAX_ENRICHMENT = 8
const MAX_CORRECTION_ATTEMPTS = MAX_CORRECTIONS

export interface QueryCorrectionEcho {
  from: string
  to: string
  kind: CorrectionKind
  confidence: "high" | "medium"
  reason: string
}

export interface SearchQueryEcho {
  raw: string
  resolved: string | null
  corrected: boolean
  correction?: QueryCorrectionEcho
}

export type SortScope = "upstream_relevance" | "single_branch" | "global_prefix" | "window"

export interface SearchMeta {
  contractVersion: string
  source: "title" | "discover" | "mixed_discover" | "empty"
  branches: MediaBranch[]
  order: SearchOrder
  globalSort: boolean
  sortScope: SortScope
  mergeDepth?: number
  duplicatesRemoved: number
  filteredOut: Record<string, number>
  enriched: number
  insufficientMetadata: number
  upstreamTotalResults?: number
  upstreamTotalPages?: number
  upstreamPagesFetched?: number
  correctionAttempts?: number
  disclosures: string[]
  cacheHit: boolean
  ttlSeconds: number
}

export interface SearchResponseData {
  results: MediaDto[]
  items: MediaDto[]
  page: number
  total_pages: number
  pages: number
  total_results: number
  total: number
  nextCursor?: string
  query: SearchQueryEcho
  applied: Record<string, unknown>
  ignored: Array<{ param: string; reason: string }>
  warnings: SearchWarning[]
  meta: SearchMeta
}

export interface SearchExecution {
  status: number
  data?: SearchResponseData
  error?: Record<string, unknown>
  cache: "hit" | "miss" | "bypass"
  ttlMs?: number
  headers: Record<string, string>
}

export interface ExecutionContext {
  now?: Date
  signal?: AbortSignal
}

function echoQuery(query: NormalizedSearchQuery, correction?: QueryCorrectionEcho): SearchQueryEcho {
  return {
    raw: query.originalText,
    resolved: correction ? correction.to : query.text || null,
    corrected: Boolean(correction),
    ...(correction ? { correction } : {}),
  }
}

function emptyExecution(query: NormalizedSearchQuery, options: { status?: number; reason: string; cache?: "hit" | "miss" | "bypass" }): SearchExecution {
  const data: SearchResponseData = {
    results: [],
    items: [],
    page: query.page,
    total_pages: 1,
    pages: 1,
    total_results: 0,
    total: 0,
    query: echoQuery(query),
    applied: describeAppliedFilters(query),
    ignored: [],
    warnings: query.warnings,
    meta: {
      contractVersion: SEARCH_CONTRACT_VERSION,
      source: "empty",
      branches: query.branches,
      order: query.order,
      globalSort: false,
      sortScope: "upstream_relevance",
      duplicatesRemoved: 0,
      filteredOut: {},
      enriched: 0,
      insufficientMetadata: 0,
      disclosures: [options.reason],
      cacheHit: options.cache === "hit",
      ttlSeconds: Math.round(SEARCH_CACHE_TTL.emptyMs / 1000),
    },
  }
  return {
    status: options.status ?? 200,
    data,
    cache: options.cache ?? "miss",
    ttlMs: SEARCH_CACHE_TTL.emptyMs,
    headers: baseHeaders(),
  }
}

function baseHeaders(): Record<string, string> {
  return { "X-Search-Contract": SEARCH_CONTRACT_VERSION }
}

function toSearchError(err: unknown): SearchExecution {
  const aborted = (err as any)?.name === "AbortError" || (err as any)?.name === "TimeoutError"
  const status = err instanceof TmdbHttpError ? 502 : aborted ? 504 : 502
  const code = aborted ? "upstream_timeout" : "upstream_error"
  // Never leak raw upstream provider names ("TMDB") or internal paths in user-facing responses.
  const message = aborted
    ? "Каталог не ответил вовремя. Это не пустой результат — повторите запрос."
    : "Каталог временно недоступен. Это не пустой результат — повторите запрос."
  return {
    status,
    error: { status: "error", code, message },
    cache: "bypass",
    headers: { ...baseHeaders(), "Cache-Control": "no-store" },
  }
}

async function fetchDetailsForCard(item: MediaDto, signal?: AbortSignal): Promise<MediaDto | undefined> {
  try {
    const endpoint = item.type === "tv" ? `/tv/${item.id}` : `/movie/${item.id}`
    const data = await tmdbFetchCached<any>(endpoint, {}, 1000 * 60 * 60 * 12, signal ? { signal } : undefined)
    return item.type === "tv" ? mapRawTv(data) : mapRawMovie(data)
  } catch {
    return undefined
  }
}

interface TitleSearchOutcome {
  results: MediaDto[]
  filteredOut: Record<string, number>
  enriched: number
  insufficientMetadata: number
  duplicatesRemoved: number
  upstreamTotalResults: number
  upstreamTotalPages: number
  correction?: QueryCorrectionEcho
  correctionAttempts: number
}

interface CorrectionAttempt {
  query: NormalizedSearchQuery
  plan: BranchPlan
  items: MediaDto[]
  correction: QueryCorrectionEcho
}

function bump(map: Record<string, number>, key: string): void {
  map[key] = (map[key] || 0) + 1
}

async function runTitleSearch(query: NormalizedSearchQuery, context: ExecutionContext): Promise<TitleSearchOutcome> {
  const plan = planTitleSearch(query, query.page)
  const upstream = await fetchUpstreamPage(plan, { signal: context.signal })
  const { items: unique, duplicates } = dedupeByIdentity(upstream.items)

  const filteredOut: Record<string, number> = {}
  let enriched = 0
  let insufficientMetadata = 0
  const now = context.now || new Date()

  // First pass: decide which cards could match if their metadata were complete.
  const evaluated = unique.map((item) => ({ item, evaluation: evaluateTitleItem(item, query, now) }))
  const needsEnrichment = evaluated.filter((entry) => !entry.evaluation.mismatch && entry.evaluation.missing.length > 0)

  const enrichedCards = new Map<string, MediaDto>()
  if (needsEnrichment.length > 0) {
    const batch = needsEnrichment.slice(0, MAX_ENRICHMENT)
    const details = await Promise.all(batch.map((entry) => fetchDetailsForCard(entry.item, context.signal)))
    batch.forEach((entry, index) => {
      const detail = details[index]
      if (!detail) return
      enrichedCards.set(typedIdentity(entry.item), withEnrichedMetadata(entry.item, detail))
      enriched++
    })
  }

  const accepted: MediaDto[] = []
  for (const entry of evaluated) {
    const card = enrichedCards.get(typedIdentity(entry.item)) || entry.item
    const evaluation = enrichedCards.has(typedIdentity(entry.item))
      ? evaluateTitleItem(card, query, now)
      : entry.evaluation
    if (evaluation.ok) {
      accepted.push(
        query.hasStructuredCriteria
          ? { ...card, metadata: enrichedCards.has(typedIdentity(card)) ? "partial" : "complete" }
          : card,
      )
      continue
    }
    if (evaluation.mismatch) {
      bump(filteredOut, evaluation.mismatch.dimension)
      continue
    }
    if (query.includeUnknownMetadata) {
      // Explicit opt-in: the item is kept but marked so the client can decide.
      accepted.push({ ...card, metadata: "insufficient" })
      continue
    }
    insufficientMetadata++
    bump(filteredOut, `unknown_${evaluation.missing[0]}`)
  }

  rememberTitles(accepted)

  let correction: QueryCorrectionEcho | undefined
  let correctionAttempts = 0
  let results = accepted

  const canCorrect =
    results.length === 0 &&
    upstream.totalResults === 0 &&
    !query.hasStructuredCriteria &&
    query.page === 1 &&
    query.textKey.length >= 3

  if (canCorrect) {
    const attempts = await tryCorrections(query, context)
    correctionAttempts = attempts.length
    const hit = attempts.find((attempt) => attempt.items.length > 0)
    if (hit) {
      correction = hit.correction
      results = hit.items
      rememberTitles(results)
    }
  }

  return {
    results,
    filteredOut,
    enriched,
    insufficientMetadata,
    duplicatesRemoved: duplicates,
    upstreamTotalResults: upstream.totalResults,
    upstreamTotalPages: upstream.totalPages,
    correction,
    correctionAttempts,
  }
}

async function tryCorrections(query: NormalizedSearchQuery, context: ExecutionContext): Promise<CorrectionAttempt[]> {
  const candidates = correctionCandidates(query.text).slice(0, MAX_CORRECTION_ATTEMPTS)
  const attempts: CorrectionAttempt[] = []
  for (const candidate of candidates) {
    const candidateQuery: NormalizedSearchQuery = {
      ...query,
      text: candidate.query,
      textKey: searchKey(candidate.query),
      page: 1,
      // Corrections are only for the plain query; keep the filter fingerprint but
      // never paginate through a guessed query.
    }
    try {
      const plan = planTitleSearch(candidateQuery, 1)
      const upstream = await fetchUpstreamPage(plan, { signal: context.signal })
      const { items } = dedupeByIdentity(upstream.items)
      attempts.push({
        query: candidateQuery,
        plan,
        items,
        correction: {
          from: query.text,
          to: candidate.query,
          kind: candidate.kind,
          confidence: candidate.confidence,
          reason: candidate.reason,
        },
      })
      if (items.length > 0) break
    } catch {
      // A failing alternate must not mask the original (successful, empty) answer.
      break
    }
  }
  return attempts
}

function envelopeForTitleSearch(
  query: NormalizedSearchQuery,
  outcome: TitleSearchOutcome,
  cache: "hit" | "miss",
): SearchResponseData {
  const page = query.page
  const totalPages = outcome.upstreamTotalPages
  return {
    results: outcome.results,
    items: outcome.results,
    page,
    total_pages: totalPages,
    pages: totalPages,
    total_results: query.hasStructuredCriteria ? outcome.results.length : outcome.upstreamTotalResults,
    total: query.hasStructuredCriteria ? outcome.results.length : outcome.upstreamTotalResults,
    query: echoQuery(query, outcome.correction),
    applied: describeAppliedFilters(query),
    ignored: [],
    warnings: query.warnings,
    meta: {
      contractVersion: SEARCH_CONTRACT_VERSION,
      source: "title",
      branches: query.branches,
      order: query.order,
      globalSort: false,
      sortScope: "upstream_relevance",
      duplicatesRemoved: outcome.duplicatesRemoved,
      filteredOut: outcome.filteredOut,
      enriched: outcome.enriched,
      insufficientMetadata: outcome.insufficientMetadata,
      upstreamTotalResults: outcome.upstreamTotalResults,
      upstreamTotalPages: outcome.upstreamTotalPages,
      correctionAttempts: outcome.correctionAttempts,
      disclosures: ["upstream_relevance_order", ...(query.hasStructuredCriteria ? ["filters_applied_after_upstream_search"] : [])],
      cacheHit: cache === "hit",
      ttlSeconds: Math.round(ttlForResultCount(outcome.results.length) / 1000),
    },
  }
}

interface DiscoverOutcome {
  results: MediaDto[]
  page: number
  totalPages: number
  totalResults: number
  duplicatesRemoved: number
  filteredOut: Record<string, number>
  sortScope: SortScope
  globalSort: boolean
  mergeDepth?: number
  upstreamPagesFetched: number
  source: "discover" | "mixed_discover"
  disclosures: string[]
}

async function runDiscover(query: NormalizedSearchQuery, context: ExecutionContext): Promise<DiscoverOutcome> {
  const plans = query.branches.map((branch) => planDiscoverBranch(query, branch, query.page, context.now))
  const disclosures = Array.from(new Set(plans.flatMap((plan) => plan.disclosures)))
  const filteredOut: Record<string, number> = {}

  if (plans.length === 1) {
    const upstream = await fetchUpstreamPage(plans[0], { signal: context.signal })
    const { items: unique, duplicates } = dedupeByIdentity(upstream.items)
    const results: MediaDto[] = []
    for (const item of unique) {
      const contradiction = discoverContradiction(item, query)
      if (contradiction) {
        bump(filteredOut, contradiction)
        continue
      }
      results.push(item)
    }
    rememberTitles(results)
    return {
      results,
      page: query.page,
      totalPages: upstream.totalPages,
      totalResults: upstream.totalResults,
      duplicatesRemoved: duplicates,
      filteredOut,
      sortScope: "single_branch",
      globalSort: true,
      upstreamPagesFetched: 1,
      source: "discover",
      disclosures,
    }
  }

  // Mixed scope: merge the two sorted branches into one total order.
  const globalPrefix = query.page <= MAX_MERGE_DEPTH
  const depth = globalPrefix ? query.page : 1
  const branchPages = await Promise.all(
    plans.map((plan) =>
      globalPrefix
        ? fetchUpstreamPages(plan, depth, { signal: context.signal })
        : fetchUpstreamPage({ ...plan, params: { ...plan.params, page: String(query.page) } }, { signal: context.signal }).then((page) => ({
            pages: [page],
            requested: [query.page],
          })),
    ),
  )

  const branchItems = branchPages.map((result) => result.pages.flatMap((page) => page.items))
  const merged = mergeBranches(branchItems, query.order)
  const results: MediaDto[] = []
  for (const item of merged.items) {
    const contradiction = discoverContradiction(item, query)
    if (contradiction) {
      bump(filteredOut, contradiction)
      continue
    }
    results.push(item)
  }

  const lastPageOfBranch = branchPages.map((result) => result.pages[result.pages.length - 1])
  const upstreamTotalResults = lastPageOfBranch.reduce((sum, page) => sum + (page?.totalResults || 0), 0)
  const upstreamTotalPages = Math.max(0, ...lastPageOfBranch.map((page) => page?.totalPages || 1))
  const upstreamPagesFetched = branchPages.reduce((sum, result) => sum + result.requested.length, 0)

  let pageResults: MediaDto[]
  let offset: number
  if (globalPrefix) {
    const sliced = pageSlice(results, query.page, query.limit)
    pageResults = sliced.slice
    offset = sliced.offset
  } else {
    pageResults = results.slice(0, query.limit)
    offset = (query.page - 1) * query.limit
  }
  rememberTitles(pageResults)

  const totalPages = Math.max(
    1,
    Math.min(
      MAX_PAGE,
      Math.min(upstreamTotalPages || 1, totalPagesFor(upstreamTotalResults, query.limit)),
    ),
  )

  return {
    results: pageResults,
    page: query.page,
    totalPages,
    totalResults: upstreamTotalResults,
    duplicatesRemoved: merged.duplicates,
    filteredOut,
    sortScope: globalPrefix ? "global_prefix" : "window",
    globalSort: globalPrefix,
    mergeDepth: globalPrefix ? depth : undefined,
    upstreamPagesFetched,
    source: "mixed_discover",
    disclosures: globalPrefix ? [...disclosures, "global_sort_loaded_prefix"] : [...disclosures, "window_sort_beyond_merge_depth"],
  }
}

function envelopeForDiscover(query: NormalizedSearchQuery, outcome: DiscoverOutcome, cache: "hit" | "miss"): SearchResponseData {
  const nextPage = query.page + 1
  return {
    results: outcome.results,
    items: outcome.results,
    page: outcome.page,
    total_pages: outcome.totalPages,
    pages: outcome.totalPages,
    total_results: outcome.totalResults,
    total: outcome.totalResults,
    nextCursor: nextPage <= Math.min(outcome.totalPages, MAX_PAGE) ? nextCursorFor(query, nextPage) : undefined,
    query: echoQuery(query),
    applied: describeAppliedFilters(query),
    ignored: [],
    warnings: query.warnings,
    meta: {
      contractVersion: SEARCH_CONTRACT_VERSION,
      source: outcome.source,
      branches: query.branches,
      order: query.order,
      globalSort: outcome.globalSort,
      sortScope: outcome.sortScope,
      mergeDepth: outcome.mergeDepth,
      duplicatesRemoved: outcome.duplicatesRemoved,
      filteredOut: outcome.filteredOut,
      enriched: 0,
      insufficientMetadata: 0,
      upstreamTotalResults: outcome.totalResults,
      upstreamTotalPages: outcome.totalPages,
      upstreamPagesFetched: outcome.upstreamPagesFetched,
      disclosures: outcome.disclosures,
      cacheHit: cache === "hit",
      ttlSeconds: Math.round(ttlForResultCount(outcome.results.length) / 1000),
    },
  }
}

const inFlightSearches = new Map<string, Promise<SearchExecution>>()
const inFlightSuggestions = new Map<string, Promise<SuggestionExecution>>()

export async function executeSearch(raw: Record<string, string | undefined>, context: ExecutionContext = {}): Promise<SearchExecution> {
  let query: NormalizedSearchQuery
  try {
    query = parseSearchRequest(raw, { now: context.now })
  } catch (err) {
    if (err instanceof SearchRequestError) {
      return {
        status: err.status,
        error: err.toBody(),
        cache: "bypass",
        headers: { ...baseHeaders(), "Cache-Control": "no-store" },
      }
    }
    throw err
  }

  if (!query.text && !query.hasStructuredCriteria) {
    return emptyExecution(query, { reason: "no_criteria" })
  }

  const key = searchCacheKey(query)
  const cached = searchCache.get(key) as SearchResponseData | undefined
  if (cached) {
    recordCacheHit()
    return {
      status: 200,
      data: { ...cached, meta: { ...cached.meta, cacheHit: true } },
      cache: "hit",
      ttlMs: ttlForResultCount(cached.results.length),
      headers: baseHeaders(),
    }
  }

  if (!context.signal) {
    const existing = inFlightSearches.get(key)
    if (existing) {
      return existing
    }
  }

  recordCacheMiss()

  const run = (async (): Promise<SearchExecution> => {
    try {
      await fetchRemoteOverridesIfNeeded()
      let data: SearchResponseData
      if (query.isTitleSearch) {
        const outcome = await runTitleSearch(query, context)
        data = envelopeForTitleSearch(query, outcome, "miss")
      } else {
        const outcome = await runDiscover(query, context)
        data = envelopeForDiscover(query, outcome, "miss")
      }

      const ttlMs = ttlForResultCount(data.results.length)
      searchCache.set(key, data, { ttl: ttlMs })
      recordCacheStore()
      return { status: 200, data, cache: "miss", ttlMs, headers: baseHeaders() }
    } catch (err) {
      return toSearchError(err)
    } finally {
      if (!context.signal) {
        inFlightSearches.delete(key)
      }
    }
  })()

  if (!context.signal) {
    inFlightSearches.set(key, run)
  }
  return run
}

// ---------------------------------------------------------------------------
// Suggestions
// ---------------------------------------------------------------------------

export interface SuggestionItem {
  id: string
  type: "movie" | "tv"
  title: string
  originalTitle?: string
  year?: number
  rating?: number
  poster?: string
  matchedBy: "exact" | "prefix" | "substring" | "fuzzy"
}

export interface SuggestionData {
  query: {
    raw: string
    resolved: string | null
    corrections: Array<{ query: string; kind: CorrectionKind; confidence: "high" | "medium"; reason: string }>
  }
  suggestions: SuggestionItem[]
  source: "dictionary" | "dictionary+upstream"
  contractVersion: string
}

export interface SuggestionExecution {
  status: number
  data?: SuggestionData
  error?: Record<string, unknown>
  cache: "hit" | "miss" | "bypass"
  headers: Record<string, string>
}

function parseSuggestionRequest(raw: Record<string, string | undefined>): { text: string; limit: number } {
  const text = normalizeText(raw.query || raw.q || raw.text || "", 120)
  const limitRaw = Number.parseInt(raw.limit || "8", 10)
  const limit = Number.isFinite(limitRaw) ? Math.min(20, Math.max(1, limitRaw)) : 8
  return { text, limit }
}

export async function executeSuggestions(
  raw: Record<string, string | undefined>,
  context: ExecutionContext = {},
): Promise<SuggestionExecution> {
  const { text, limit } = parseSuggestionRequest(raw)
  if (!text) {
    return {
      status: 200,
      data: { query: { raw: text, resolved: null, corrections: [] }, suggestions: [], source: "dictionary", contractVersion: SEARCH_CONTRACT_VERSION },
      cache: "bypass",
      headers: baseHeaders(),
    }
  }

  const cacheKey = suggestionCacheKey(searchKey(text), limit)
  const cached = suggestionCache.get(cacheKey) as SuggestionData | undefined
  if (cached) {
    return { status: 200, data: cached, cache: "hit", headers: baseHeaders() }
  }

  if (!context.signal) {
    const existing = inFlightSuggestions.get(cacheKey)
    if (existing) {
      return existing
    }
  }

  const run = (async (): Promise<SuggestionExecution> => {
    try {
      let source: SuggestionData["source"] = "dictionary"
      let items = dictionarySuggestions(text, limit * 2)
      if (items.length < limit && searchKey(text).length >= 2) {
        try {
          const upstream = await fetchUpstreamPage(
            { branch: "movie", endpoint: "/search/multi", params: { query: text, page: "1", include_adult: "false" }, disclosures: [] },
            { signal: context.signal },
          )
          rememberTitles(upstream.items)
          items = dictionarySuggestions(text, limit * 2)
          source = "dictionary+upstream"
        } catch {
          // Suggestions degrade to the local dictionary; the search endpoint is the
          // source of truth for availability, so a failure here is not an error.
        }
      }

      const exact = items.find((entry) => entry.matchedBy === "exact")
      const suggestions: SuggestionItem[] = items.slice(0, limit).map(({ entry, matchedBy }) => ({
        id: entry.id,
        type: entry.type,
        title: entry.title,
        originalTitle: entry.originalTitle,
        year: entry.year,
        rating: entry.rating,
        poster: entry.poster,
        matchedBy,
      }))

      // Guesses are only useful when the query itself did not produce real matches.
      const hasRealMatch = items.some((entry) => entry.matchedBy === "exact" || entry.matchedBy === "prefix" || entry.matchedBy === "substring")
      const corrections = (hasRealMatch ? [] : suggestedCorrections(text, 3)).map((candidate) => ({
        query: candidate.query,
        kind: candidate.kind,
        confidence: candidate.confidence,
        reason: candidate.reason,
      }))

      // Typo corrections benefit from titles seen upstream in this very request.
      if (corrections.length === 0 && !hasRealMatch) {
        for (const candidate of fuzzyTitleCandidates(text, 1)) {
          const value = candidate.entry.title
          if (searchKey(value) !== searchKey(text)) {
            corrections.push({
              query: value,
              kind: "typo",
              confidence: "medium",
              reason: `Возможно, вы искали «${value}»`,
            })
            break
          }
        }
      }

      const data: SuggestionData = {
        query: {
          raw: text,
          resolved: exact ? exact.entry.title : text,
          corrections,
        },
        suggestions,
        source,
        contractVersion: SEARCH_CONTRACT_VERSION,
      }

      suggestionCache.set(cacheKey, data, { ttl: SEARCH_CACHE_TTL.suggestionMs })
      return { status: 200, data, cache: "miss", headers: baseHeaders() }
    } finally {
      if (!context.signal) {
        inFlightSuggestions.delete(cacheKey)
      }
    }
  })()

  if (!context.signal) {
    inFlightSuggestions.set(cacheKey, run)
  }
  return run
}

export const SEARCH_LIMITS = {
  maxPage: MAX_PAGE,
  mergeDepth: MAX_MERGE_DEPTH,
  enrichment: MAX_ENRICHMENT,
  corrections: MAX_CORRECTIONS,
}
