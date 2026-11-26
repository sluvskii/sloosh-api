/**
 * Deterministic text normalization for catalog search.
 *
 * Everything here is pure and locale-independent: the same input always produces
 * the same key on every edge isolate. It is used for cache keys, correction
 * candidates, suggestion ranking and title comparison — never for transport.
 */

const COMBINING_MARKS = /\p{M}+/gu
const CONTROL_CHARS = /[\u0000-\u001F\u007F]/g
const NON_ALNUM = /[^\p{L}\p{N}]+/gu

export const MAX_QUERY_LENGTH = 200
export const MAX_COMPARE_LENGTH = 100

/** Transport-normalized text: NFC (preserves й/ё), no control chars, single spaces, trimmed, lowercased. */
export function normalizeText(raw: string | undefined | null, maxLength = MAX_QUERY_LENGTH): string {
  if (!raw) return ""
  const compact = String(raw)
    .normalize("NFC")
    .replace(CONTROL_CHARS, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
  return compact.slice(0, maxLength).trim()
}

/** ё and е are the same letter for search purposes (both directions). */
export function foldYo(value: string): string {
  return value.replace(/ё/g, "е").replace(/Ё/g, "Е")
}

/** Fold Latin accents while keeping Cyrillic й/Й distinct from и/И. */
function stripNonCyrillicCombiningMarks(value: string): string {
  return value
    .normalize("NFC")
    .replace(/й/g, "\u0001")
    .replace(/Й/g, "\u0002")
    .normalize("NFKD")
    .replace(COMBINING_MARKS, "")
    .replace(/\u0001/g, "й")
    .replace(/\u0002/g, "Й")
    .normalize("NFC")
}

/** Comparison key: folded, punctuation collapsed to single spaces. */
export function searchKey(raw: string | undefined | null): string {
  return foldYo(stripNonCyrillicCombiningMarks(normalizeText(raw)))
    .replace(NON_ALNUM, " ")
    .replace(/\s+/g, " ")
    .trim()
}

export function tokenize(raw: string | undefined | null): string[] {
  const key = searchKey(raw)
  return key ? key.split(" ") : []
}

/** True when two titles are equal after folding case/ё/punctuation. */
export function sameTitleKey(a: string | undefined | null, b: string | undefined | null): boolean {
  const ka = searchKey(a)
  return ka.length > 0 && ka === searchKey(b)
}

/**
 * Physical keyboard layouts, index aligned. Clients (iOS) use the same pairs for
 * their bounded layout recovery, so the server agrees with the client for the
 * common RU <-> EN mistake.
 */
const EN_LAYOUT = "qwertyuiop[]asdfghjkl;'zxcvbnm,.`"
const RU_LAYOUT = "йцукенгшщзхъфывапролджэячсмитьбюё"

const LAYOUT_TO_RU = new Map<string, string>()
const LAYOUT_TO_EN = new Map<string, string>()
for (let i = 0; i < EN_LAYOUT.length; i++) {
  const en = EN_LAYOUT[i]
  const ru = RU_LAYOUT[i]
  if (en && ru) {
    LAYOUT_TO_RU.set(en, ru)
    LAYOUT_TO_EN.set(ru, en)
  }
}

const CYRILLIC = /[\u0400-\u04FF]/
const LATIN = /[a-z]/i

/** Swap characters typed in the wrong keyboard layout; keeps everything else. */
export function switchLayout(raw: string): string {
  if (!raw) return ""
  const hasCyrillic = CYRILLIC.test(raw)
  const hasLatin = LATIN.test(raw)
  if (hasCyrillic === hasLatin) return ""
  const map = hasCyrillic ? LAYOUT_TO_EN : LAYOUT_TO_RU
  let out = ""
  for (const char of raw) {
    out += map.get(char) ?? map.get(char.toLowerCase()) ?? char
  }
  return out
}

const RU_TO_LAT: Record<string, string> = {
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z", и: "i",
  й: "y", к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t",
  у: "u", ф: "f", х: "kh", ц: "ts", ч: "ch", ш: "sh", щ: "shch", ъ: "", ы: "y",
  ь: "", э: "e", ю: "yu", я: "ya",
}

/** Greedy longest-first Latin sequences used by the reverse transliteration. */
const LAT_TO_RU_PAIRS: Array<[string, string]> = [
  ["shch", "щ"], ["sch", "щ"], ["zh", "ж"], ["kh", "х"], ["ts", "ц"], ["ch", "ч"],
  ["sh", "ш"], ["yu", "ю"], ["ju", "ю"], ["ya", "я"], ["ja", "я"], ["yo", "ё"],
  ["je", "е"], ["a", "а"], ["b", "б"], ["c", "к"], ["d", "д"], ["e", "е"],
  ["f", "ф"], ["g", "г"], ["h", "х"], ["i", "и"], ["k", "к"], ["l", "л"],
  ["m", "м"], ["n", "н"], ["o", "о"], ["p", "п"], ["q", "к"], ["r", "р"],
  ["s", "с"], ["t", "т"], ["u", "у"], ["v", "в"], ["w", "в"], ["x", "кс"],
  ["y", "ы"], ["z", "з"],
]

/** Cyrillic -> Latin (for queries typed in transliteration). */
export function transliterateToLatin(raw: string): string {
  if (!raw) return ""
  let out = ""
  for (const char of raw.toLowerCase()) {
    out += RU_TO_LAT[char] ?? char
  }
  return out
}

/** Latin -> Cyrillic (best effort, deterministic). */
export function transliterateToCyrillic(raw: string): string {
  if (!raw) return ""
  const source = raw.toLowerCase()
  let out = ""
  let index = 0
  while (index < source.length) {
    let matched = false
    for (const [latin, cyrillic] of LAT_TO_RU_PAIRS) {
      if (source.startsWith(latin, index)) {
        out += cyrillic
        index += latin.length
        matched = true
        break
      }
    }
    if (!matched) {
      out += source[index]
      index += 1
    }
  }
  return out
}

/**
 * Optimal string alignment distance (Levenshtein + adjacent transpositions),
 * bounded by `maxDistance` so it can be used inside request handlers.
 * Returns maxDistance + 1 when the bound is exceeded.
 */
export function osaDistance(a: string, b: string, maxDistance = 2): number {
  const left = Array.from(a.slice(0, MAX_COMPARE_LENGTH))
  const right = Array.from(b.slice(0, MAX_COMPARE_LENGTH))
  if (left.length === 0) return right.length
  if (right.length === 0) return left.length
  if (Math.abs(left.length - right.length) > maxDistance) return maxDistance + 1

  let previousPrevious: number[] = []
  let previous: number[] = Array.from({ length: right.length + 1 }, (_, i) => i)

  for (let i = 1; i <= left.length; i++) {
    const current: number[] = [i]
    let rowMin = i
    for (let j = 1; j <= right.length; j++) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1
      let value = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + cost,
      )
      if (i > 1 && j > 1 && left[i - 1] === right[j - 2] && left[i - 2] === right[j - 1]) {
        value = Math.min(value, previousPrevious[j - 2] + 1)
      }
      current[j] = value
      if (value < rowMin) rowMin = value
    }
    if (rowMin > maxDistance) return maxDistance + 1
    previousPrevious = previous
    previous = current
  }
  return previous[right.length]
}

/** Bounded distance budget: short titles get almost no slack. */
export function distanceBudget(queryKey: string): number {
  const length = queryKey.replace(/\s+/g, "").length
  if (length < 4) return 0
  if (length < 7) return 1
  return 2
}
