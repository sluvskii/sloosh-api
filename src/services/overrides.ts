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

// Remote config loader
let lastRemoteFetchTime = 0
const REMOTE_FETCH_COOLDOWN_MS = 1000 * 5 // 5 seconds cooldown for rapid cross-instance edge synchronization

export async function fetchRemoteOverridesIfNeeded(force: boolean = false): Promise<void> {
  const now = Date.now()
  if (!force && now - lastRemoteFetchTime < REMOTE_FETCH_COOLDOWN_MS && memoryOverrides.size > 0) {
    return
  }
  lastRemoteFetchTime = now

  // 1. Primary durable store: Firebase Realtime Database
  try {
    const res = await fetch(FIREBASE_OVERRIDES_URL, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(3500),
    })
    if (res.ok) {
      const data = await res.json() as any
      if (data && typeof data === "object") {
        for (const [_, item] of Object.entries(data)) {
          if (item && typeof item === "object") {
            saveOverrideToMemory(item as MediaArtworkOverrideDto)
          }
        }
        return
      }
    }
  } catch (err) {
    console.error("[Overrides] Firebase fetch error:", err)
  }

  // 2. Fallback store: endpoint.json hosted on GitHub raw / Pages
  const backupUrls = [
    "https://raw.githubusercontent.com/sluvskii/iOS-sloosh/main/endpoint.json",
    "https://sluvskii.github.io/iOS-sloosh/endpoint.json",
  ]

  for (const url of backupUrls) {
    try {
      const res = await fetch(url, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(3000),
      })
      if (!res.ok) continue
      const data = await res.json() as any
      if (data && typeof data.mediaOverrides === "object" && data.mediaOverrides !== null) {
        for (const [_, item] of Object.entries(data.mediaOverrides as Record<string, MediaArtworkOverrideDto>)) {
          if (item && typeof item === "object") {
            saveOverrideToMemory(item)
          }
        }
        break
      }
    } catch {
      // Continue to next backup URL
    }
  }
}

function saveOverrideToMemory(override: MediaArtworkOverrideDto): void {
  const mediaId = String(override.mediaId || "").trim()
  if (mediaId) {
    memoryOverrides.set(mediaId, override)
    memoryOverrides.set(mediaId.replace(/^kp_/, ""), override)
    memoryOverrides.set(mediaId.replace(/^tmdb_/, ""), override)
  }
  if (override.tmdbId && override.tmdbId > 0) {
    memoryOverrides.set(String(override.tmdbId), override)
    memoryOverrides.set(`tmdb_${override.tmdbId}`, override)
  }
  if (override.kpId && override.kpId > 0) {
    memoryOverrides.set(String(override.kpId), override)
    memoryOverrides.set(`kp_${override.kpId}`, override)
  }
}

export async function saveOverride(override: MediaArtworkOverrideDto, authToken?: string): Promise<MediaArtworkOverrideDto> {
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

  if (override.logoUrl) {
    details.logo = override.logoUrl
  }
  if (override.posterUrl) {
    details.poster = override.posterUrl
    details.posterUrl = override.posterUrl
  }
  if (override.textlessPosterUrl) {
    details.textlessPoster = override.textlessPosterUrl
    details.textlessPosterUrl = override.textlessPosterUrl
  }
  if (override.backdropUrl) {
    details.backdrop = override.backdropUrl
    details.backdropUrl = override.backdropUrl
  }
  if (override.backdropUrls && Array.isArray(override.backdropUrls) && override.backdropUrls.length > 0) {
    details.backdrops = override.backdropUrls
  } else if (override.backdropUrl) {
    if (details.backdrops && Array.isArray(details.backdrops)) {
      const existing = details.backdrops.filter(b => b !== override.backdropUrl)
      details.backdrops = [override.backdropUrl, ...existing]
    } else {
      details.backdrops = [override.backdropUrl]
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

  if (override.posterUrl) {
    media.poster = override.posterUrl
    media.posterUrl = override.posterUrl
  }
  if (override.textlessPosterUrl) {
    media.textlessPoster = override.textlessPosterUrl
    media.textlessPosterUrl = override.textlessPosterUrl
  }
  if (override.backdropUrl) {
    media.backdrop = override.backdropUrl
    media.backdropUrl = override.backdropUrl
  }
  if (override.logoUrl) {
    media.logo = override.logoUrl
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

