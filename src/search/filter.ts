import type { MediaDto } from "../types/models"
import type { NormalizedSearchQuery } from "./contract"
import { itemCountryCodes } from "./countries"
import { itemGenreKeys, type MediaBranch } from "./genres"

/**
 * Post-filtering of title-search cards.
 *
 * Upstream title search has no structured filters, so the service evaluates them
 * locally with an explicit tri-state:
 *   - ok            → every requested dimension is satisfied by known metadata;
 *   - mismatch      → known metadata contradicts the filter;
 *   - missing       → metadata needed for the filter is absent.
 *
 * "missing" is never treated as a match. Bounded enrichment may resolve it; if it
 * cannot, the item is excluded and counted in the response metadata.
 */

export type FilterDimension = "type" | "genre" | "country" | "year" | "rating" | "minVotes" | "release"

export interface FilterEvaluation {
  ok: boolean
  mismatch?: { dimension: FilterDimension; detail: string }
  missing: FilterDimension[]
}

export function branchOf(item: MediaDto): MediaBranch {
  return item.type === "tv" ? "tv" : "movie"
}

export function isAnimation(item: MediaDto): boolean {
  return itemGenreKeys(item.genres, branchOf(item)).includes("animation")
}

export function isAnime(item: MediaDto): boolean {
  const branch = branchOf(item)
  const keys = itemGenreKeys(item.genres, branch)
  if (keys.includes("anime")) return true
  const japanese = item.originalLanguage === "ja" || itemCountryCodes(item.countries).includes("JP")
  return keys.includes("animation") && japanese
}

function effectiveDate(item: MediaDto): string | undefined {
  return item.releaseDate && item.releaseDate.length >= 4 ? item.releaseDate : undefined
}

function hasRating(item: MediaDto): boolean {
  return typeof item.rating === "number" && (item.voteCount === undefined || item.voteCount > 0)
}

export function evaluateTitleItem(item: MediaDto, query: NormalizedSearchQuery, now: Date = new Date()): FilterEvaluation {
  const missing: FilterDimension[] = []
  let mismatch: FilterEvaluation["mismatch"] = undefined
  const setMismatch = (dimension: FilterDimension, detail: string) => {
    if (!mismatch) mismatch = { dimension, detail }
  }

  const branch = branchOf(item)
  if (!query.branches.includes(branch)) {
    setMismatch("type", `upstream returned ${branch} for a ${query.branches.join("/")} scope`)
  }

  const animation = isAnimation(item)
  const anime = isAnime(item)
  switch (query.typeParam) {
    case "FILM":
      if (branch !== "movie") setMismatch("type", "not a movie")
      else if (animation && !query.allowAnimation) setMismatch("type", "animation excluded from FILM scope")
      break
    case "TV_SERIES":
      if (branch !== "tv") setMismatch("type", "not a series")
      else if (animation && !query.allowAnimation) setMismatch("type", "animation excluded from TV_SERIES scope")
      break
    case "CARTOON":
      if (!animation) setMismatch("type", "not animation")
      else if (anime && !query.allowAnimeInCartoon) setMismatch("type", "anime excluded from CARTOON scope")
      break
    case "ANIME":
      if (!anime) setMismatch("type", "not anime")
      break
    default:
      break
  }

  if (query.genreKeys.length > 0) {
    const keys = itemGenreKeys(item.genres, branch)
    if (keys.length === 0) {
      missing.push("genre")
    } else {
      for (const selected of query.genreKeys) {
        if (!keys.includes(selected)) {
          setMismatch("genre", `missing genre ${selected}`)
          break
        }
      }
    }
  }

  if (query.countryCodes.length > 0) {
    const codes = itemCountryCodes(item.countries)
    if (codes.length === 0) {
      missing.push("country")
    } else if (!query.countryCodes.some((code) => codes.includes(code))) {
      setMismatch("country", `countries ${codes.join(",")} do not match ${query.countryCodes.join(",")}`)
    }
  }

  if (query.year !== undefined || query.yearFrom !== undefined || query.yearTo !== undefined) {
    const year = typeof item.year === "number" ? item.year : undefined
    if (year === undefined) {
      missing.push("year")
    } else {
      if (query.year !== undefined && year !== query.year) setMismatch("year", `year ${year} != ${query.year}`)
      if (query.yearFrom !== undefined && year < query.yearFrom) setMismatch("year", `year ${year} < ${query.yearFrom}`)
      if (query.yearTo !== undefined && year > query.yearTo) setMismatch("year", `year ${year} > ${query.yearTo}`)
    }
  }

  if (query.ratingFrom !== undefined || query.ratingTo !== undefined) {
    if (!hasRating(item)) {
      missing.push("rating")
    } else {
      const rating = item.rating as number
      if (query.ratingFrom !== undefined && rating < query.ratingFrom) setMismatch("rating", `rating ${rating} < ${query.ratingFrom}`)
      if (query.ratingTo !== undefined && rating > query.ratingTo) setMismatch("rating", `rating ${rating} > ${query.ratingTo}`)
    }
  }

  if (query.minVotes > 0) {
    if (typeof item.voteCount !== "number") {
      missing.push("minVotes")
    } else if (item.voteCount < query.minVotes) {
      setMismatch("minVotes", `voteCount ${item.voteCount} < ${query.minVotes}`)
    }
  }

  if (query.release !== "all") {
    const date = effectiveDate(item)
    if (!date) {
      missing.push("release")
    } else {
      const today = now.toISOString().slice(0, 10)
      if (query.release === "released" && date > today) setMismatch("release", `releaseDate ${date} is in the future`)
      if (query.release === "upcoming" && date <= today) setMismatch("release", `releaseDate ${date} is not upcoming`)
    }
  }

  return { ok: !mismatch && missing.length === 0, mismatch, missing }
}

/**
 * Discover responses are filtered upstream, so only contradictions the service
 * can prove from the card itself are removed (e.g. anime inside CARTOON scope).
 */
export function discoverContradiction(item: MediaDto, query: NormalizedSearchQuery): string | undefined {
  if (query.typeParam === "CARTOON" && !query.allowAnimeInCartoon && isAnime(item)) return "anime_in_cartoon_scope"
  if (query.typeParam === "FILM" && item.type !== "movie") return "wrong_branch"
  if (query.typeParam === "TV_SERIES" && item.type !== "tv") return "wrong_branch"
  if (query.typeParam === "ANIME") {
    if (item.originalLanguage && item.originalLanguage !== "ja") return "not_japanese_original"
    if (!isAnime(item) && item.originalLanguage === undefined) return "anime_unverifiable"
  }
  if (query.countryCodes.length > 0) {
    const codes = itemCountryCodes(item.countries)
    if (codes.length > 0 && !query.countryCodes.some((code) => codes.includes(code))) return "country_conflict"
  }
  return undefined
}

/** Merge enriched details into a search card without losing the card's identity. */
export function withEnrichedMetadata(item: MediaDto, details: MediaDto): MediaDto {
  return {
    ...item,
    genres: details.genres && details.genres.length > 0 ? details.genres : item.genres,
    countries: details.countries && details.countries.length > 0 ? details.countries : item.countries,
    year: item.year ?? details.year,
    releaseDate: item.releaseDate || details.releaseDate,
    rating: item.rating ?? details.rating,
    voteCount: item.voteCount ?? details.voteCount,
    popularity: item.popularity ?? details.popularity,
    originalLanguage: item.originalLanguage || details.originalLanguage,
  }
}
