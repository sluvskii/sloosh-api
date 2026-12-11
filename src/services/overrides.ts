import { config } from "../config"
import type { MediaDetailsDto, MediaDto } from "../types/models"

export interface MediaArtworkOverrideDto {
  mediaId: string
  kpId?: number | null
  tmdbId?: number | null
  title?: string | null
  posterUrl?: string | null
  textlessPosterUrl?: string | null
  logoUrl?: string | null
  backdropUrl?: string | null
  backdropUrls?: string[] | null
  backdropFocusX?: number | null
  backdropFocusY?: number | null
  updatedAt?: number
  updatedBy?: string
}

// Durable Firebase Realtime Database store for media artwork overrides
const FIREBASE_OVERRIDES_URL = "https://sloosh-77434-default-rtdb.firebaseio.com/media_stats/media_artwork_overrides.json"
const getFirebaseItemUrl = (id: string, authToken?: string) => {
  const base = `https://sloosh-77434-default-rtdb.firebaseio.com/media_stats/media_artwork_overrides/${encodeURIComponent(id)}.json`
  return authToken ? `${base}?auth=${encodeURIComponent(authToken)}` : base
}

// In-memory cache across requests on this instance
const memoryOverrides = new Map<string, MediaArtworkOverrideDto>()

// Remote config loader (single-flight + non-blocking SWR after initial load)
let lastRemoteFetchTime = 0
let lastLocalMutationAt = 0
let hasCompletedInitialFetch = false
let inFlightFetch: Promise<void> | null = null
const REMOTE_FETCH_COOLDOWN_MS = 1000 * 60 // 60 seconds cooldown; refreshes run in background after initial load
const FAILED_RETRY_DELAY_MS = 1000 * 15 // Retry failed remote loads in background after 15 seconds

function indexOverrideIntoMap(target: Map<string, MediaArtworkOverrideDto>, override: MediaArtworkOverrideDto): void {
  const mediaId = String(override.mediaId || "").trim()
  if (mediaId) {
    target.set(mediaId, override)
    target.set(mediaId.replace(/^kp_/, ""), override)
    target.set(mediaId.replace(/^tmdb_/, ""), override)
  }
  if (override.tmdbId && override.tmdbId > 0) {
    target.set(String(override.tmdbId), override)
    target.set(`tmdb_${override.tmdbId}`, override)
  }
  if (override.kpId && override.kpId > 0) {
    target.set(String(override.kpId), override)
    target.set(`kp_${override.kpId}`, override)
  }
}

async function performRemoteOverridesFetch(): Promise<void> {
  const startedAt = Date.now()
  lastRemoteFetchTime = startedAt

  // 1. Primary durable store: Firebase Realtime Database
  let firebaseOk = false
  try {
    const res = await fetch(FIREBASE_OVERRIDES_URL, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(2500),
    })
    if (res.ok) {
      firebaseOk = true
      const data = await res.json() as any
      if (startedAt >= lastLocalMutationAt) {
        if (data && typeof data === "object") {
          const nextMap = new Map<string, MediaArtworkOverrideDto>()
          for (const [_, item] of Object.entries(data)) {
            if (item && typeof item === "object") {
              indexOverrideIntoMap(nextMap, item as MediaArtworkOverrideDto)
            }
          }
          memoryOverrides.clear()
          for (const [k, v] of nextMap) {
            memoryOverrides.set(k, v)
          }
        } else if (data === null) {
          memoryOverrides.clear()
        }
      }
      hasCompletedInitialFetch = true
      return
    }
  } catch (err) {
    console.error("[Overrides] Firebase fetch error:", err)
  }

  // 2. Fallback store: endpoint.json hosted on GitHub raw / Pages
  // Only query GitHub backups if we have no overrides loaded yet; never block or
  // waste outbound bandwidth on transient Firebase blips once memory is warm.
  if (!firebaseOk && memoryOverrides.size === 0) {
    const backupUrls = [
      "https://raw.githubusercontent.com/sluvskii/iOS-sloosh/main/endpoint.json",
      "https://sluvskii.github.io/iOS-sloosh/endpoint.json",
    ]

    for (const url of backupUrls) {
      try {
        const res = await fetch(url, {
          headers: { Accept: "application/json" },
          signal: AbortSignal.timeout(2500),
        })
        if (!res.ok) continue
        const data = await res.json() as any
        if (data && typeof data.mediaOverrides === "object" && data.mediaOverrides !== null) {
          for (const [_, item] of Object.entries(data.mediaOverrides as Record<string, MediaArtworkOverrideDto>)) {
            if (item && typeof item === "object") {
              saveOverrideToMemory(item)
            }
          }
          hasCompletedInitialFetch = true
          return
        }
      } catch {
        // Continue to next backup URL
      }
    }
  }

  // Allow future requests to continue immediately without blocking and retry in background soon.
  hasCompletedInitialFetch = true
  lastRemoteFetchTime = Date.now() - REMOTE_FETCH_COOLDOWN_MS + FAILED_RETRY_DELAY_MS
}

function triggerSingleFlightFetch(): Promise<void> {
  if (!inFlightFetch) {
    inFlightFetch = performRemoteOverridesFetch().finally(() => {
      inFlightFetch = null
    })
  }
  return inFlightFetch
}

export async function fetchRemoteOverridesIfNeeded(force: boolean = false): Promise<void> {
  if (force) {
    return triggerSingleFlightFetch()
  }

  const now = Date.now()
  if (now - lastRemoteFetchTime < REMOTE_FETCH_COOLDOWN_MS && (hasCompletedInitialFetch || memoryOverrides.size > 0)) {
    return
  }

  if (hasCompletedInitialFetch) {
    // Non-blocking SWR: serve in-memory overrides immediately and refresh in background.
    void triggerSingleFlightFetch().catch(() => {})
    return
  }

  // Cold start (first load only): await deduplicated fetch so concurrent requests share one call.
  return triggerSingleFlightFetch()
}

export function resetOverridesStateForTesting(): void {
  memoryOverrides.clear()
  lastRemoteFetchTime = 0
  lastLocalMutationAt = 0
  hasCompletedInitialFetch = false
  inFlightFetch = null
}

function saveOverrideToMemory(override: MediaArtworkOverrideDto): void {
  indexOverrideIntoMap(memoryOverrides, override)
}

const LEGACY_TMDB_PROXY_RE = /^https?:\/\/(?:api\.sloosh\.workers\.dev|api-sloosh\.vercel\.app)\/api\/v1\/images\/tmdb(\/.*)$/i
const RAW_TMDB_IMAGE_RE = /^https?:\/\/image\.tmdb\.org\/t\/p(\/.*)$/i

export function normalizeOverrideImageUrl(url?: string | null): string | undefined {
  if (!url) return undefined
  const trimmed = url.trim()
  if (!trimmed) return undefined
  const activeBase = config.tmdb.imageBaseUrl.replace(/\/+$/, "")
  const proxyMatch = trimmed.match(LEGACY_TMDB_PROXY_RE)
  if (proxyMatch) {
    return `${activeBase}${proxyMatch[1]}`
  }
  const tmdbMatch = trimmed.match(RAW_TMDB_IMAGE_RE)
  if (tmdbMatch) {
    return `${activeBase}${tmdbMatch[1]}`
  }
  return trimmed
}

export async function saveOverride(override: MediaArtworkOverrideDto, authToken?: string): Promise<MediaArtworkOverrideDto> {
  lastLocalMutationAt = Date.now()
  saveOverrideToMemory(override)

  const cleanId = String(override.mediaId || override.tmdbId || override.kpId || "").trim()
  if (cleanId) {
    try {
      const res = await fetch(getFirebaseItemUrl(cleanId, authToken), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(override),
        signal: AbortSignal.timeout(4000),
      })
      if (!res.ok) {
        console.error("[Overrides] Firebase PUT failed:", res.status)
      }
    } catch (err) {
      console.error("[Overrides] Error saving override to Firebase RTDB:", err)
    }
  }
  return override
}

export async function deleteOverride(id: string, authToken?: string): Promise<boolean> {
  lastLocalMutationAt = Date.now()
  const clean = id.trim()
  const found = memoryOverrides.get(clean)

  memoryOverrides.delete(clean)
  if (found?.mediaId) memoryOverrides.delete(found.mediaId)
  if (found?.tmdbId) {
    memoryOverrides.delete(String(found.tmdbId))
    memoryOverrides.delete(`tmdb_${found.tmdbId}`)
  }
  if (found?.kpId) {
    memoryOverrides.delete(String(found.kpId))
    memoryOverrides.delete(`kp_${found.kpId}`)
  }

  try {
    const res = await fetch(getFirebaseItemUrl(clean, authToken), {
      method: "DELETE",
      signal: AbortSignal.timeout(4000),
    })
    if (!res.ok) {
      console.error("[Overrides] Firebase DELETE failed:", res.status)
    }
  } catch (err) {
    console.error("[Overrides] Error deleting override from Firebase RTDB:", err)
  }
  return true
}

export function getOverride(id?: string | number, tmdbId?: number | null, kpId?: number | null): MediaArtworkOverrideDto | undefined {
  if (id !== undefined && id !== null) {
    const sId = String(id).trim()
    const found = memoryOverrides.get(sId) || memoryOverrides.get(sId.replace(/^kp_/, "")) || memoryOverrides.get(sId.replace(/^tmdb_/, ""))
    if (found) return found
  }
  if (tmdbId && tmdbId > 0) {
    const found = memoryOverrides.get(String(tmdbId)) || memoryOverrides.get(`tmdb_${tmdbId}`)
    if (found) return found
  }
  if (kpId && kpId > 0) {
    const found = memoryOverrides.get(String(kpId)) || memoryOverrides.get(`kp_${kpId}`)
    if (found) return found
  }
  return undefined
}

export function getAllOverrides(): Record<string, MediaArtworkOverrideDto> {
  const result: Record<string, MediaArtworkOverrideDto> = {}
  for (const [key, value] of memoryOverrides.entries()) {
    const primaryKey = value.mediaId || (value.tmdbId ? String(value.tmdbId) : key)
    if (!result[primaryKey]) {
      result[primaryKey] = value
    }
  }
  return result
}

export function applyOverridesToDetails(details: MediaDetailsDto): void {
  if (!details) return
  const tmdb = details.externalIds?.tmdb || (details as any).ids?.tmdb
  const kp = details.externalIds?.kp || (details as any).ids?.kp
  const override = getOverride(details.id, tmdb, kp)
  if (!override) return

  const logoUrl = normalizeOverrideImageUrl(override.logoUrl)
  const posterUrl = normalizeOverrideImageUrl(override.posterUrl)
  const textlessPosterUrl = normalizeOverrideImageUrl(override.textlessPosterUrl)
  const backdropUrl = normalizeOverrideImageUrl(override.backdropUrl)

  if (logoUrl) {
    details.logo = logoUrl
  }
  if (posterUrl) {
    details.poster = posterUrl
    details.posterUrl = posterUrl
  }
  if (textlessPosterUrl) {
    details.textlessPoster = textlessPosterUrl
    details.textlessPosterUrl = textlessPosterUrl
  }
  if (backdropUrl) {
    details.backdrop = backdropUrl
    details.backdropUrl = backdropUrl
  }
  if (override.backdropUrls && Array.isArray(override.backdropUrls) && override.backdropUrls.length > 0) {
    const normalizedBackdrops = override.backdropUrls
      .map((u) => normalizeOverrideImageUrl(u))
      .filter((u): u is string => Boolean(u))
    if (normalizedBackdrops.length > 0) {
      details.backdrops = normalizedBackdrops
    }
  } else if (backdropUrl) {
    if (details.backdrops && Array.isArray(details.backdrops)) {
      const existing = details.backdrops.filter(b => b !== backdropUrl)
      details.backdrops = [backdropUrl, ...existing]
    } else {
      details.backdrops = [backdropUrl]
    }
  }
  if (override.backdropFocusX !== undefined && override.backdropFocusX !== null) {
    details.backdropFocusX = override.backdropFocusX
  }
  if (override.backdropFocusY !== undefined && override.backdropFocusY !== null) {
    details.backdropFocusY = override.backdropFocusY
  }
}

export function applyOverridesToMedia(media: MediaDto): void {
  if (!media) return
  const tmdb = (media as any).tmdbId || (media as any).externalIds?.tmdb
  const kp = (media as any).kpId || (media as any).externalIds?.kp
  const override = getOverride(media.id, tmdb, kp)
  if (!override) return

  const posterUrl = normalizeOverrideImageUrl(override.posterUrl)
  const textlessPosterUrl = normalizeOverrideImageUrl(override.textlessPosterUrl)
  const backdropUrl = normalizeOverrideImageUrl(override.backdropUrl)
  const logoUrl = normalizeOverrideImageUrl(override.logoUrl)

  if (posterUrl) {
    media.poster = posterUrl
    media.posterUrl = posterUrl
  }
  if (textlessPosterUrl) {
    media.textlessPoster = textlessPosterUrl
    media.textlessPosterUrl = textlessPosterUrl
  }
  if (backdropUrl) {
    media.backdrop = backdropUrl
    media.backdropUrl = backdropUrl
  }
  if (logoUrl) {
    media.logo = logoUrl
  }
}

export function applyOverridesToMediaResponse(response: any): void {
  if (!response) return
  const items = response.items || response.results || []
  if (Array.isArray(items)) {
    for (const item of items) {
      applyOverridesToMedia(item)
    }
  }
}

