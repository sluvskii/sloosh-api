import { searchKey } from "./text"

/**
 * Canonical genre space shared by the movie and TV branches.
 *
 * The upstream catalog uses different ids (and sometimes different meanings) for
 * the same user-facing genre on movies and TV: "фантастика" is 878 for films but
 * 10765 ("Sci-Fi & Fantasy") for series. A single canonical key lets us:
 *   - build correct per-branch `with_genres` values,
 *   - post-filter title-search cards with the same semantics,
 *   - reject tokens the branch cannot honour instead of silently ignoring them.
 */
export interface GenreDefinition {
  key: string
  /** Normalized aliases (see `searchKey`). */
  aliases: string[]
  movie?: string
  tv?: string
  /** Genre requires the Japanese original language (anime). */
  anime?: boolean
}

export const GENRE_DEFINITIONS: GenreDefinition[] = [
  { key: "action", aliases: ["боевик", "боевики", "action", "экшн"], movie: "28", tv: "10759" },
  { key: "adventure", aliases: ["приключения", "приключение", "adventure", "adventures"], movie: "12", tv: "10759" },
  {
    key: "action_adventure",
    aliases: ["боевик и приключения", "приключения и боевик", "action & adventure", "action and adventure"],
    movie: "28|12",
    tv: "10759",
  },
  { key: "animation", aliases: ["мультфильм", "мультфильмы", "мультик", "анимация", "animation", "animated"], movie: "16", tv: "16" },
  { key: "anime", aliases: ["аниме", "anime"], movie: "16", tv: "16", anime: true },
  { key: "comedy", aliases: ["комедия", "комедии", "comedy"], movie: "35", tv: "35" },
  { key: "crime", aliases: ["криминал", "криминальный", "crime"], movie: "80", tv: "80" },
  { key: "documentary", aliases: ["документальный", "документалка", "документальное", "documentary"], movie: "99", tv: "99" },
  { key: "drama", aliases: ["драма", "драмы", "drama"], movie: "18", tv: "18" },
  { key: "family", aliases: ["семейный", "семейное", "семья", "family"], movie: "10751", tv: "10751" },
  { key: "kids", aliases: ["детский", "детские", "kids", "children"], movie: "10751", tv: "10762" },
  { key: "fantasy", aliases: ["фэнтези", "фентези", "fantasy"], movie: "14", tv: "10765" },
  { key: "history", aliases: ["история", "исторический", "history"], movie: "36", tv: "36" },
  { key: "horror", aliases: ["ужасы", "ужас", "хоррор", "horror"], movie: "27", tv: "27" },
  { key: "music", aliases: ["музыка", "мюзикл", "музыкальный", "music", "musical"], movie: "10402" },
  { key: "mystery", aliases: ["детектив", "детективы", "mystery"], movie: "9648", tv: "9648" },
  { key: "romance", aliases: ["мелодрама", "мелодрамы", "романтика", "romance"], movie: "10749", tv: "10749" },
  { key: "scifi", aliases: ["фантастика", "научная фантастика", "sci-fi", "scifi", "science fiction"], movie: "878", tv: "10765" },
  {
    key: "scifi_fantasy",
    aliases: ["нф и фэнтези", "научная фантастика и фэнтези", "sci-fi & fantasy", "sci-fi and fantasy"],
    movie: "878|14",
    tv: "10765",
  },
  { key: "thriller", aliases: ["триллер", "триллеры", "thriller"], movie: "53", tv: "53" },
  { key: "war", aliases: ["военный", "война", "war"], movie: "10752", tv: "10768" },
  { key: "war_politics", aliases: ["война и политика", "war & politics", "war and politics"], movie: "10752", tv: "10768" },
  { key: "western", aliases: ["вестерн", "вестерны", "western"], movie: "37", tv: "37" },
  { key: "tv_movie", aliases: ["телефильм", "tv movie"], movie: "10770" },
  { key: "news", aliases: ["новости", "news"], tv: "10763" },
  { key: "reality", aliases: ["реалити-шоу", "реалити", "reality"], tv: "10764" },
  { key: "talk", aliases: ["ток-шоу", "ток шоу", "talk", "talk show"], tv: "10767" },
  { key: "soap", aliases: ["мыльная опера", "soap", "soap opera"], tv: "10766" },
  // The wordmark discovery catalog needs the actual TMDB branch without
  // FILM/TV_SERIES (those type scopes deliberately exclude animation).
  // Keep the older "детский"/"история" aliases and numeric behavior intact:
  // old clients can still request family movies or legacy mixed history.
  { key: "kids_tv", aliases: ["kids_tv"], tv: "10762" },
  { key: "history_movie", aliases: ["history_movie"], movie: "36" },
]

const ALIAS_TO_KEY = new Map<string, string>()
for (const definition of GENRE_DEFINITIONS) {
  for (const alias of definition.aliases) ALIAS_TO_KEY.set(searchKey(alias), definition.key)
}

const MOVIE_ID_TO_KEYS = new Map<string, string[]>()
const TV_ID_TO_KEYS = new Map<string, string[]>()

function addId(map: Map<string, string[]>, id: string | undefined, keys: string[]) {
  if (!id) return
  for (const part of id.split("|")) {
    const existing = map.get(part) || []
    for (const key of keys) if (!existing.includes(key)) existing.push(key)
    map.set(part, existing)
  }
}

for (const definition of GENRE_DEFINITIONS) {
  addId(MOVIE_ID_TO_KEYS, definition.movie, [definition.key])
  addId(TV_ID_TO_KEYS, definition.tv, [definition.key])
}

// Shared upstream ids mean more than one user-facing genre.
addId(MOVIE_ID_TO_KEYS, "10759", ["action", "adventure", "action_adventure"])
addId(MOVIE_ID_TO_KEYS, "10765", ["scifi", "fantasy", "scifi_fantasy"])
addId(MOVIE_ID_TO_KEYS, "10768", ["war", "war_politics"])
addId(TV_ID_TO_KEYS, "10759", ["action", "adventure", "action_adventure"])
addId(TV_ID_TO_KEYS, "10765", ["scifi", "fantasy", "scifi_fantasy"])
addId(TV_ID_TO_KEYS, "10768", ["war", "war_politics"])

/**
 * Numeric upstream ids that map onto a single canonical key. 10759/10765/10768 are
 * shared upstream genres, so a raw numeric client token is resolved to the most
 * specific canonical key instead of an AND of overlapping groups.
 */
const NUMERIC_KEY_PREFERENCE: Record<string, string> = {
  "10759": "action_adventure",
  "10765": "scifi_fantasy",
  "10768": "war",
}

export function resolveNumericGenre(id: string): string | undefined {
  if (NUMERIC_KEY_PREFERENCE[id]) return NUMERIC_KEY_PREFERENCE[id]
  const movieKeys = MOVIE_ID_TO_KEYS.get(id)
  if (movieKeys && movieKeys.length > 0) return movieKeys[0]
  const tvKeys = TV_ID_TO_KEYS.get(id)
  if (tvKeys && tvKeys.length > 0) return tvKeys[0]
  return undefined
}

export type MediaBranch = "movie" | "tv"

export function genreDefinition(key: string): GenreDefinition | undefined {
  return GENRE_DEFINITIONS.find((definition) => definition.key === key)
}

/** Resolve one user token to a canonical genre key. Exact alias match only. */
export function resolveGenreToken(token: string): { key?: string; numeric?: string; anime?: boolean } {
  const trimmed = token.trim()
  if (!trimmed) return {}
  const normalized = searchKey(trimmed)
  const byAlias = ALIAS_TO_KEY.get(normalized)
  if (byAlias) {
    const definition = genreDefinition(byAlias)
    return { key: byAlias, anime: Boolean(definition?.anime) }
  }
  if (/^\d+$/.test(normalized)) {
    return { key: undefined, numeric: normalized }
  }
  return {}
}

/** Numeric upstream id -> canonical keys for a given branch. */
export function genreKeysForId(id: string | number, branch: MediaBranch): string[] {
  const map = branch === "tv" ? TV_ID_TO_KEYS : MOVIE_ID_TO_KEYS
  return map.get(String(id)) || []
}

/** Canonical keys a card belongs to, based on its ids and (localized) names. */
export function itemGenreKeys(
  genres: Array<{ id: string | number; name?: string }> | undefined,
  branch: MediaBranch,
): string[] {
  const keys: string[] = []
  const push = (values: string[]) => {
    for (const value of values) if (!keys.includes(value)) keys.push(value)
  }
  for (const genre of genres || []) {
    if (!genre) continue
    push(genreKeysForId(genre.id, branch))
    if (genre.name) {
      const byAlias = ALIAS_TO_KEY.get(searchKey(genre.name))
      if (byAlias) push([byAlias])
    }
  }
  return keys
}

/**
 * Upstream `with_genres` value for one branch.
 * Multiple selected genres are ANDed upstream (comma); an OR group uses "|".
 */
export function buildGenreParam(keys: string[], branch: MediaBranch): { value?: string; unsupported: string[] } {
  const applicable: string[] = []
  const unsupported: string[] = []
  for (const key of keys) {
    const definition = genreDefinition(key)
    if (!definition) {
      unsupported.push(key)
      continue
    }
    const id = branch === "tv" ? definition.tv : definition.movie
    if (!id) {
      unsupported.push(key)
      continue
    }
    if (!applicable.includes(id)) applicable.push(id)
  }
  if (applicable.length === 0) return { value: undefined, unsupported }
  return { value: applicable.join(","), unsupported }
}

export const GENRE_KEYS = GENRE_DEFINITIONS.map((definition) => definition.key)
