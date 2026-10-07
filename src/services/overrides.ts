import type { MediaDetailsDto, MediaDto } from "../types/models"

export interface MediaArtworkOverrideDto {
  mediaId: string
  kpId?: number | null
  tmdbId?: number | null
  title?: string | null
  posterUrl?: string | null
  logoUrl?: string | null
  backdropUrl?: string | null
  backdropUrls?: string[] | null
  updatedAt?: number
  updatedBy?: string
}

// In-memory persistent map across requests on this instance
const memoryOverrides = new Map<string, MediaArtworkOverrideDto>()

// Remote config loader (from endpoint.json hosted on GitHub raw/Pages)
let lastRemoteFetchTime = 0
const REMOTE_FETCH_COOLDOWN_MS = 1000 * 60 * 5 // 5 minutes

export async function fetchRemoteOverridesIfNeeded(force: boolean = false): Promise<void> {
  const now = Date.now()
  if (!force && now - lastRemoteFetchTime < REMOTE_FETCH_COOLDOWN_MS) {
    return
  }
  lastRemoteFetchTime = now

  const urls = [
    "https://raw.githubusercontent.com/sluvskii/iOS-sloosh/main/endpoint.json",
    "https://sluvskii.github.io/iOS-sloosh/endpoint.json",
  ]

  for (const url of urls) {
    try {
      const res = await fetch(url, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(4000),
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

export function saveOverride(override: MediaArtworkOverrideDto): MediaArtworkOverrideDto {
  saveOverrideToMemory(override)
  return override
}

export function deleteOverride(id: string): boolean {
  const clean = id.trim()
  const found = memoryOverrides.get(clean)
  if (!found) return false

  memoryOverrides.delete(clean)
  if (found.mediaId) memoryOverrides.delete(found.mediaId)
  if (found.tmdbId) {
    memoryOverrides.delete(String(found.tmdbId))
    memoryOverrides.delete(`tmdb_${found.tmdbId}`)
  }
  if (found.kpId) {
    memoryOverrides.delete(String(found.kpId))
    memoryOverrides.delete(`kp_${found.kpId}`)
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
  if (override.backdropUrl) {
    media.backdrop = override.backdropUrl
    media.backdropUrl = override.backdropUrl
  }
}
