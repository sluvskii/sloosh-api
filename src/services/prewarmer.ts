import {
  getInternalRevalidateHeaderValue,
  getRuntimeAdapters,
  INTERNAL_REVALIDATE_HEADER,
  type ImageDiskCacheAdapter,
} from "./runtimeAdapters"
import { fetchRemoteOverridesIfNeeded } from "./overrides"

export interface SwipeMovieCandidate {
  id: string
  mediaType: "movie" | "tv"
  title: string
  originalTitle?: string
  posterUrl?: string
  backdropUrl?: string
  year?: number
  rating?: number
  genres?: string[]
  overview?: string
}

export interface PrewarmerStatus {
  enabled: boolean
  running: boolean
  cyclesCompleted: number
  lastCycleAt: number | null
  lastDurationMs: number | null
  lastWarmedRoutes: number
  lastWarmedImages: number
  lastSkippedImages: number
  lastLagPauses: number
  swipeDeckSize: number
}

export interface PrewarmerOptions {
  appFetch: (request: Request) => Promise<Response>
  imageCache?: ImageDiskCacheAdapter | null
  initialDelayMs?: number
  cycleIntervalMs?: number
  routeDelayMs?: number
  imageDelayMs?: number
  maxImagesPerCycle?: number
  maxImageCacheFillRatio?: number
  maxEventLoopLagMs?: number
  internalBaseUrl?: string
}

export const PREWARM_ROUTES: ReadonlyArray<{ path: string; includePosters: boolean }> = [
  { path: "/api/v1/categories", includePosters: false },
  { path: "/api/v1/trending?page=1&window=week", includePosters: true },
  { path: "/api/v1/movies/popular?page=1", includePosters: true },
  { path: "/api/v1/tv/popular?page=1", includePosters: true },
  { path: "/api/v1/movies/top-rated?page=1", includePosters: true },
  { path: "/api/v1/tv/top-rated?page=1", includePosters: true },
  { path: "/api/v1/cartoons?page=1", includePosters: true },
  { path: "/api/v1/anime?order=popular&page=1", includePosters: true },
  { path: "/api/v1/anime?order=top&page=1", includePosters: false },
  { path: "/api/v1/trending?page=2&window=week", includePosters: false },
  { path: "/api/v1/movies/popular?page=2", includePosters: false },
  { path: "/api/v1/tv/popular?page=2", includePosters: false },
  { path: "/api/v1/movies/top-rated?page=2", includePosters: false },
]

// Shared warm snapshot used by Watch Party Swipe Rooms so opening a room costs 0 extra TMDB calls.
const warmSwipeCandidates = new Map<string, SwipeMovieCandidate>()

export function getWarmSwipeCandidates(
  category: "all" | "movie" | "tv" | "anime" = "all",
  limit = 24
): SwipeMovieCandidate[] {
  const all = Array.from(warmSwipeCandidates.values())
  let filtered = all.filter((item) => {
    if (category === "movie") return item.mediaType === "movie"
    if (category === "tv") return item.mediaType === "tv"
    if (category === "anime") {
      return (item.genres || []).some((g) => g.toLowerCase().includes("аниме"))
    }
    return true
  })
  if (category === "anime" && filtered.length < 6) {
    filtered = all.filter((item) =>
      (item.genres || []).some((g) => g.toLowerCase().includes("аниме") || g.toLowerCase().includes("мульт"))
    )
  }
  const source = filtered.length >= 6 ? filtered : all
  // Shuffle deterministically-lightly using Fisher-Yates so repeated rooms get fresh order
  const copy = source.slice()
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[copy[i], copy[j]] = [copy[j], copy[i]]
  }
  return copy.slice(0, Math.max(1, Math.min(40, limit)))
}

export function clearWarmSwipeCandidatesForTesting(): void {
  warmSwipeCandidates.clear()
}

export function buildUpstreamImageKeyFromProxyPath(proxyPath: string): string | null {
  const match = proxyPath.match(/^\/api\/v1\/images\/tmdb\/(w185|w342|w500|w780|w1280|original)(\/.+)$/)
  if (!match) return null
  return `https://image.tmdb.org/t/p/${match[1]}${match[2]}`
}

export function normalizeImageProxyPath(rawUrl: unknown): string | null {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null
  try {
    const parsed = new URL(rawUrl.trim(), "https://api.slooshapp.ru")
    if (!parsed.pathname.startsWith("/api/v1/images/tmdb/")) {
      return null
    }
    return parsed.pathname
  } catch {
    return null
  }
}

export function extractPrewarmPosterPaths(payloadJson: unknown, limitPerResponse = 16): string[] {
  if (!payloadJson || typeof payloadJson !== "object") return []
  const root = payloadJson as any
  const data = root.data ?? root
  const list: any[] = Array.isArray(data?.items)
    ? data.items
    : Array.isArray(data?.results)
      ? data.results
      : []

  const paths: string[] = []
  const seen = new Set<string>()
  for (const item of list) {
    if (!item || typeof item !== "object") continue
    const candidate = normalizeImageProxyPath(item.poster ?? item.posterUrl)
    if (candidate && !seen.has(candidate)) {
      seen.add(candidate)
      paths.push(candidate)
      if (paths.length >= limitPerResponse) break
    }
  }
  return paths
}

function captureSwipeCandidatesFromPayload(payloadJson: unknown): void {
  if (!payloadJson || typeof payloadJson !== "object") return
  const root = payloadJson as any
  const data = root.data ?? root
  const list: any[] = Array.isArray(data?.items)
    ? data.items
    : Array.isArray(data?.results)
      ? data.results
      : []

  const todayIso = new Date().toISOString().slice(0, 10)

  for (const item of list) {
    if (!item || typeof item !== "object") continue
    const rawId = typeof item.id === "string" || typeof item.id === "number" ? String(item.id).trim() : ""
    const title = typeof item.title === "string" ? item.title.trim() : typeof item.name === "string" ? item.name.trim() : ""
    if (!rawId || !title) continue

    // Skip unreleased future announcements (e.g. theatrical pre-release entries) that have no playable streams yet
    const releaseDate = typeof item.releaseDate === "string" ? item.releaseDate.trim() : ""
    if (/^\d{4}-\d{2}-\d{2}$/.test(releaseDate) && releaseDate > todayIso) {
      continue
    }

    const rawType = String(item.type || "").toLowerCase()
    const mediaType: "movie" | "tv" =
      rawType === "tv" || rawType === "serial" || rawType === "series" || rawId.startsWith("tv_")
        ? "tv"
        : "movie"

    const canonicalId =
      rawId.startsWith("movie_") || rawId.startsWith("tv_") || rawId.startsWith("kp_") || rawId.startsWith("tmdb_")
        ? rawId
        : `${mediaType}_${rawId}`

    const poster = typeof item.poster === "string" ? item.poster : typeof item.posterUrl === "string" ? item.posterUrl : undefined
    const backdrop = typeof item.backdrop === "string" ? item.backdrop : typeof item.backdropUrl === "string" ? item.backdropUrl : undefined
    const genres = Array.isArray(item.genres)
      ? item.genres
          .map((g: any) => (typeof g === "string" ? g : typeof g?.name === "string" ? g.name : ""))
          .filter(Boolean)
          .slice(0, 4)
      : undefined
    const ratingVal = Number(item.rating ?? item.voteAverage ?? item.ratingTmdb ?? 0)
    const yearVal = Number(item.year ?? 0)
    const rawOverview =
      typeof item.overview === "string" && item.overview.trim()
        ? item.overview.trim()
        : typeof item.description === "string" && item.description.trim()
          ? item.description.trim()
          : undefined

    if (warmSwipeCandidates.has(canonicalId)) {
      warmSwipeCandidates.delete(canonicalId)
    } else if (warmSwipeCandidates.size >= 280) {
      const oldest = warmSwipeCandidates.keys().next().value
      if (oldest) warmSwipeCandidates.delete(oldest)
    }

    warmSwipeCandidates.set(canonicalId, {
      id: canonicalId,
      mediaType,
      title,
      originalTitle: typeof item.originalTitle === "string" ? item.originalTitle : undefined,
      posterUrl: poster,
      backdropUrl: backdrop,
      year: Number.isFinite(yearVal) && yearVal > 1900 ? Math.floor(yearVal) : undefined,
      rating: Number.isFinite(ratingVal) && ratingVal > 0 ? Math.round(ratingVal * 10) / 10 : undefined,
      genres,
      overview: rawOverview ? rawOverview.slice(0, 220) : undefined,
    })
  }
}

async function measureEventLoopLagMs(): Promise<number> {
  const started = performance.now()
  await new Promise<void>((resolve) => setTimeout(resolve, 20))
  const elapsed = performance.now() - started
  return Math.max(0, elapsed - 20)
}

export class CatalogPrewarmer {
  private readonly appFetch: (request: Request) => Promise<Response>
  private readonly imageCache?: ImageDiskCacheAdapter | null
  private readonly initialDelayMs: number
  private readonly cycleIntervalMs: number
  private readonly routeDelayMs: number
  private readonly imageDelayMs: number
  private readonly maxImagesPerCycle: number
  private readonly maxImageCacheFillRatio: number
  private readonly maxEventLoopLagMs: number
  private readonly internalBaseUrl: string

  private stopped = false
  private running = false
  private bootTimer: ReturnType<typeof setTimeout> | null = null
  private cycleTimer: ReturnType<typeof setInterval> | null = null
  private activeCyclePromise: Promise<void> | null = null
  private cyclesCompleted = 0
  private lastCycleAt: number | null = null
  private lastDurationMs: number | null = null
  private lastWarmedRoutes = 0
  private lastWarmedImages = 0
  private lastSkippedImages = 0
  private lastLagPauses = 0

  constructor(options: PrewarmerOptions) {
    this.appFetch = options.appFetch
    this.imageCache = options.imageCache
    this.initialDelayMs = options.initialDelayMs ?? 15_000
    this.cycleIntervalMs = options.cycleIntervalMs ?? 9 * 60 * 1000
    this.routeDelayMs = options.routeDelayMs ?? 240
    this.imageDelayMs = options.imageDelayMs ?? 150
    this.maxImagesPerCycle = options.maxImagesPerCycle ?? 48
    this.maxImageCacheFillRatio = options.maxImageCacheFillRatio ?? 0.8
    this.maxEventLoopLagMs = options.maxEventLoopLagMs ?? 80
    this.internalBaseUrl = (options.internalBaseUrl || "http://internal.sloosh.local").replace(/\/+$/, "")
  }

  start(): void {
    if (this.stopped) return
    this.bootTimer = setTimeout(() => {
      if (this.stopped) return
      void this.runCycle()
      this.cycleTimer = setInterval(() => {
        if (!this.stopped) {
          void this.runCycle()
        }
      }, this.cycleIntervalMs)
      this.cycleTimer.unref?.()
    }, this.initialDelayMs)
    this.bootTimer.unref?.()
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.bootTimer) {
      clearTimeout(this.bootTimer)
      this.bootTimer = null
    }
    if (this.cycleTimer) {
      clearInterval(this.cycleTimer)
      this.cycleTimer = null
    }
    if (this.activeCyclePromise) {
      await this.activeCyclePromise.catch(() => {})
    }
  }

  status(): PrewarmerStatus {
    return {
      enabled: !this.stopped,
      running: this.running,
      cyclesCompleted: this.cyclesCompleted,
      lastCycleAt: this.lastCycleAt,
      lastDurationMs: this.lastDurationMs,
      lastWarmedRoutes: this.lastWarmedRoutes,
      lastWarmedImages: this.lastWarmedImages,
      lastSkippedImages: this.lastSkippedImages,
      lastLagPauses: this.lastLagPauses,
      swipeDeckSize: warmSwipeCandidates.size,
    }
  }

  private async sleep(ms: number): Promise<void> {
    if (ms <= 0 || this.stopped) return
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, ms)
      t.unref?.()
    })
  }

  private async yieldIfBusy(): Promise<boolean> {
    if (this.stopped) return false
    const lag = await measureEventLoopLagMs()
    if (lag > this.maxEventLoopLagMs) {
      this.lastLagPauses += 1
      await this.sleep(1000)
      if (this.stopped) return false
    }
    return true
  }

  private createInternalRequest(path: string): Request {
    return new Request(`${this.internalBaseUrl}${path}`, {
      method: "GET",
      headers: {
        Accept: "application/json",
        [INTERNAL_REVALIDATE_HEADER]: getInternalRevalidateHeaderValue(),
      },
    })
  }

  async runCycle(): Promise<void> {
    if (this.stopped || this.running) {
      return this.activeCyclePromise ?? undefined
    }

    this.running = true
    this.activeCyclePromise = (async () => {
      const cycleStart = Date.now()
      let warmedRoutes = 0
      let warmedImages = 0
      let skippedImages = 0
      this.lastLagPauses = 0

      try {
        await fetchRemoteOverridesIfNeeded(true).catch(() => {})

        const posterQueue: string[] = []
        const seenPosters = new Set<string>()

        for (const route of PREWARM_ROUTES) {
          if (this.stopped) break
          if (!(await this.yieldIfBusy())) break

          try {
            const res = await this.appFetch(this.createInternalRequest(route.path))
            if (res.ok) {
              warmedRoutes += 1
              const bodyText = await res.text().catch(() => "")
              if (bodyText) {
                try {
                  const json = JSON.parse(bodyText)
                  captureSwipeCandidatesFromPayload(json)
                  if (route.includePosters && this.maxImagesPerCycle > 0) {
                    // Collect candidates across ALL routes (up to a safe cap of 256) so already-cached
                    // posters from earlier routes never starve later categories like top-rated, cartoons, or anime.
                    for (const p of extractPrewarmPosterPaths(json, 20)) {
                      if (!seenPosters.has(p) && posterQueue.length < 256) {
                        seenPosters.add(p)
                        posterQueue.push(p)
                      }
                    }
                  }
                } catch {
                  // Ignore JSON parse edge errors during prewarm
                }
              }
            } else {
              await res.body?.cancel().catch(() => {})
            }
          } catch {
            // Never fail cycle on individual upstream route hiccup
          }

          await this.sleep(this.routeDelayMs)
        }

        // Gentle bounded image prewarm (respecting disk fill ratio & zero redundant reads)
        const activeImageCache = this.imageCache ?? getRuntimeAdapters().imageCache
        let allowImages = this.maxImagesPerCycle > 0 && posterQueue.length > 0 && !this.stopped
        if (allowImages && activeImageCache) {
          const stats = await activeImageCache.stats().catch(() => null)
          const cap = activeImageCache.maxBytes
          if (stats && cap && stats.bytes >= cap * this.maxImageCacheFillRatio) {
            allowImages = false
          }
        }

        if (allowImages) {
          for (const posterPath of posterQueue) {
            if (this.stopped || warmedImages >= this.maxImagesPerCycle) break
            if (!(await this.yieldIfBusy())) break

            const upstreamKey = buildUpstreamImageKeyFromProxyPath(posterPath)
            if (upstreamKey && activeImageCache?.has) {
              const exists = await activeImageCache.has(upstreamKey).catch(() => false)
              if (exists) {
                skippedImages += 1
                continue
              }
            }

            try {
              const res = await this.appFetch(this.createInternalRequest(posterPath))
              await res.body?.cancel().catch(() => {})
              if (res.ok) {
                warmedImages += 1
              }
            } catch {
              // Ignore single poster fetch glitch
            }

            await this.sleep(this.imageDelayMs)
          }
        }
      } finally {
        this.running = false
        this.cyclesCompleted += 1
        this.lastCycleAt = Date.now()
        this.lastDurationMs = Math.max(0, this.lastCycleAt - cycleStart)
        this.lastWarmedRoutes = warmedRoutes
        this.lastWarmedImages = warmedImages
        this.lastSkippedImages = skippedImages
      }
    })().finally(() => {
      this.activeCyclePromise = null
    })

    return this.activeCyclePromise
  }
}

let activePrewarmer: CatalogPrewarmer | null = null

export function setActivePrewarmer(prewarmer: CatalogPrewarmer | null): void {
  activePrewarmer = prewarmer
}

export function getActivePrewarmerStatus(): PrewarmerStatus | null {
  return activePrewarmer ? activePrewarmer.status() : null
}

/**
 * Ensures Watch Party Swipe Room always has a candidate deck even right after a cold reboot.
 */
export async function ensureWarmSwipeCandidates(
  appFetch: (request: Request) => Promise<Response>,
  category: "all" | "movie" | "tv" | "anime" = "all",
  limit = 20
): Promise<SwipeMovieCandidate[]> {
  const existing = getWarmSwipeCandidates(category, limit)
  if (existing.length >= 8) {
    return existing
  }

  const bootstrapRoutes =
    category === "tv"
      ? ["/api/v1/tv/popular?page=1"]
      : category === "anime"
        ? ["/api/v1/anime?order=popular&page=1"]
        : category === "movie"
          ? ["/api/v1/movies/popular?page=1"]
          : ["/api/v1/trending?page=1&window=week", "/api/v1/movies/popular?page=1"]

  for (const route of bootstrapRoutes) {
    try {
      const req = new Request(`http://internal.sloosh.local${route}`, {
        method: "GET",
        headers: {
          Accept: "application/json",
          [INTERNAL_REVALIDATE_HEADER]: getInternalRevalidateHeaderValue(),
        },
      })
      const res = await appFetch(req)
      if (res.ok) {
        const text = await res.text().catch(() => "")
        if (text) captureSwipeCandidatesFromPayload(JSON.parse(text))
      } else {
        await res.body?.cancel().catch(() => {})
      }
    } catch {
      // Best-effort
    }
  }

  return getWarmSwipeCandidates(category, limit)
}
