import { LRUCache } from "lru-cache"

export interface CollapsSubtitle {
  url: string
  label: string
  language: string
}

export interface CollapsPlaylist {
  primaryUrl: string
  hlsUrl: string | null
  dashUrl: string | null
  voiceovers: string[]
  subtitles: CollapsSubtitle[]
}

export interface CollapsEpisode {
  season: number
  episode: number
  title: string
  playlist: CollapsPlaylist
}

export interface CollapsSeason {
  season: number
  title: string
  episodes: CollapsEpisode[]
}

export interface CollapsCatalogMovie {
  kind: "movie"
  source: "collaps"
  playlist: CollapsPlaylist
}

export interface CollapsCatalogSeries {
  kind: "series"
  source: "collaps"
  seasons: CollapsSeason[]
}

export type CollapsCatalog = CollapsCatalogMovie | CollapsCatalogSeries

export interface CollapsStreamResponse {
  kind: "movie" | "series"
  source: "collaps"
  title: string
  headers: {
    Referer: string
    Origin: string
    "User-Agent": string
  }
  playlist?: CollapsPlaylist
  seasons?: CollapsSeason[]
}

export const COLLAPS_HEADERS = {
  Referer: "https://kinokrad.my/",
  Origin: "https://kinokrad.my",
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml",
}

export const collapsCache = new LRUCache<string, { result: CollapsStreamResponse | null }>({
  max: 2000,
  ttl: 1000 * 60 * 60 * 2, // 2 hours
})

function normalizeStreamUrl(urlString: string): string {
  let str = urlString.trim().replace(/\\\//g, "/")
  if (str.startsWith("//")) {
    str = "https:" + str
  }
  if (!str.includes("vp") && !str.includes("&vp") && !str.includes("?vp")) {
    str += str.includes("?") ? "&vp" : "?vp"
  }
  return str
}

function extractOrderedVoices(audioObj?: any): string[] {
  if (!audioObj || !Array.isArray(audioObj.names)) return []
  const result: string[] = []
  for (let i = 0; i < audioObj.names.length; i++) {
    let name = String(audioObj.names[i] || "").trim()
    if (name.toLowerCase() === "delete") {
      name = `Дорожка ${i + 1}`
    }
    // Sanitize inner double quotes which break HLS EXT-X-MEDIA attributes in native players
    name = name.replace(/"/g, "'")
    if (name) result.push(name)
  }
  return result
}

function extractSubtitles(ccArray?: any[]): CollapsSubtitle[] {
  if (!Array.isArray(ccArray)) return []
  const result: CollapsSubtitle[] = []
  for (const sub of ccArray) {
    let url = String(sub.url || sub.src || "").trim()
    if (!url) continue
    if (url.startsWith("//")) {
      url = "https:" + url
    }
    const label = String(sub.name || sub.label || "Русские").trim()
    const rawLang = String(sub.lang || sub.language || "").trim()
    const lower = label.toLowerCase()
    const language = rawLang || (lower.includes("eng") || lower.includes("original") ? "en" : "ru")
    result.push({ url, label, language })
  }
  return result
}

function extractSeasonsJson(html: string): string | null {
  const match = html.match(/\bseasons\s*:\s*\[/i)
  if (!match || match.index === undefined) return null

  const startIndex = match.index + match[0].length - 1
  let depth = 0
  let isQuoted = false
  let quoteChar = ""
  let isEscaped = false

  for (let i = startIndex; i < html.length; i++) {
    const char = html[i]
    if (isEscaped) {
      isEscaped = false
      continue
    }
    if (char === "\\") {
      isEscaped = true
      continue
    }
    if (char === '"' || char === "'") {
      if (!isQuoted) {
        isQuoted = true
        quoteChar = char
      } else if (char === quoteChar) {
        isQuoted = false
      }
      continue
    }
    if (!isQuoted) {
      if (char === "[") {
        depth++
      } else if (char === "]") {
        depth--
        if (depth === 0) {
          return html.slice(startIndex, i + 1)
        }
      }
    }
  }

  return null
}

function parseSeries(seasonsJson: string, title: string): CollapsStreamResponse | null {
  try {
    const rawSeasons = JSON.parse(seasonsJson)
    if (!Array.isArray(rawSeasons)) return null

    const collapsSeasons: CollapsSeason[] = []

    for (const seasonObj of rawSeasons) {
      const seasonNum = parseInt(String(seasonObj.season || ""), 10)
      if (isNaN(seasonNum) || seasonNum <= 0 || !Array.isArray(seasonObj.episodes)) continue

      const collapsEpisodes: CollapsEpisode[] = []

      for (const epObj of seasonObj.episodes) {
        const episodeNum = parseInt(String(epObj.episode || ""), 10)
        if (isNaN(episodeNum)) continue

        const rawHls = String(epObj.hls || "").trim()
        const rawDash = String(epObj.dasha || epObj.dash || "").trim()

        const hls = rawHls ? normalizeStreamUrl(rawHls) : null
        const mpd = rawDash ? normalizeStreamUrl(rawDash) : null
        const primaryUrl = hls || mpd || ""
        if (!primaryUrl) continue

        let voices = extractOrderedVoices(epObj.audio)
        if (voices.length === 0) voices = ["Основная"]

        const subtitles = extractSubtitles(epObj.cc)

        const playlist: CollapsPlaylist = {
          primaryUrl,
          hlsUrl: hls,
          dashUrl: mpd,
          voiceovers: voices,
          subtitles,
        }

        collapsEpisodes.push({
          season: seasonNum,
          episode: episodeNum,
          title: `${episodeNum} серия`,
          playlist,
        })
      }

      if (collapsEpisodes.length > 0) {
        collapsEpisodes.sort((a, b) => a.episode - b.episode)
        collapsSeasons.push({
          season: seasonNum,
          title: `${seasonNum} сезон`,
          episodes: collapsEpisodes,
        })
      }
    }

    if (collapsSeasons.length === 0) return null

    collapsSeasons.sort((a, b) => a.season - b.season)

    return {
      kind: "series",
      source: "collaps",
      title,
      headers: {
        Referer: COLLAPS_HEADERS.Referer,
        Origin: COLLAPS_HEADERS.Origin,
        "User-Agent": COLLAPS_HEADERS["User-Agent"],
      },
      seasons: collapsSeasons,
    }
  } catch {
    return null
  }
}

function parseMovie(html: string, title: string): CollapsStreamResponse | null {
  let hlsUrl: string | null = null
  let dashUrl: string | null = null

  // 1. Regex for hls
  const hlsMatch = html.match(/\bhls\s*:\s*['"]([^'"]+\.m3u8[^'"]*)['"]/i)
  if (hlsMatch && hlsMatch[1]) {
    hlsUrl = hlsMatch[1]
  }

  // 2. Regex for dash
  const dashMatch = html.match(/\b(?:dasha|dash)\s*:\s*['"]([^'"]+\.mpd[^'"]*)['"]/i)
  if (dashMatch && dashMatch[1]) {
    dashUrl = dashMatch[1]
  }

  // 3. Fallback url scan
  if (!hlsUrl) {
    const scanMatch = html.match(/https?:\/\/[^"'\s>]+\.m3u8[^"'\s>]*/i)
    if (scanMatch) {
      hlsUrl = scanMatch[0]
    }
  }

  if (hlsUrl) hlsUrl = normalizeStreamUrl(hlsUrl)
  if (dashUrl) dashUrl = normalizeStreamUrl(dashUrl)

  const primaryUrl = hlsUrl || dashUrl
  if (!primaryUrl) return null

  // Extract voices
  let voices: string[] = []
  const audioMatch = html.match(/\baudio\s*:\s*(\{[^}]+\})/i)
  if (audioMatch && audioMatch[1]) {
    try {
      const audioObj = JSON.parse(audioMatch[1])
      voices = extractOrderedVoices(audioObj)
    } catch {}
  }
  if (voices.length === 0) {
    voices = ["Основная дорожка"]
  }

  // Extract subtitles
  let subtitles: CollapsSubtitle[] = []
  const ccMatch = html.match(/\bcc\s*:\s*(\[[^\]]+\])/i)
  if (ccMatch && ccMatch[1]) {
    try {
      const ccArr = JSON.parse(ccMatch[1])
      subtitles = extractSubtitles(ccArr)
    } catch {}
  }

  const playlist: CollapsPlaylist = {
    primaryUrl,
    hlsUrl,
    dashUrl,
    voiceovers: voices,
    subtitles,
  }

  return {
    kind: "movie",
    source: "collaps",
    title,
    headers: {
      Referer: COLLAPS_HEADERS.Referer,
      Origin: COLLAPS_HEADERS.Origin,
      "User-Agent": COLLAPS_HEADERS["User-Agent"],
    },
    playlist,
  }
}

export function parseCollapsHtml(html: string, title: string = "Без названия"): CollapsStreamResponse | null {
  const trimmed = html.trim()
  if (!trimmed) return null

  // 1. Try parsing series
  const seasonsJson = extractSeasonsJson(trimmed)
  if (seasonsJson) {
    const series = parseSeries(seasonsJson, title)
    if (series) return series
  }

  // 2. Try parsing movie
  return parseMovie(trimmed, title)
}

async function queryEmbed(urlStr: string): Promise<string | null> {
  try {
    const res = await fetch(urlStr, {
      headers: {
        "User-Agent": COLLAPS_HEADERS["User-Agent"],
        Referer: COLLAPS_HEADERS.Referer,
        Origin: COLLAPS_HEADERS.Origin,
        Accept: COLLAPS_HEADERS.Accept,
      },
      signal: AbortSignal.timeout(5000),
    })
    if (!res.ok) return null
    return await res.text()
  } catch {
    return null
  }
}

export async function resolveCollapsStream(options: {
  kpId?: number | null
  imdbId?: string | null
  title?: string | null
  isTv?: boolean | null
}): Promise<CollapsStreamResponse | null> {
  const effectiveKp = options.kpId && options.kpId > 0 ? options.kpId : null
  const effectiveImdb = options.imdbId && options.imdbId.trim().length > 0 ? options.imdbId.trim() : null

  if (!effectiveKp && !effectiveImdb) {
    return null
  }

  const cacheKey = `collaps:${effectiveKp ?? ""}:${effectiveImdb ?? ""}:${options.isTv !== undefined ? options.isTv : ""}`
  const cached = collapsCache.get(cacheKey)
  if (cached !== undefined) {
    return cached.result
  }

  const isValidType = (parsed: CollapsStreamResponse): boolean => {
    if (options.isTv !== undefined && options.isTv !== null) {
      if (options.isTv && parsed.kind !== "series") return false
      if (!options.isTv && parsed.kind !== "movie") return false
    }
    return true
  }

  const title = options.title || "Без названия"

  // 1. Try KP ID
  if (effectiveKp) {
    const html = await queryEmbed(`https://api.luxembd.ws/embed/kp/${effectiveKp}`)
    if (html) {
      const parsed = parseCollapsHtml(html, title)
      if (parsed && isValidType(parsed)) {
        collapsCache.set(cacheKey, { result: parsed })
        return parsed
      }
    }
  }

  // 2. Try IMDB ID if KP failed or returned wrong type
  if (effectiveImdb) {
    const html = await queryEmbed(`https://api.luxembd.ws/embed/imdb/${effectiveImdb}`)
    if (html) {
      const parsed = parseCollapsHtml(html, title)
      if (parsed && isValidType(parsed)) {
        collapsCache.set(cacheKey, { result: parsed })
        return parsed
      }
    }
  }

  // Negative cache for 10 minutes to avoid hammering
  collapsCache.set(cacheKey, { result: null }, { ttl: 1000 * 60 * 10 })
  return null
}
