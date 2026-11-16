import { LRUCache } from "lru-cache"
import type { MediaDto } from "../types/models"
import { distanceBudget, normalizeText, osaDistance, searchKey } from "./text"

/**
 * Observed-title dictionary.
 *
 * It is fed exclusively by responses the API already produced (title search,
 * suggestions, catalog lists) — no background crawling, no per-keystroke fan-out
 * and no extra upstream requests. Its only jobs are:
 *   1. ranking suggestions the client can show instantly,
 *   2. proposing a bounded typo correction when the exact query found nothing.
 *
 * It is deliberately not presented as "the whole catalog": entries expire with
 * the LRU and a cold isolate simply has fewer candidates.
 */
export interface KnownTitle {
  title: string
  originalTitle?: string
  type: "movie" | "tv"
  id: string
  year?: number
  rating?: number
  poster?: string
  popularity?: number
  observedAt: number
}

const MAX_ENTRIES = 5000
const MAX_SCAN = 5000

const vocabulary = new LRUCache<string, KnownTitle>({ max: MAX_ENTRIES, ttl: 1000 * 60 * 60 * 12 })

function entryKey(type: string, id: string | number): string {
  return `${type === "tv" ? "tv" : "movie"}_${id}`
}

export function rememberTitle(item: MediaDto): void {
  if (!item?.id) return
  const type = item.type === "tv" ? "tv" : "movie"
  const title = normalizeText(item.title || item.name || item.originalTitle)
  const originalTitle = normalizeText(item.originalTitle || item.original_title)
  if (!title && !originalTitle) return
  const key = entryKey(type, item.id)
  const previous = vocabulary.get(key)
  vocabulary.set(key, {
    title: item.title || item.name || item.originalTitle || "",
    originalTitle: item.originalTitle || item.original_title || undefined,
    type,
    id: String(item.id),
    year: item.year ?? previous?.year,
    rating: item.rating ?? previous?.rating,
    poster: item.poster ?? previous?.poster,
    popularity: item.popularity ?? previous?.popularity,
    observedAt: Date.now(),
  })
}

export function rememberTitles(items: MediaDto[] | undefined | null): void {
  if (!Array.isArray(items)) return
  for (const item of items) rememberTitle(item)
}

export function vocabularySize(): number {
  return vocabulary.size
}

export function clearVocabulary(): void {
  vocabulary.clear()
}

export interface VocabularyCandidate {
  entry: KnownTitle
  titleKey: string
  distance: number
  matchedField: "title" | "originalTitle"
}

/**
 * Titles whose comparison key is within the bounded edit distance.
 * Sorted by (distance, popularity, title) so the result is deterministic.
 */
export function fuzzyTitleCandidates(query: string, limit = 3): VocabularyCandidate[] {
  const needle = searchKey(query)
  if (needle.length < 3) return []
  const budget = distanceBudget(needle)
  if (budget === 0) return []

  const best = new Map<string, VocabularyCandidate>()
  let scanned = 0
  for (const entry of vocabulary.values()) {
    if (scanned++ > MAX_SCAN) break
    const fields: Array<["title" | "originalTitle", string]> = [["title", entry.title]]
    if (entry.originalTitle) fields.push(["originalTitle", entry.originalTitle])
    for (const [field, value] of fields) {
      const key = searchKey(value)
      if (!key || key === needle) continue
      if (Math.abs(key.length - needle.length) > budget) continue
      const distance = osaDistance(needle, key, budget)
      if (distance > budget) continue
      const dedupe = `${entry.type}_${entry.id}`
      const existing = best.get(dedupe)
      if (!existing || distance < existing.distance) {
        best.set(dedupe, { entry, titleKey: key, distance, matchedField: field })
      }
    }
  }

  return Array.from(best.values())
    .sort((a, b) => {
      if (a.distance !== b.distance) return a.distance - b.distance
      const popularityDiff = (b.entry.popularity || 0) - (a.entry.popularity || 0)
      if (popularityDiff !== 0) return popularityDiff
      return a.titleKey.localeCompare(b.titleKey)
    })
    .slice(0, Math.max(0, limit))
}

/**
 * Offline suggestion candidates from the dictionary (no upstream call).
 * Ranking: exact < prefix < token prefix < substring < bounded typo.
 */
export function dictionarySuggestions(
  query: string,
  limit = 8,
): Array<{ entry: KnownTitle; rank: number; matchedBy: "exact" | "prefix" | "substring" | "fuzzy" }> {
  const needle = searchKey(query)
  if (!needle) return []
  const budget = distanceBudget(needle)
  const scored: Array<{ entry: KnownTitle; rank: number; matchedBy: "exact" | "prefix" | "substring" | "fuzzy" }> = []
  const seen = new Set<string>()
  let scanned = 0

  for (const entry of vocabulary.values()) {
    if (scanned++ > MAX_SCAN) break
    const candidates: string[] = [searchKey(entry.title)]
    if (entry.originalTitle) candidates.push(searchKey(entry.originalTitle))
    let best: { rank: number; matchedBy: "exact" | "prefix" | "substring" | "fuzzy" } | undefined
    for (const key of candidates) {
      if (!key) continue
      let rank: number | undefined
      let matchedBy: "exact" | "prefix" | "substring" | "fuzzy" = "substring"
      if (key === needle) {
        rank = 0
        matchedBy = "exact"
      } else if (key.startsWith(needle)) {
        rank = 1
        matchedBy = "prefix"
      } else if (key.split(" ").some((token) => token.startsWith(needle))) {
        rank = 2
        matchedBy = "prefix"
      } else if (key.includes(needle)) {
        rank = 3
        matchedBy = "substring"
      } else if (budget > 0 && Math.abs(key.length - needle.length) <= budget) {
        const distance = osaDistance(needle, key, budget)
        if (distance <= budget) {
          rank = 4 + distance
          matchedBy = "fuzzy"
        }
      }
      if (rank !== undefined && (!best || rank < best.rank)) best = { rank, matchedBy }
    }
    if (!best) continue
    const dedupe = entryKey(entry.type, entry.id)
    if (seen.has(dedupe)) continue
    seen.add(dedupe)
    scored.push({ entry, rank: best.rank, matchedBy: best.matchedBy })
  }

  return scored
    .sort((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank
      const popularityDiff = (b.entry.popularity || 0) - (a.entry.popularity || 0)
      if (popularityDiff !== 0) return popularityDiff
      const yearDiff = (b.entry.year || 0) - (a.entry.year || 0)
      if (yearDiff !== 0) return yearDiff
      return searchKey(a.entry.title).localeCompare(searchKey(b.entry.title))
    })
    .slice(0, Math.max(0, limit))
}
