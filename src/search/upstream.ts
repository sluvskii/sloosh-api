import { mapRawMovie, mapRawTv, tmdbFetch, tmdbFetchCached } from "../services/tmdb"
import type { MediaDto } from "../types/models"
import type { MediaBranch } from "./genres"
import type { NormalizedSearchQuery } from "./contract"

/**
 * Upstream request planning.
 *
 * Every plan is built per branch so a TV request never receives movie date fields
 * or movie genre ids, and so the service can disclose *why* a parameter exists
 * (for example the upstream vote-count floor that the rating sort requires).
 */

export interface BranchPlan {
  branch: MediaBranch
  endpoint: string
  params: Record<string, string>
  disclosures: string[]
}

export interface UpstreamPage {
  branch: MediaBranch
  items: MediaDto[]
  page: number
  totalPages: number
  totalResults: number
}

export const MAX_UPSTREAM_PAGE = 500
/** Deepest upstream page fetched per branch for a globally sorted merged page. */
export const MAX_MERGE_DEPTH = 8

function todayISO(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10)
}

function dateBoundary(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`
}

function dateParams(branch: MediaBranch): { gte: string; lte: string; yearKey: string } {
  return branch === "tv"
    ? { gte: "first_air_date.gte", lte: "first_air_date.lte", yearKey: "first_air_date_year" }
    : { gte: "primary_release_date.gte", lte: "primary_release_date.lte", yearKey: "primary_release_year" }
}

function sortByFor(query: NormalizedSearchQuery, branch: MediaBranch): string {
  switch (query.order) {
    case "YEAR":
      return branch === "tv" ? "first_air_date.desc" : "primary_release_date.desc"
    case "RATING":
      return "vote_average.desc"
    case "NUM_VOTE":
      return "vote_count.desc"
    case "POPULARITY":
    case "RELEVANCE":
    default:
      return "popularity.desc"
  }
}

/** Animation handling that matches the client's type semantics exactly. */
function applyAnimationScope(query: NormalizedSearchQuery, branch: MediaBranch, params: Record<string, string>): void {
  const genreParam = query.genreParamByBranch[branch]
  if (query.animeOnly) {
    params.with_genres = genreParam ? mergeGenreIds(genreParam, "16") : "16"
    params.with_original_language = "ja"
    return
  }
  if (query.typeParam === "CARTOON") {
    params.with_genres = genreParam ? mergeGenreIds(genreParam, "16") : "16"
    return
  }
  if (query.typeParam === "FILM" || query.typeParam === "TV_SERIES") {
    // Live-action scopes: the client (old and new) treats FILM/TV as non-animated,
    // unless animation was requested explicitly.
    if (!query.allowAnimation) params.without_genres = mergeGenreIds(params.without_genres, "16")
    if (genreParam) params.with_genres = genreParam
    return
  }
  if (genreParam) params.with_genres = genreParam
}

function mergeGenreIds(existing: string | undefined, id: string): string {
  if (!existing) return id
  const parts = existing.split(",")
  return parts.includes(id) ? existing : [...parts, id].join(",")
}

export function planTitleSearch(query: NormalizedSearchQuery, page: number): BranchPlan {
  const single = query.branches.length === 1 ? query.branches[0] : undefined
  const endpoint = single === "tv" ? "/search/tv" : single === "movie" ? "/search/movie" : "/search/multi"
  const params: Record<string, string> = {
    query: query.text,
    page: String(Math.min(Math.max(1, page), MAX_UPSTREAM_PAGE)),
    include_adult: "false",
  }
  const disclosures: string[] = ["upstream_relevance_order"]

  // Exact year can be pushed down; ranges cannot (search has no date range API).
  if (query.year) {
    if (endpoint === "/search/tv") {
      params.first_air_date_year = String(query.year)
    } else {
      params.primary_release_year = String(query.year)
    }
    disclosures.push("year_pushed_down")
  }

  return { branch: single || "movie", endpoint, params, disclosures }
}

export function planDiscoverBranch(query: NormalizedSearchQuery, branch: MediaBranch, page: number, now: Date = new Date()): BranchPlan {
  const params: Record<string, string> = {
    page: String(Math.min(Math.max(1, page), MAX_UPSTREAM_PAGE)),
    include_adult: "false",
    sort_by: sortByFor(query, branch),
  }
  const disclosures: string[] = []

  applyAnimationScope(query, branch, params)

  if (query.order === "RATING") {
    // Upstream rejects vote_average.desc without a vote floor. One vote is the
    // smallest possible floor, so this is disclosed rather than hidden.
    const floor = query.minVotes > 0 ? query.minVotes : 1
    params["vote_count.gte"] = String(floor)
    disclosures.push("upstream_requires_vote_floor_for_rating_sort")
  } else if (query.minVotes > 0) {
    params["vote_count.gte"] = String(query.minVotes)
  }

  if (query.countryCodes.length > 0) {
    params.with_origin_country = query.countryCodes.join("|")
  }

  if (query.studio?.companyId) params.with_companies = String(query.studio.companyId)
  if (query.studio?.networkId && branch === "tv") params.with_networks = String(query.studio.networkId)

  const dates = dateParams(branch)
  if (query.year) {
    params[dates.yearKey] = String(query.year)
  }
  if (query.yearFrom) params[dates.gte] = dateBoundary(query.yearFrom, 1, 1)
  if (query.yearTo) params[dates.lte] = dateBoundary(query.yearTo, 12, 31)

  if (query.release === "released") {
    params[dates.lte] = params[dates.lte] || todayISO(now)
    if (!params[dates.gte]) params[dates.gte] = dateBoundary(1874, 1, 1)
    disclosures.push("release_window_applied")
  } else if (query.release === "upcoming") {
    const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
    params[dates.gte] = params[dates.gte] || tomorrow
    disclosures.push("release_window_applied")
  }

  if (query.ratingFrom !== undefined) params["vote_average.gte"] = String(query.ratingFrom)
  if (query.ratingTo !== undefined) params["vote_average.lte"] = String(query.ratingTo)

  return { branch, endpoint: branch === "tv" ? "/discover/tv" : "/discover/movie", params, disclosures }
}

function mapSearchItems(rawItems: any[], fallbackBranch: MediaBranch): MediaDto[] {
  const mapped: MediaDto[] = []
  for (const item of rawItems || []) {
    if (!item || typeof item !== "object") continue
    const mediaType = item.media_type
    if (mediaType === "person" || (!mediaType && !item.title && !item.name && fallbackBranch === "movie")) continue
    if (mediaType && mediaType !== "movie" && mediaType !== "tv") continue
    const isTv = mediaType === "tv" || (!mediaType && fallbackBranch === "tv") || (!item.title && Boolean(item.name))
    mapped.push(isTv ? mapRawTv(item) : mapRawMovie(item))
  }
  return mapped
}

const DISCOVER_PAGE_POSITIVE_TTL_MS = 5 * 60 * 1000
const DISCOVER_PAGE_EMPTY_TTL_MS = 45 * 1000

export async function fetchUpstreamPage(plan: BranchPlan, options: { signal?: AbortSignal } = {}): Promise<UpstreamPage> {
  const fetchOpts = options.signal ? { signal: options.signal } : {}
  // Cache individual /discover pages (with in-flight dedup) so mixed-discover pagination
  // across pages 1..8 reuses already-fetched prefix pages instead of 4.5x amplifying upstream load.
  const data: any = plan.endpoint.startsWith("/discover/")
    ? await tmdbFetchCached<any>(
        plan.endpoint,
        plan.params,
        (res) => (Array.isArray(res?.results) && res.results.length > 0 ? DISCOVER_PAGE_POSITIVE_TTL_MS : DISCOVER_PAGE_EMPTY_TTL_MS),
        fetchOpts,
      )
    : await tmdbFetch<any>(plan.endpoint, plan.params, fetchOpts)
  const rawItems: any[] = Array.isArray(data?.results) ? data.results : []
  const items = plan.endpoint.startsWith("/search/") ? mapSearchItems(rawItems, plan.branch) : rawItems.map((item) => (plan.branch === "tv" ? mapRawTv(item) : mapRawMovie(item)))
  const page = Number(data?.page) || Number(plan.params.page) || 1
  return {
    branch: plan.branch,
    items,
    page,
    totalPages: Math.max(1, Math.min(MAX_UPSTREAM_PAGE, Number(data?.total_pages) || 1)),
    totalResults: Number.isFinite(Number(data?.total_results)) ? Number(data.total_results) : items.length,
  }
}

/**
 * Fetch branch pages 1..depth concurrently (bounded). Used for the buffered
 * k-way merge that produces a globally ordered mixed-type page.
 */
export async function fetchUpstreamPages(
  plan: BranchPlan,
  depth: number,
  options: { signal?: AbortSignal } = {},
): Promise<{ pages: UpstreamPage[]; requested: number[] }> {
  const safeDepth = Math.min(Math.max(1, depth), MAX_MERGE_DEPTH)
  const pageNumbers = Array.from({ length: safeDepth }, (_, index) => index + 1)
  const pages = await Promise.all(
    pageNumbers.map((page) => fetchUpstreamPage({ ...plan, params: { ...plan.params, page: String(page) } }, options)),
  )
  return { pages, requested: pageNumbers }
}
