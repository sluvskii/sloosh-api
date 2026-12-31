import { parseMediaRouteId, requireKpIdentity } from "../services/typedKpIdentity"
import { Hono } from "hono"
import { tmdb, TmdbHttpError, clearTmdbSubrequestCache } from "../services/tmdb"
import { resolveAlloha, resolveTmdbInfoByKp } from "../services/alloha"
import { listCache, detailsCache, imageNotFoundCache, getCached, setCached } from "../services/cache"
import { clearSearchCaches } from "../search/cache"
import { SHORT_CACHE_TTL_CONTEXT_KEY } from "../middleware/responseCache"
import type { MediaDetailsDto, MediaResponse } from "../types/models"
import {
  applyOverridesToMediaResponseCopy,
  cloneDetailsWithOverrides,
  getAllOverrides,
  getOverride,
  saveOverride,
  deleteOverride,
  fetchRemoteOverridesIfNeeded,
  type MediaArtworkOverrideDto,
} from "../services/overrides"

export const mediaRouter = new Hono<{
  Variables: {
    authToken?: string
    authUser?: unknown
    shortCacheTtlSec?: number
  }
}>()

function parsePage(c: any): number {
  return Math.min(Math.max(1, parseInt(c.req.query("page") || "1", 10) || 1), 500)
}

function isTmdbNotFound(err: unknown): boolean {
  return err instanceof TmdbHttpError && err.status === 404
}

function parseFiniteFocus(val: unknown): number | undefined {
  if (val === undefined || val === null || val === "") return undefined
  const num = Number(val)
  if (!Number.isFinite(num)) return undefined
  return Math.min(1, Math.max(0, num))
}

function handleRouteError(c: any, err: any, defaultMessage: string) {
  if (isTmdbNotFound(err)) {
    return c.json({ status: "error", message: "Медиа или ресурс не найден" }, 404)
  }
  const aborted = err?.name === "AbortError" || err?.name === "TimeoutError"
  if (aborted) {
    return c.json({ status: "error", message: "Каталог не ответил вовремя. Повторите запрос." }, 504)
  }
  if (err instanceof TmdbHttpError) {
    return c.json({ status: "error", message: "Каталог временно недоступен. Повторите запрос." }, 502)
  }
  console.error("[MediaRoute] Unexpected error:", err)
  return c.json({ status: "error", message: defaultMessage }, 500)
}

// GET /api/v1/popular, /api/v1/movies/popular, /api/v1/tv/popular
const handlePopular = (defaultType: "movie" | "tv" = "movie") => async (c: any) => {
  const queryType = c.req.query("type")
  const type = (queryType === "tv" || queryType === "movie") ? queryType : defaultType
  const page = parsePage(c)

  const cacheKey = `popular:${type}:${page}`
  const cached = getCached<MediaResponse>(listCache, cacheKey)
  if (cached) {
    await fetchRemoteOverridesIfNeeded()
    return c.json({ status: "success", data: applyOverridesToMediaResponseCopy(cached) })
  }

  try {
    const results = await tmdb.getPopular(type, page)
    setCached(listCache, cacheKey, results)
    await fetchRemoteOverridesIfNeeded()
    return c.json({ status: "success", data: applyOverridesToMediaResponseCopy(results) })
  } catch (err: any) {
    return handleRouteError(c, err, "Каталог временно недоступен")
  }
}
mediaRouter.get("/popular", handlePopular("movie"))
mediaRouter.get("/movies/popular", handlePopular("movie"))
mediaRouter.get("/tv/popular", handlePopular("tv"))

// GET /api/v1/top & /api/v1/movies/top-rated & /api/v1/tv/top-rated
const handleTopRated = (defaultType: "movie" | "tv") => async (c: any) => {
  const queryType = c.req.query("type")
  const type = (queryType === "tv" || queryType === "movie") ? queryType : defaultType
  const page = parsePage(c)

  const cacheKey = `top:${type}:${page}`
  const cached = getCached<MediaResponse>(listCache, cacheKey)
  if (cached) {
    await fetchRemoteOverridesIfNeeded()
    return c.json({ status: "success", data: applyOverridesToMediaResponseCopy(cached) })
  }

  try {
    const results = await tmdb.getTopRated(type, page)
    setCached(listCache, cacheKey, results)
    await fetchRemoteOverridesIfNeeded()
    return c.json({ status: "success", data: applyOverridesToMediaResponseCopy(results) })
  } catch (err: any) {
    return handleRouteError(c, err, "Каталог временно недоступен")
  }
}
mediaRouter.get("/top", handleTopRated("movie"))
mediaRouter.get("/movies/top-rated", handleTopRated("movie"))
mediaRouter.get("/tv/top-rated", handleTopRated("tv"))

// GET /api/v1/trending
mediaRouter.get("/trending", async (c) => {
  const page = parsePage(c)
  const window = (c.req.query("window") === "day" ? "day" : "week") as "day" | "week"

  const cacheKey = `trending:${window}:${page}`
  const cached = getCached<MediaResponse>(listCache, cacheKey)
  if (cached) {
    await fetchRemoteOverridesIfNeeded()
    return c.json({ status: "success", data: applyOverridesToMediaResponseCopy(cached) })
  }

  try {
    const results = await tmdb.getTrending("all", window, page)
    setCached(listCache, cacheKey, results)
    await fetchRemoteOverridesIfNeeded()
    return c.json({ status: "success", data: applyOverridesToMediaResponseCopy(results) })
  } catch (err: any) {
    return handleRouteError(c, err, "Каталог временно недоступен")
  }
})

// GET /api/v1/cartoons
mediaRouter.get("/cartoons", async (c) => {
  const page = parsePage(c)

  const cacheKey = `cartoons:${page}`
  const cached = getCached<MediaResponse>(listCache, cacheKey)
  if (cached) {
    await fetchRemoteOverridesIfNeeded()
    return c.json({ status: "success", data: applyOverridesToMediaResponseCopy(cached) })
  }

  try {
    const results = await tmdb.getCartoons(page)
    setCached(listCache, cacheKey, results)
    await fetchRemoteOverridesIfNeeded()
    return c.json({ status: "success", data: applyOverridesToMediaResponseCopy(results) })
  } catch (err: any) {
    return handleRouteError(c, err, "Каталог временно недоступен")
  }
})

// GET /api/v1/anime
mediaRouter.get("/anime", async (c) => {
  const page = parsePage(c)
  const order = (c.req.query("order") === "top" ? "top" : "popular") as "popular" | "top"

  const cacheKey = `anime:${order}:${page}`
  const cached = getCached<MediaResponse>(listCache, cacheKey)
  if (cached) {
    await fetchRemoteOverridesIfNeeded()
    return c.json({ status: "success", data: applyOverridesToMediaResponseCopy(cached) })
  }

  try {
    const results = await tmdb.getAnime(page, order)
    setCached(listCache, cacheKey, results)
    await fetchRemoteOverridesIfNeeded()
    return c.json({ status: "success", data: applyOverridesToMediaResponseCopy(results) })
  } catch (err: any) {
    return handleRouteError(c, err, "Каталог временно недоступен")
  }
})

// GET /api/v1/tv/:id/season/:season
mediaRouter.get("/tv/:id/season/:season", async (c) => {
  const origId = c.req.param("id")
  const isKp = origId.startsWith("kp_")
  const id = parseMediaRouteId(origId)
  const season = parseInt(c.req.param("season"), 10)

  if (isNaN(id) || isNaN(season)) {
    return c.json({ status: "error", message: "Invalid parameters" }, 400)
  }

  let tmdbId = id
  if (isKp) {
    try {
      tmdbId = (await requireKpIdentity(id, "tv")).tmdbId
    } catch (err) {
      return handleRouteError(c, err, "Не удалось определить сериал")
    }
  }

  const cacheKey = `tv_season:v3:${tmdbId}:${season}`
  const cached = getCached<any>(detailsCache, cacheKey)
  if (cached) {
    c.header("Cache-Control", "public, max-age=300, s-maxage=86400, stale-while-revalidate=43200")
    return c.json({ status: "success", data: cached })
  }

  try {
    let seasonDetails: any
    try {
      seasonDetails = await tmdb.getSeasonDetails(tmdbId, season)
    } catch (firstErr) {
      // Only try KP resolution on explicit 404 — never on transient 5xx/timeout
      if (!isKp && isTmdbNotFound(firstErr)) {
        const kpInfo = await resolveTmdbInfoByKp(id)
        if (kpInfo?.tmdbId && kpInfo.tmdbId !== id) {
          tmdbId = kpInfo.tmdbId
          seasonDetails = await tmdb.getSeasonDetails(tmdbId, season)
        } else {
          throw firstErr
        }
      } else {
        throw firstErr
      }
    }
    setCached(detailsCache, `tv_season:v3:${tmdbId}:${season}`, seasonDetails)
    c.header("Cache-Control", "public, max-age=300, s-maxage=86400, stale-while-revalidate=43200")
    return c.json({ status: "success", data: seasonDetails })
  } catch (err: any) {
    return handleRouteError(c, err, "Не удалось загрузить информацию о сезоне")
  }
})

// GET /api/v1/tv/:id/season/:season/episode/:episode
mediaRouter.get("/tv/:id/season/:season/episode/:episode", async (c) => {
  const origId = c.req.param("id")
  const isKp = origId.startsWith("kp_")
  const id = parseMediaRouteId(origId)
  const season = parseInt(c.req.param("season"), 10)
  const episode = parseInt(c.req.param("episode"), 10)

  if (isNaN(id) || isNaN(season) || isNaN(episode)) {
    return c.json({ status: "error", message: "Invalid parameters" }, 400)
  }

  let tmdbId = id
  if (isKp) {
    try {
      tmdbId = (await requireKpIdentity(id, "tv")).tmdbId
    } catch (err) {
      return handleRouteError(c, err, "Не удалось определить сериал")
    }
  }

  // Handle episode 0 gracefully (pilot / prologue)
  if (episode === 0) {
    try {
      let tvDetails: any
      try {
        tvDetails = await tmdb.getTvDetails(tmdbId)
      } catch (firstErr) {
        if (!isKp && isTmdbNotFound(firstErr)) {
          const kpInfo = await resolveTmdbInfoByKp(id)
          if (kpInfo?.tmdbId && kpInfo.tmdbId !== id) {
            tmdbId = kpInfo.tmdbId
            tvDetails = await tmdb.getTvDetails(tmdbId)
          } else {
            throw firstErr
          }
        } else {
          throw firstErr
        }
      }

      const seasonData = await tmdb.getSeasonDetails(tmdbId, season).catch(() => null)
      c.header("Cache-Control", "public, max-age=300, s-maxage=86400, stale-while-revalidate=43200")
      return c.json({
        status: "success",
        data: {
          id: 0,
          name: "Пилотная серия",
          overview: tvDetails.description || "Пилотный выпуск сериала.",
          airDate: seasonData?.airDate || tvDetails.releaseDate || "",
          episodeNumber: 0,
          seasonNumber: season,
          stillPath: tvDetails.backdrop || tvDetails.poster || null,
          voteAverage: 0,
          duration: seasonData?.episodes?.[0]?.duration || undefined,
        }
      })
    } catch (err: any) {
      return handleRouteError(c, err, "Не удалось загрузить информацию о серии")
    }
  }

  try {
    let epDetails: any
    try {
      epDetails = await tmdb.getEpisodeDetails(tmdbId, season, episode)
    } catch (firstErr) {
      if (!isKp && isTmdbNotFound(firstErr)) {
        const kpInfo = await resolveTmdbInfoByKp(id)
        if (kpInfo?.tmdbId && kpInfo.tmdbId !== id) {
          epDetails = await tmdb.getEpisodeDetails(kpInfo.tmdbId, season, episode)
        } else {
          throw firstErr
        }
      } else {
        throw firstErr
      }
    }
    return c.json({ status: "success", data: epDetails })
  } catch (err: any) {
    return handleRouteError(c, err, "Не удалось загрузить информацию о серии")
  }
})

// Helper to attach Alloha streams & normalized IDs with fast, leak-free timeout guard
// Cache provenance belongs to this process-local DTO, never to the public JSON shape.
const degradedDetailEntries = new WeakSet<MediaDetailsDto>()

async function attachAllohaAndIds(
  details: MediaDetailsDto,
  tmdbId: number,
  isTv: boolean,
): Promise<{ degraded: boolean }> {
  const imdbId = details.externalIds?.imdb || details.ids?.imdb
  const kpId = details.externalIds?.kp || details.ids?.kp
  const title = details.title || details.name
  const originalTitle = details.originalTitle || details.original_title
  const year = details.year

  let allohaInfo: { kpId: number | null; imdbId: string | null; iframeUrl: string | null; degraded?: boolean }
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    const allohaPromise = resolveAlloha(tmdbId, {
      imdbId,
      kpId,
      title,
      originalTitle,
      year,
      isTv,
      maxDurationMs: 1800,
    })
    const timeoutPromise = new Promise<{ kpId: null; imdbId: null; iframeUrl: null; degraded: true }>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true
        resolve({ kpId: null, imdbId: null, iframeUrl: null, degraded: true })
      }, 2000)
    })
    allohaInfo = await Promise.race([allohaPromise, timeoutPromise])
  } catch {
    timedOut = true
    allohaInfo = { kpId: null, imdbId: null, iframeUrl: null, degraded: true }
  } finally {
    if (timer) clearTimeout(timer)
  }

  if (allohaInfo.kpId || allohaInfo.imdbId || allohaInfo.iframeUrl) {
    details.alloha = {
      kpId: allohaInfo.kpId,
      imdbId: allohaInfo.imdbId,
      iframeUrl: allohaInfo.iframeUrl,
    }
    if (!details.externalIds) details.externalIds = {}
    if (allohaInfo.kpId) details.externalIds.kp = allohaInfo.kpId
    if (allohaInfo.imdbId) details.externalIds.imdb = allohaInfo.imdbId
  }
  details.ids = {
    tmdb: details.externalIds?.tmdb || tmdbId,
    imdb: details.externalIds?.imdb || undefined,
    kp: details.externalIds?.kp || undefined,
  }
  const degraded = Boolean(timedOut || allohaInfo.degraded) && !details.alloha
  if (degraded) degradedDetailEntries.add(details)
  else degradedDetailEntries.delete(details)
  return { degraded }
}

interface DetailsLookupOutcome {
  details: MediaDetailsDto
  degraded: boolean
}

const DEGRADED_DETAILS_TTL_MS = 60 * 1000 // Short 60s TTL when Alloha timed out or failed

async function handleKpDetails(kpId: number): Promise<DetailsLookupOutcome> {
  const mapped = await requireKpIdentity(kpId)
  const outcome = mapped.isTv
    ? await handleTvDetails(mapped.tmdbId, false, true)
    : await handleMovieDetails(mapped.tmdbId, false, true)
  // The KP lookup itself established the identity, even if optional stream
  // enrichment later timed out. Preserve both IDs without mutating the shared
  // canonical TMDB cache: another KP alias can point at the same TMDB title.
  const source = outcome.details
  const details: MediaDetailsDto = {
    ...source,
    externalIds: { ...source.externalIds, tmdb: mapped.tmdbId, kp: kpId },
    ids: { ...source.ids, tmdb: mapped.tmdbId, kp: kpId },
  }
  // Never send an explicitly conflicting iframe to a KP-addressed client.
  // Playback can still resolve from the verified KP ID using its normal path.
  const conflictingSource = source.alloha?.kpId != null && Number(source.alloha.kpId) !== kpId
  if (conflictingSource) delete details.alloha
  return { details, degraded: outcome.degraded || conflictingSource }
}

async function handleTvDetails(id: number, isKp: boolean, typeLocked = false): Promise<DetailsLookupOutcome> {
  if (isKp) return handleKpDetails(id)
  await fetchRemoteOverridesIfNeeded()
  const cacheKey = `tv:v6:${id}`
  const cached = getCached<MediaDetailsDto>(detailsCache, cacheKey)
  if (cached) {
    if (cached.ids) {
      return { details: cloneDetailsWithOverrides(cached), degraded: degradedDetailEntries.has(cached) }
    }
    // Reusing raw TMDB details warmed by image proxies / categories without skipping Alloha & IDs
    const enriched: MediaDetailsDto = {
      ...cached,
      externalIds: cached.externalIds ? { ...cached.externalIds } : undefined,
    }
    const effectiveTmdbId = enriched.externalIds?.tmdb || id
    const effectiveIsTv = enriched.type === "tv"
    const { degraded } = await attachAllohaAndIds(enriched, effectiveTmdbId, effectiveIsTv)
    setCached(detailsCache, cacheKey, enriched, degraded ? DEGRADED_DETAILS_TTL_MS : undefined)
    return { details: cloneDetailsWithOverrides(enriched), degraded }
  }

  const tmdbId = id
  let resolvedIsTv = true

  let details: MediaDetailsDto
  try {
    details = await tmdb.getTvDetails(tmdbId)
  } catch (lookupErr) {
    // Only fall back to movie/KP on genuine 404 — NEVER on 503/429/timeout (prevents cross-media poisoning!)
    if (typeLocked || !isTmdbNotFound(lookupErr)) {
      throw lookupErr
    }
    try {
      details = await tmdb.getMovieDetails(tmdbId)
      resolvedIsTv = false
    } catch (secondErr) {
      if (!isTmdbNotFound(secondErr)) {
        throw lookupErr
      }
      if (!isKp) {
        const kpInfo = await resolveTmdbInfoByKp(id)
        if (kpInfo?.tmdbId && kpInfo.tmdbId !== id) {
          return kpInfo.isTv ? handleTvDetails(kpInfo.tmdbId, false) : handleMovieDetails(kpInfo.tmdbId, false)
        }
      }
      throw lookupErr
    }
  }

  const { degraded } = await attachAllohaAndIds(details, tmdbId, resolvedIsTv)
  const resolvedCacheKey = resolvedIsTv ? cacheKey : `movie:v6:${tmdbId}`
  setCached(detailsCache, resolvedCacheKey, details, degraded ? DEGRADED_DETAILS_TTL_MS : undefined)
  return { details: cloneDetailsWithOverrides(details), degraded }
}

async function handleMovieDetails(id: number, isKp: boolean, typeLocked = false): Promise<DetailsLookupOutcome> {
  if (isKp) return handleKpDetails(id)
  await fetchRemoteOverridesIfNeeded()
  const cacheKey = `movie:v6:${id}`
  const cached = getCached<MediaDetailsDto>(detailsCache, cacheKey)
  if (cached) {
    if (cached.ids) {
      return { details: cloneDetailsWithOverrides(cached), degraded: degradedDetailEntries.has(cached) }
    }
    // Reusing raw TMDB details warmed by image proxies / categories without skipping Alloha & IDs
    const enriched: MediaDetailsDto = {
      ...cached,
      externalIds: cached.externalIds ? { ...cached.externalIds } : undefined,
    }
    const effectiveTmdbId = enriched.externalIds?.tmdb || id
    const effectiveIsTv = enriched.type === "tv"
    const { degraded } = await attachAllohaAndIds(enriched, effectiveTmdbId, effectiveIsTv)
    setCached(detailsCache, cacheKey, enriched, degraded ? DEGRADED_DETAILS_TTL_MS : undefined)
    return { details: cloneDetailsWithOverrides(enriched), degraded }
  }

  const tmdbId = id
  let resolvedIsTv = false

  let details: MediaDetailsDto
  try {
    details = await tmdb.getMovieDetails(tmdbId)
  } catch (lookupErr) {
    // Only fall back to TV/KP on genuine 404 — NEVER on 503/429/timeout (prevents cross-media poisoning!)
    if (typeLocked || !isTmdbNotFound(lookupErr)) {
      throw lookupErr
    }
    try {
      details = await tmdb.getTvDetails(tmdbId)
      resolvedIsTv = true
    } catch (secondErr) {
      if (!isTmdbNotFound(secondErr)) {
        throw lookupErr
      }
      if (!isKp) {
        const kpInfo = await resolveTmdbInfoByKp(id)
        if (kpInfo?.tmdbId && kpInfo.tmdbId !== id) {
          return kpInfo.isTv ? handleTvDetails(kpInfo.tmdbId, false) : handleMovieDetails(kpInfo.tmdbId, false)
        }
      }
      throw lookupErr
    }
  }

  const { degraded } = await attachAllohaAndIds(details, tmdbId, resolvedIsTv)
  const resolvedCacheKey = resolvedIsTv ? `tv:v6:${tmdbId}` : cacheKey
  setCached(detailsCache, resolvedCacheKey, details, degraded ? DEGRADED_DETAILS_TTL_MS : undefined)
  return { details: cloneDetailsWithOverrides(details), degraded }
}

// GET /api/v1/movie/:id & /api/v2/movie/:id
mediaRouter.get("/movie/:id", async (c) => {
  const origId = c.req.param("id")
  const isTvParam = c.req.query("type") === "tv" || origId.startsWith("tv_")
  const isKp = origId.startsWith("kp_")
  const id = parseMediaRouteId(origId)
  if (isNaN(id)) {
    return c.json({ status: "error", message: "Invalid movie ID" }, 400)
  }

  try {
    const outcome = isTvParam ? await handleTvDetails(id, isKp) : await handleMovieDetails(id, isKp)
    if (outcome.degraded) {
      c.set(SHORT_CACHE_TTL_CONTEXT_KEY, 60)
    }
    return c.json({ status: "success", data: outcome.details })
  } catch (err: any) {
    return handleRouteError(c, err, "Не удалось загрузить информацию о фильме")
  }
})

// GET /api/v1/tv/:id & /api/v2/tv/:id
mediaRouter.get("/tv/:id", async (c) => {
  const origId = c.req.param("id")
  const isMovieParam = c.req.query("type") === "movie" || origId.startsWith("movie_")
  const isKp = origId.startsWith("kp_")
  const id = parseMediaRouteId(origId)
  if (isNaN(id)) {
    return c.json({ status: "error", message: "Invalid TV ID" }, 400)
  }

  try {
    const outcome = isMovieParam ? await handleMovieDetails(id, isKp) : await handleTvDetails(id, isKp)
    if (outcome.degraded) {
      c.set(SHORT_CACHE_TTL_CONTEXT_KEY, 60)
    }
    return c.json({ status: "success", data: outcome.details })
  } catch (err: any) {
    return handleRouteError(c, err, "Не удалось загрузить информацию о сериале")
  }
})

// GET /api/v1/media/:id & /api/v2/media/:id
mediaRouter.get("/media/:id", async (c) => {
  const origId = c.req.param("id")
  const isTvParam = c.req.query("type") === "tv" || origId.startsWith("tv_")
  const isKp = origId.startsWith("kp_")
  const id = parseMediaRouteId(origId)
  if (isNaN(id)) {
    return c.json({ status: "error", message: "Invalid media ID" }, 400)
  }

  try {
    const outcome = isTvParam ? await handleTvDetails(id, isKp) : await handleMovieDetails(id, isKp)
    if (outcome.degraded) {
      c.set(SHORT_CACHE_TTL_CONTEXT_KEY, 60)
    }
    return c.json({ status: "success", data: outcome.details })
  } catch (err: any) {
    return handleRouteError(c, err, "Не удалось загрузить информацию")
  }
})

// GET /api/v1/person/:id & /api/v2/person/:id
mediaRouter.get("/person/:id", async (c) => {
  const rawId = c.req.param("id").replace(/\D/g, "")
  const id = parseInt(rawId, 10)
  if (isNaN(id) || id <= 0) {
    return c.json({ status: "error", message: "Invalid Person ID" }, 400)
  }

  const cacheKey = `person:${id}`
  const cached = getCached<any>(detailsCache, cacheKey)
  if (cached) {
    return c.json({ status: "success", data: cached })
  }

  try {
    const details = await tmdb.getPersonDetails(id)
    setCached(detailsCache, cacheKey, details)
    return c.json({ status: "success", data: details })
  } catch (err: any) {
    return handleRouteError(c, err, "Не удалось загрузить информацию о персоне")
  }
})

// GET /api/v1/media/:id/images, /api/v1/movie/:id/images, /api/v1/tv/:id/images
const handleMediaImages = async (c: any) => {
  const origId = c.req.param("id")
  const path = c.req.path
  const isExplicitMovie = c.req.query("type") === "movie" || origId.startsWith("movie_") || path.includes("/movie/")
  const isExplicitTv = c.req.query("type") === "tv" || origId.startsWith("tv_") || path.includes("/tv/")
  let isTv = isExplicitTv
  const isKp = origId.startsWith("kp_")
  const id = parseMediaRouteId(origId)
  if (isNaN(id)) {
    return c.json({ status: "error", message: "Invalid media ID" }, 400)
  }

  try {
    let tmdbId = id
    if (isKp) {
      const resolved = await requireKpIdentity(id)
      tmdbId = resolved.tmdbId
      isTv = resolved.isTv
    }

    const initialCacheKey = `images:v3:${isTv ? "tv" : "movie"}:${tmdbId}`
    const cached = getCached<any>(detailsCache, initialCacheKey)
    if (cached) {
      return c.json({ status: "success", data: cached })
    }

    let images: any
    try {
      images = await tmdb.getMediaImages(tmdbId, isTv)
    } catch (firstErr) {
      // Only try fallbacks on explicit 404 — never on transient 5xx/timeout
      if (!isTmdbNotFound(firstErr)) {
        throw firstErr
      }
      // Fallback 1: Try other media type only if caller did not specify an explicit opposite type
      if (!isKp && !isExplicitMovie && !isExplicitTv) {
        try {
          images = await tmdb.getMediaImages(tmdbId, !isTv)
          isTv = !isTv
        } catch (secondErr) {
          if (!isTmdbNotFound(secondErr) || isKp) {
            throw firstErr
          }
          const kpInfo = await resolveTmdbInfoByKp(id)
          if (kpInfo?.tmdbId && kpInfo.tmdbId !== id) {
            isTv = kpInfo.isTv
            tmdbId = kpInfo.tmdbId
            images = await tmdb.getMediaImages(tmdbId, isTv)
          } else {
            throw firstErr
          }
        }
      } else {
        throw firstErr
      }
    }

    const resolvedCacheKey = `images:v3:${isTv ? "tv" : "movie"}:${tmdbId}`
    setCached(detailsCache, resolvedCacheKey, images)
    return c.json({ status: "success", data: images })
  } catch (err: any) {
    return handleRouteError(c, err, "Не удалось загрузить изображения")
  }
}

mediaRouter.get("/media/:id/images", handleMediaImages)
mediaRouter.get("/movie/:id/images", handleMediaImages)
mediaRouter.get("/tv/:id/images", handleMediaImages)

// ==========================================
// MEDIA ARTWORK OVERRIDES (Centralized Store)
// ==========================================

// GET /api/v1/overrides & /api/v1/admin/overrides
const handleGetOverrides = async (c: any) => {
  // Normal SWR by default so periodic client polling never stalls on live Firebase RTDB;
  // pass ?fresh=1 when an explicit live sync is needed.
  const forceFresh = c.req.query("fresh") === "1"
  await fetchRemoteOverridesIfNeeded(forceFresh)
  c.header("Cache-Control", "no-cache, no-store, must-revalidate")
  return c.json({ status: "success", data: getAllOverrides() })
}
mediaRouter.get("/overrides", handleGetOverrides)
mediaRouter.get("/admin/overrides", handleGetOverrides)

// POST /api/v1/admin/overrides & POST /api/v1/overrides
const handleSaveOverride = async (c: any) => {
  try {
    const body = await c.req.json()
    if (!body || (!body.mediaId && !body.tmdbId && !body.kpId)) {
      return c.json({ status: "error", message: "Missing media ID" }, 400)
    }

    const item: MediaArtworkOverrideDto = {
      mediaId: String(body.mediaId || body.tmdbId || body.kpId || "").trim(),
      tmdbId: body.tmdbId ? parseInt(String(body.tmdbId), 10) : undefined,
      kpId: body.kpId ? parseInt(String(body.kpId), 10) : undefined,
      title: body.title || undefined,
      posterUrl: body.posterUrl || undefined,
      textlessPosterUrl: body.textlessPosterUrl || undefined,
      logoUrl: body.logoUrl || undefined,
      backdropUrl: body.backdropUrl || undefined,
      backdropUrls: Array.isArray(body.backdropUrls) ? body.backdropUrls.filter((u: any) => typeof u === "string" && Boolean(u)) : undefined,
      backdropFocusX: parseFiniteFocus(body.backdropFocusX),
      backdropFocusY: parseFiniteFocus(body.backdropFocusY),
      updatedAt: Math.floor(Date.now() / 1000),
      updatedBy: body.updatedBy || "admin",
    }

    const authToken = c.get("authToken") as string | undefined
    await saveOverride(item, authToken)

    // Invalidate detailsCache and listCache immediately ONLY after durable write succeeds
    const idsToInvalidate = [
      item.mediaId,
      item.mediaId.replace(/^(movie_|tv_|kp_|tmdb_)/, ""),
      item.tmdbId ? String(item.tmdbId) : undefined,
      item.kpId ? String(item.kpId) : undefined,
      item.kpId ? `kp_${item.kpId}` : undefined,
    ].filter(Boolean) as string[]

    for (const key of idsToInvalidate) {
      detailsCache.delete(`movie:v6:${key}`)
      detailsCache.delete(`tv:v6:${key}`)
      detailsCache.delete(`movie:v6:kp_${key}`)
      detailsCache.delete(`tv:v6:kp_${key}`)
      detailsCache.delete(`images:v3:movie:${key}`)
      detailsCache.delete(`images:v3:tv:${key}`)
      detailsCache.delete(`images:movie:${key}`)
      detailsCache.delete(`images:tv:${key}`)
    }
    listCache.clear()
    imageNotFoundCache.clear()
    clearSearchCaches()
    clearTmdbSubrequestCache()

    c.header("Cache-Control", "no-cache, no-store, must-revalidate")
    return c.json({ status: "success", data: item })
  } catch (err: any) {
    console.error("[Overrides] Save failed:", err)
    return c.json({ status: "error", message: "Не удалось сохранить изменения" }, 502)
  }
}
mediaRouter.post("/admin/overrides", handleSaveOverride)
mediaRouter.post("/overrides", handleSaveOverride)

// DELETE /api/v1/admin/overrides/:id & DELETE /api/v1/overrides/:id
const handleDeleteOverride = async (c: any) => {
  const id = c.req.param("id")
  if (!id) return c.json({ status: "error", message: "Missing ID" }, 400)

  try {
    const authToken = c.get("authToken") as string | undefined
    const existingOverride = getOverride(id)
    const deleted = await deleteOverride(id, authToken)

    const idsToInvalidate = Array.from(
      new Set(
        [
          id,
          id.replace(/^(movie_|tv_|kp_|tmdb_)/, ""),
          `kp_${id.replace(/^kp_/, "")}`,
          existingOverride?.mediaId,
          existingOverride?.mediaId?.replace(/^(movie_|tv_|kp_|tmdb_)/, ""),
          existingOverride?.tmdbId ? String(existingOverride.tmdbId) : undefined,
          existingOverride?.kpId ? String(existingOverride.kpId) : undefined,
          existingOverride?.kpId ? `kp_${existingOverride.kpId}` : undefined,
        ].filter(Boolean) as string[]
      )
    )
    for (const key of idsToInvalidate) {
      detailsCache.delete(`movie:v6:${key}`)
      detailsCache.delete(`tv:v6:${key}`)
      detailsCache.delete(`movie:v6:kp_${key}`)
      detailsCache.delete(`tv:v6:kp_${key}`)
      detailsCache.delete(`images:v3:movie:${key}`)
      detailsCache.delete(`images:v3:tv:${key}`)
    }
    listCache.clear()
    imageNotFoundCache.clear()
    clearSearchCaches()
    clearTmdbSubrequestCache()

    c.header("Cache-Control", "no-cache, no-store, must-revalidate")
    return c.json({ status: "success", data: { deleted } })
  } catch (err: any) {
    console.error("[Overrides] Delete failed:", err)
    return c.json({ status: "error", message: "Не удалось удалить изменения" }, 502)
  }
}
mediaRouter.delete("/admin/overrides/:id", handleDeleteOverride)
mediaRouter.delete("/overrides/:id", handleDeleteOverride)
