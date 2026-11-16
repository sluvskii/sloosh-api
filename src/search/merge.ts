import type { MediaDto } from "../types/models"
import type { SearchOrder } from "./contract"

/**
 * Deterministic ordering and pagination for mixed-type (movie + TV) results.
 *
 * The two upstream branches are each sorted, but interleaving whole pages (the
 * previous TV/TV/movie scheme) is not a global order. We instead merge the loaded
 * prefix of both branches with a total order that has an explicit tie-breaker, so
 * pages never overlap, never skip an item inside the loaded prefix, and are
 * reproducible for identical upstream data.
 */

export function typedIdentity(item: MediaDto): string {
  return `${item.type === "tv" ? "tv" : "movie"}_${item.id}`
}

export function dedupeByIdentity(items: MediaDto[]): { items: MediaDto[]; duplicates: number } {
  const seen = new Set<string>()
  const unique: MediaDto[] = []
  let duplicates = 0
  for (const item of items) {
    const key = typedIdentity(item)
    if (seen.has(key)) {
      duplicates++
      continue
    }
    seen.add(key)
    unique.push(item)
  }
  return { items: unique, duplicates }
}

function numeric(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : -1
}

function yearOf(item: MediaDto): number {
  if (typeof item.year === "number") return item.year
  const date = item.releaseDate
  if (date && date.length >= 4) {
    const year = Number(date.slice(0, 4))
    if (Number.isFinite(year)) return year
  }
  return -1
}

function dateOf(item: MediaDto): string {
  return item.releaseDate && item.releaseDate.length >= 4 ? item.releaseDate : ""
}

/**
 * Total comparator for a given order. Descending for every user-facing order,
 * ascending by typed identity as the final tie-break (deterministic).
 */
export function compareItems(a: MediaDto, b: MediaDto, order: SearchOrder): number {
  switch (order) {
    case "YEAR": {
      const dateA = dateOf(a)
      const dateB = dateOf(b)
      if (dateA !== dateB) return dateA < dateB ? 1 : -1
      const ratingDiff = numeric(b.rating) - numeric(a.rating)
      if (ratingDiff !== 0) return ratingDiff
      break
    }
    case "RATING": {
      const ratingDiff = numeric(b.rating) - numeric(a.rating)
      if (ratingDiff !== 0) return ratingDiff
      const voteDiff = numeric(b.voteCount) - numeric(a.voteCount)
      if (voteDiff !== 0) return voteDiff
      const yearDiff = yearOf(b) - yearOf(a)
      if (yearDiff !== 0) return yearDiff
      break
    }
    case "NUM_VOTE": {
      const voteDiff = numeric(b.voteCount) - numeric(a.voteCount)
      if (voteDiff !== 0) return voteDiff
      const ratingDiff = numeric(b.rating) - numeric(a.rating)
      if (ratingDiff !== 0) return ratingDiff
      break
    }
    case "POPULARITY":
    case "RELEVANCE":
    default: {
      const popularityDiff = numeric(b.popularity) - numeric(a.popularity)
      if (popularityDiff !== 0) return popularityDiff
      const ratingDiff = numeric(b.rating) - numeric(a.rating)
      if (ratingDiff !== 0) return ratingDiff
      break
    }
  }
  return typedIdentity(a).localeCompare(typedIdentity(b))
}

export function sortMerged(items: MediaDto[], order: SearchOrder): MediaDto[] {
  return items.slice().sort((a, b) => compareItems(a, b, order))
}

/** Merge pre-sorted branch prefixes into one globally ordered list. */
export function mergeBranches(branches: MediaDto[][], order: SearchOrder): { items: MediaDto[]; duplicates: number } {
  const flat: MediaDto[] = []
  for (const branch of branches) flat.push(...branch)
  const { items: unique, duplicates } = dedupeByIdentity(flat)
  return { items: sortMerged(unique, order), duplicates }
}

export function pageSlice<T>(items: T[], page: number, limit: number): { slice: T[]; offset: number } {
  const offset = Math.max(0, (page - 1) * limit)
  return { slice: items.slice(offset, offset + limit), offset }
}

export function totalPagesFor(totalResults: number, limit: number, cap = 500): number {
  if (!Number.isFinite(totalResults) || totalResults <= 0) return 1
  return Math.min(cap, Math.max(1, Math.ceil(totalResults / Math.max(1, limit))))
}
