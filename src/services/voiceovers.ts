import { LRUCache } from "lru-cache"
import { config } from "../config"
import { getRuntimeAdapters } from "./runtimeAdapters"

export type VoiceoverVoteMode = "explicit" | "auto"

export interface VoiceoverEntryRecord {
  canonicalKey: string
  displayName: string
  votes: number
  explicitVotes: number
  seededVotes?: number
  score: number
  updatedAtMs: number
}

export interface UserVoiceoverVoteRecord {
  canonicalKey: string
  displayName: string
  mode: VoiceoverVoteMode
  updatedAtMs: number
}

export interface MediaVoiceoverStoreRecord {
  mediaKey: string
  voices: Record<string, VoiceoverEntryRecord>
  userVotes: Record<string, UserVoiceoverVoteRecord>
  seededFromRtdb?: boolean
  updatedAtMs: number
}

export interface RankedVoiceoverItem {
  voice: string
  votes: number
  explicitVotes: number
  score: number
  isTop: boolean
}

export interface VoiceoverStatsPayload {
  mediaKey: string
  totalVotes: number
  topVoice: string | null
  ranking: RankedVoiceoverItem[]
  updatedAtMs: number
}

const VOICEOVER_KV_PREFIX = "voiceover:media:v1:"
const VOICEOVER_TTL_SEC = 180 * 24 * 60 * 60 // 180 days
const MAX_STORED_USERS_PER_MEDIA = 500
const RTDB_TIMEOUT_MS = 1200

const memoryStore = new LRUCache<string, MediaVoiceoverStoreRecord>({
  max: 1000,
  ttl: 30 * 60 * 1000,
})

const inFlightLoads = new Map<string, Promise<MediaVoiceoverStoreRecord>>()
const mediaMutationLocks = new Map<string, Promise<void>>()

async function withMediaLock<T>(mediaKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = mediaMutationLocks.get(mediaKey) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const queued = prev.then(() => gate, () => gate)
  mediaMutationLocks.set(mediaKey, queued)
  try {
    await prev
    return await fn()
  } finally {
    release()
    if (mediaMutationLocks.get(mediaKey) === queued) {
      mediaMutationLocks.delete(mediaKey)
    }
  }
}

let rtdbConsecutiveFailures = 0
let rtdbCircuitOpenUntil = 0

function isRtdbAvailable(): boolean {
  return Date.now() >= rtdbCircuitOpenUntil
}

function recordRtdbFailure(): void {
  rtdbConsecutiveFailures += 1
  if (rtdbConsecutiveFailures >= 3) {
    rtdbCircuitOpenUntil = Date.now() + 30_000
  }
}

export function sanitizeMediaKey(raw: string): string | null {
  const trimmed = (raw || "").trim()
  if (!trimmed || trimmed.length > 80) return null
  if (!/^[a-zA-Z0-9_-]{2,80}$/.test(trimmed)) return null
  return trimmed
}

export function isPlaceholderVoiceoverName(raw: string): boolean {
  const lower = raw.trim().toLowerCase()
  if (!lower) return true
  if (lower.includes("субтитр") || lower.includes("subtitle")) {
    return true
  }
  if (
    lower === "авто" ||
    lower === "auto" ||
    lower === "неизвестно" ||
    lower === "unknown" ||
    lower === "default" ||
    lower === "по умолчанию" ||
    lower === "выбрать"
  ) {
    return true
  }
  if (/^(дорожка|track|audio|аудио|rus|eng|ukr)\s*#?\d+$/i.test(lower)) {
    return true
  }
  return false
}

interface CanonicalAlias {
  key: string
  displayName: string
  match: (lower: string) => boolean
}

const CANONICAL_ALIASES: CanonicalAlias[] = [
  {
    key: "red_head_sound",
    displayName: "Red Head Sound",
    match: (l) => l.includes("red head sound") || /\brhs\b/.test(l),
  },
  {
    key: "pifagor",
    displayName: "Пифагор",
    match: (l) => l.includes("пифагор") || l.includes("pifagor"),
  },
  {
    key: "nevafilm",
    displayName: "Невафильм",
    match: (l) => l.includes("невафильм") || l.includes("nevafilm"),
  },
  {
    key: "flarrow_films",
    displayName: "Flarrow Films",
    match: (l) => l.includes("flarrow"),
  },
  {
    key: "moviedalen",
    displayName: "MovieDalen",
    match: (l) => l.includes("moviedalen"),
  },
  {
    key: "lostfilm",
    displayName: "LostFilm",
    match: (l) => l.includes("lostfilm") || l.includes("лостфильм"),
  },
  {
    key: "hdrezka",
    displayName: "HDRezka Studio",
    match: (l) => l.includes("hdrezka") || l.includes("хдрезка"),
  },
  {
    key: "kubik_v_kube",
    displayName: "Кубик в кубе",
    match: (l) => l.includes("кубик в кубе") || l.includes("kubik"),
  },
  {
    key: "alexfilm",
    displayName: "AlexFilm",
    match: (l) => l.includes("alexfilm") || l.includes("алексфильм"),
  },
  {
    key: "tvshows",
    displayName: "TVShows",
    match: (l) => l.includes("tvshows"),
  },
  {
    key: "jaskier",
    displayName: "Jaskier",
    match: (l) => l.includes("jaskier") || l.includes("яскьер"),
  },
  {
    key: "newstudio",
    displayName: "NewStudio",
    match: (l) => l.includes("newstudio"),
  },
  {
    key: "anilibria",
    displayName: "AniLibria",
    match: (l) => l.includes("anilibria") || l.includes("анилибрия"),
  },
  {
    key: "studioband",
    displayName: "Студийная Банда",
    match: (l) => l.includes("студийная банда") || l.includes("studioband") || l.includes("studio band"),
  },
  {
    key: "anidub",
    displayName: "AniDUB",
    match: (l) => l.includes("anidub") || l.includes("анидаб"),
  },
  {
    key: "baibako",
    displayName: "BaibaKo",
    match: (l) => l.includes("baibako") || l.includes("байбако"),
  },
  {
    key: "amedia",
    displayName: "Amedia",
    match: (l) => /\bamedia\b/.test(l) || l.includes("амедиа"),
  },
  {
    key: "novamedia",
    displayName: "NovaMedia",
    match: (l) => l.includes("novamedia") || l.includes("новамедиа"),
  },
  {
    key: "kuraj",
    displayName: "Кураж-Бамбей",
    match: (l) => l.includes("кураж"),
  },
  {
    key: "kravec",
    displayName: "Кравец-Рекордз",
    match: (l) => l.includes("кравец"),
  },
  {
    key: "coldfilm",
    displayName: "ColdFilm",
    match: (l) => l.includes("coldfilm") || l.includes("колдфильм"),
  },
  {
    key: "rudub",
    displayName: "RuDub",
    match: (l) => /\brudub\b/.test(l) || l.includes("рудаб"),
  },
  {
    key: "dms",
    displayName: "Dragon Money Studio",
    match: (l) => l.includes("dragon money") || /\bdms\b/.test(l),
  },
  {
    key: "leproduction",
    displayName: "LE-Production",
    match: (l) => l.includes("le-production") || l.includes("leproduction") || l.includes("лепродакшн"),
  },
  {
    key: "softbox",
    displayName: "SoftBox",
    match: (l) => l.includes("softbox") || l.includes("софтбокс"),
  },
  {
    key: "kirillitsa",
    displayName: "Кириллица",
    match: (l) => l.includes("кириллица") || l.includes("kirillitsa"),
  },
  {
    key: "dub_generic",
    displayName: "Дубляж",
    match: (l) => {
      const bare = l
        .replace(/\((?:russian|русский|rus|ru)\)/gi, "")
        .replace(/\b(?:movie\s+dubbing|dubbing|dub)\b/gi, "дубляж")
        .replace(/\s+/g, " ")
        .trim()
      return (
        bare === "дубляж" ||
        bare === "дублированный" ||
        bare === "полное дублирование" ||
        bare === "русский дубляж" ||
        bare === "официальный дубляж" ||
        bare === "дублирование"
      )
    },
  },
  {
    key: "original_en",
    displayName: "Eng.Original",
    match: (l) =>
      (l === "оригинал" ||
        l === "original" ||
        l === "eng.original" ||
        l === "english original") &&
      !l.includes("commentary"),
  },
]

export function canonicalizeVoiceoverName(
  raw: string
): { canonicalKey: string; displayName: string } | null {
  const cleaned = (raw || "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  if (!cleaned || cleaned.length > 96 || isPlaceholderVoiceoverName(cleaned)) {
    return null
  }
  const lower = cleaned.toLowerCase()
  for (const alias of CANONICAL_ALIASES) {
    if (alias.match(lower)) {
      return { canonicalKey: alias.key, displayName: alias.displayName }
    }
  }
  const fallbackKey = lower
    .replace(/[^a-zа-яё0-9]+/gi, "_")
    .replace(/^_+|_+$/g, "")
  if (!fallbackKey) return null
  return {
    canonicalKey: fallbackKey,
    displayName: cleaned,
  }
}

export function encodeRtdbSafeKey(raw: string): string {
  return raw
    .replace(/\./g, "_dot_")
    .replace(/\//g, "_slash_")
    .replace(/\$/g, "_dlr_")
    .replace(/#/g, "_hash_")
    .replace(/\[/g, "_lb_")
    .replace(/\]/g, "_rb_")
}

export function decodeRtdbSafeKey(key: string): string {
  return key
    .replace(/_dot_/g, ".")
    .replace(/_slash_/g, "/")
    .replace(/_dlr_/g, "$")
    .replace(/_hash_/g, "#")
    .replace(/_lb_/g, "[")
    .replace(/_rb_/g, "]")
}

async function fetchRtdbTranslations(
  mediaKey: string,
  idToken?: string
): Promise<{ counts: Record<string, number> | null; ok: boolean }> {
  if (!idToken || process.env.NODE_ENV === "test") {
    return { counts: null, ok: true }
  }
  if (!isRtdbAvailable()) {
    return { counts: null, ok: false }
  }
  try {
    const url = `https://${config.firebaseProjectId}-default-rtdb.firebaseio.com/media_stats/${encodeURIComponent(
      mediaKey
    )}/translations.json?auth=${encodeURIComponent(idToken)}`
    const res = await fetch(url, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(RTDB_TIMEOUT_MS),
    })
    if (!res.ok) {
      recordRtdbFailure()
      return { counts: null, ok: false }
    }
    rtdbConsecutiveFailures = 0
    const parsed = (await res.json()) as Record<string, unknown> | null
    if (!parsed || typeof parsed !== "object") return { counts: null, ok: true }
    const counts: Record<string, number> = {}
    for (const [k, v] of Object.entries(parsed)) {
      const n = typeof v === "number" ? v : Number(v)
      if (Number.isFinite(n) && n > 0) {
        counts[k] = Math.floor(n)
      }
    }
    return { counts, ok: true }
  } catch {
    recordRtdbFailure()
    return { counts: null, ok: false }
  }
}

async function syncVoteCountToRtdb(
  mediaKey: string,
  displayName: string,
  votes: number,
  idToken?: string
): Promise<void> {
  if (!idToken || !isRtdbAvailable() || process.env.NODE_ENV === "test") {
    return
  }
  const safeKey = encodeRtdbSafeKey(displayName)
  if (!safeKey) return
  try {
    const url = `https://${config.firebaseProjectId}-default-rtdb.firebaseio.com/media_stats/${encodeURIComponent(
      mediaKey
    )}/translations/${encodeURIComponent(safeKey)}.json?auth=${encodeURIComponent(idToken)}`
    const clampedVotes = Math.max(0, Math.floor(votes))
    const res = await fetch(url, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(clampedVotes),
      signal: AbortSignal.timeout(RTDB_TIMEOUT_MS),
    })
    if (!res.ok) {
      recordRtdbFailure()
    } else {
      rtdbConsecutiveFailures = 0
    }
  } catch {
    recordRtdbFailure()
  }
}

async function loadMediaRecord(
  mediaKey: string,
  idToken?: string
): Promise<MediaVoiceoverStoreRecord> {
  const mem = memoryStore.get(mediaKey)
  if (mem) {
    return mem
  }

  const existing = inFlightLoads.get(mediaKey)
  if (existing) {
    return existing
  }

  const promise = (async (): Promise<MediaVoiceoverStoreRecord> => {
    const kv = getRuntimeAdapters().kvStore
    if (kv) {
      const fromKv = await kv.getJson<MediaVoiceoverStoreRecord>(`${VOICEOVER_KV_PREFIX}${mediaKey}`).catch(() => null)
      if (fromKv && typeof fromKv === "object" && fromKv.voices) {
        memoryStore.set(mediaKey, fromKv)
        return fromKv
      }
    }

    const now = Date.now()
    const record: MediaVoiceoverStoreRecord = {
      mediaKey,
      voices: {},
      userVotes: {},
      seededFromRtdb: false,
      updatedAtMs: now,
    }

    const rtdbResult = await fetchRtdbTranslations(mediaKey, idToken)
    if (rtdbResult.counts) {
      record.seededFromRtdb = true
      for (const [rawVoiceKey, count] of Object.entries(rtdbResult.counts)) {
        const voiceName = decodeRtdbSafeKey(rawVoiceKey)
        const canon = canonicalizeVoiceoverName(voiceName)
        if (!canon) continue
        const existingEntry = record.voices[canon.canonicalKey]
        if (existingEntry) {
          existingEntry.votes += count
          existingEntry.seededVotes = (existingEntry.seededVotes ?? 0) + count
          existingEntry.score += count * 1.5
        } else {
          record.voices[canon.canonicalKey] = {
            canonicalKey: canon.canonicalKey,
            displayName: canon.displayName,
            votes: count,
            explicitVotes: 0,
            seededVotes: count,
            score: count * 1.5,
            updatedAtMs: now,
          }
        }
      }
      if (kv && Object.keys(record.voices).length > 0) {
        void kv.setJson(`${VOICEOVER_KV_PREFIX}${mediaKey}`, record, VOICEOVER_TTL_SEC).catch(() => {})
      }
    }

    // If RTDB seed failed transiently, cache empty placeholder only briefly (30s) instead of 30m
    memoryStore.set(mediaKey, record, rtdbResult.ok ? undefined : { ttl: 30_000 })
    return record
  })().finally(() => {
    inFlightLoads.delete(mediaKey)
  })

  inFlightLoads.set(mediaKey, promise)
  return promise
}

async function persistMediaRecord(record: MediaVoiceoverStoreRecord): Promise<void> {
  const userIds = Object.keys(record.userVotes)
  if (userIds.length > MAX_STORED_USERS_PER_MEDIA) {
    userIds.sort((a, b) => record.userVotes[a].updatedAtMs - record.userVotes[b].updatedAtMs)
    const excess = userIds.length - MAX_STORED_USERS_PER_MEDIA
    for (let i = 0; i < excess; i++) {
      delete record.userVotes[userIds[i]]
    }
  }
  memoryStore.set(record.mediaKey, record)
  const kv = getRuntimeAdapters().kvStore
  if (kv) {
    await kv.setJson(`${VOICEOVER_KV_PREFIX}${record.mediaKey}`, record, VOICEOVER_TTL_SEC).catch(() => {})
  }
}

export function buildVoiceoverStatsPayload(record: MediaVoiceoverStoreRecord): VoiceoverStatsPayload {
  const entries = Object.values(record.voices)
    .filter((entry) => entry.votes > 0 && entry.score > 0)
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score
      if (b.votes !== a.votes) return b.votes - a.votes
      if (b.updatedAtMs !== a.updatedAtMs) return b.updatedAtMs - a.updatedAtMs
      return a.displayName.localeCompare(b.displayName)
    })

  const totalVotes = entries.reduce((sum, item) => sum + item.votes, 0)
  const topQualified =
    entries.length > 0 &&
    (entries[0].explicitVotes >= 1 || (entries[0].seededVotes ?? 0) >= 2)
      ? entries[0].displayName
      : null

  const ranking: RankedVoiceoverItem[] = entries.slice(0, 20).map((entry, idx) => ({
    voice: entry.displayName,
    votes: entry.votes,
    explicitVotes: entry.explicitVotes,
    score: Math.round(entry.score * 100) / 100,
    isTop: idx === 0 && topQualified !== null,
  }))

  return {
    mediaKey: record.mediaKey,
    totalVotes,
    topVoice: topQualified,
    ranking,
    updatedAtMs: record.updatedAtMs,
  }
}

export async function getVoiceoverStats(
  rawMediaKey: string,
  idToken?: string
): Promise<VoiceoverStatsPayload | null> {
  const mediaKey = sanitizeMediaKey(rawMediaKey)
  if (!mediaKey) return null
  const record = await loadMediaRecord(mediaKey, idToken)
  return buildVoiceoverStatsPayload(record)
}

export async function recordVoiceoverVote(params: {
  mediaKey: string
  voiceName: string
  uid: string
  mode?: VoiceoverVoteMode
  idToken?: string
}): Promise<VoiceoverStatsPayload | null> {
  const mediaKey = sanitizeMediaKey(params.mediaKey)
  if (!mediaKey || !params.uid) return null

  const canon = canonicalizeVoiceoverName(params.voiceName)
  if (!canon) return null

  const mode: VoiceoverVoteMode = params.mode === "explicit" ? "explicit" : "auto"
  return withMediaLock(mediaKey, async () => {
    const record = await loadMediaRecord(mediaKey, params.idToken)
    const now = Date.now()

    const prevUserVote = record.userVotes[params.uid]
    // Never downgrade or override an explicit user selection with a passive auto-play ping
    if (prevUserVote && prevUserVote.mode === "explicit" && mode === "auto") {
      return buildVoiceoverStatsPayload(record)
    }

    // Same canonical choice and same/lower strength: just bump timestamp without inflating votes
    if (prevUserVote && prevUserVote.canonicalKey === canon.canonicalKey) {
      if (prevUserVote.mode === "auto" && mode === "explicit") {
        const entry = record.voices[canon.canonicalKey]
        if (entry) {
          entry.explicitVotes += 1
          entry.score += 1
          entry.updatedAtMs = now
        }
        prevUserVote.mode = "explicit"
        prevUserVote.updatedAtMs = now
        record.updatedAtMs = now
        await persistMediaRecord(record)
      }
      return buildVoiceoverStatsPayload(record)
    }

    // Switching vote from previous voiceover on this title -> transfer cleanly
    let decrementedEntry: VoiceoverEntryRecord | undefined
    if (prevUserVote) {
      const prevEntry = record.voices[prevUserVote.canonicalKey]
      if (prevEntry) {
        const prevWeight = prevUserVote.mode === "explicit" ? 2 : 1
        prevEntry.votes = Math.max(0, prevEntry.votes - 1)
        if (prevUserVote.mode === "explicit") {
          prevEntry.explicitVotes = Math.max(0, prevEntry.explicitVotes - 1)
        }
        prevEntry.score = Math.max(0, prevEntry.score - prevWeight)
        prevEntry.updatedAtMs = now
        decrementedEntry = prevEntry
        if (prevEntry.votes === 0) {
          delete record.voices[prevUserVote.canonicalKey]
        }
      }
    }

    const weight = mode === "explicit" ? 2 : 1
    const currentEntry = record.voices[canon.canonicalKey]
    if (currentEntry) {
      currentEntry.votes += 1
      if (mode === "explicit") currentEntry.explicitVotes += 1
      currentEntry.score += weight
      currentEntry.updatedAtMs = now
    } else {
      record.voices[canon.canonicalKey] = {
        canonicalKey: canon.canonicalKey,
        displayName: canon.displayName,
        votes: 1,
        explicitVotes: mode === "explicit" ? 1 : 0,
        score: weight,
        updatedAtMs: now,
      }
    }

    record.userVotes[params.uid] = {
      canonicalKey: canon.canonicalKey,
      displayName: canon.displayName,
      mode,
      updatedAtMs: now,
    }
    record.updatedAtMs = now

    await persistMediaRecord(record)

    // Async write-through to Firebase RTDB so data stays durable even across Redis restarts
    const updatedEntry = record.voices[canon.canonicalKey]
    if (updatedEntry && params.idToken) {
      void syncVoteCountToRtdb(mediaKey, updatedEntry.displayName, updatedEntry.votes, params.idToken)
    }
    if (decrementedEntry && params.idToken) {
      void syncVoteCountToRtdb(mediaKey, decrementedEntry.displayName, decrementedEntry.votes, params.idToken)
    }

    return buildVoiceoverStatsPayload(record)
  })
}

export function resetVoiceoverMemoryCacheForTesting(): void {
  memoryStore.clear()
  inFlightLoads.clear()
  mediaMutationLocks.clear()
  rtdbConsecutiveFailures = 0
  rtdbCircuitOpenUntil = 0
}
