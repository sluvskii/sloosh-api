import { normalizeText, searchKey, switchLayout, transliterateToCyrillic, transliterateToLatin } from "./text"
import { fuzzyTitleCandidates } from "./vocabulary"

/**
 * Bounded query corrections.
 *
 * Rules that keep corrections honest:
 *   - the exact query is always tried first and its results are never replaced;
 *   - corrections run only after a *successful* empty response;
 *   - at most two alternatives are tried, each one upstream request;
 *   - the response always discloses which correction was applied, so the client
 *     can offer the original query again.
 */
export type CorrectionKind = "yo" | "keyboard" | "transliteration" | "typo"

export interface CorrectionCandidate {
  query: string
  kind: CorrectionKind
  confidence: "high" | "medium"
  /** Human-readable reason shown by the client. */
  reason: string
  /** Lower is tried first; never exposed over HTTP. */
  priority: number
}

const CYRILLIC = /[\u0400-\u04FF]/
const LATIN = /[a-z]/i

export const MAX_CORRECTIONS = 2

export function correctionCandidates(raw: string, options: { includeTypo?: boolean } = {}): CorrectionCandidate[] {
  const text = normalizeText(raw)
  const baseKey = searchKey(text)
  const candidates: CorrectionCandidate[] = []
  const seen = new Set<string>([baseKey])

  const accept = (
    value: string,
    kind: CorrectionKind,
    confidence: "high" | "medium",
    reason: string,
    priority: number,
  ) => {
    const normalized = normalizeText(value)
    const key = searchKey(normalized)
    if (!key || key === baseKey || seen.has(key)) return
    seen.add(key)
    candidates.push({ query: normalized, kind, confidence, reason, priority })
  }

  if (text.includes("ё")) {
    accept(text.replace(/ё/g, "е"), "yo", "high", "Буква «ё» заменена на «е»", 0)
  }

  const hasCyrillic = CYRILLIC.test(text)
  const hasLatin = LATIN.test(text)

  // A Latin query typed on a Russian layout ("vfnhbwf") is the most common
  // recoverable mistake, so it is tried before a dictionary guess.
  if (hasLatin && !hasCyrillic) {
    accept(switchLayout(text), "keyboard", "high", "Исправлена раскладка клавиатуры", 1)
  }

  if (options.includeTypo !== false) {
    for (const candidate of fuzzyTitleCandidates(text, 2)) {
      const suggestion = candidate.matchedField === "originalTitle" && candidate.entry.originalTitle
        ? candidate.entry.originalTitle
        : candidate.entry.title
      accept(
        suggestion,
        "typo",
        candidate.distance <= 1 ? "high" : "medium",
        `Исправлена опечатка: «${suggestion}»`,
        candidate.distance <= 1 ? 2 : 5,
      )
      break
    }
  }

  if (hasCyrillic !== hasLatin) {
    accept(
      hasCyrillic ? transliterateToLatin(text) : transliterateToCyrillic(text),
      "transliteration",
      "medium",
      hasCyrillic ? "Запрос переведён в латиницу" : "Запрос переведён в кириллицу",
      3,
    )
  }
  if (hasCyrillic && !hasLatin) {
    accept(switchLayout(text), "keyboard", "medium", "Исправлена раскладка клавиатуры", 4)
  }

  return candidates.sort((a, b) => a.priority - b.priority || a.query.localeCompare(b.query))
}

/**
 * Alternatives exposed by the suggestions endpoint (cheap, no upstream request).
 * Layout/transliteration guesses need at least four characters: for "мат" they
 * are pure noise, and the suggestions themselves are already useful.
 */
export function suggestedCorrections(raw: string, limit = 3): CorrectionCandidate[] {
  const key = searchKey(raw)
  return correctionCandidates(raw, { includeTypo: true })
    .filter((candidate) => candidate.kind === "typo" || candidate.kind === "yo" || key.length >= 4)
    .slice(0, Math.max(0, limit))
}
