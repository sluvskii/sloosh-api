import { kpToTmdbCache, resolveTmdbInfoByKp } from "./alloha"
import { TmdbHttpError } from "./tmdb"

// Public capability marker. Increment only when this KP identity contract changes.
export const KP_IDENTITY_CONTRACT_VERSION = "1"

/**
 * Exact deployed route families whose explicit KP identity behavior is covered
 * by this contract, including invalid KP parameters that the handlers reject.
 * Hono's request.path already normalizes percent-encoded unreserved characters.
 * Do not decode encoded separators or mark unrelated/legacy numeric endpoints.
 */
export function isKpIdentityResponsePath(path: string): boolean {
  return /^\/api\/v[12]\/(?:movie|tv|media)\/kp_[^/]*(?:\/images)?$/.test(path) ||
    /^\/api\/v[12]\/tv\/kp_[^/]*\/season\/[^/]+(?:\/episode\/[^/]+)?$/.test(path) ||
    /^\/api\/v[12]\/media\/(?:tv|movie)\/kp_[^/]*\/related\/studio$/.test(path) ||
    /^\/api\/v[12]\/media\/movie\/kp_[^/]*\/collection$/.test(path) ||
    /^\/api\/v1\/images\/logos\/kp_[^/]*(?:\/[^/]+)?$/.test(path) ||
    /^\/api\/v1\/images\/posters\/kp_[^/]*(?:\/[^/]+)?\/textless$/.test(path) ||
    /^\/api\/v1\/images\/backdrops\/kp_[^/]*\/[^/]+$/.test(path)
}

/** Keep the historical numeric/TMDB syntax, but never accept a partially parsed KP ID. */
export function parseMediaRouteId(routeId: string): number {
  const rawId = routeId.replace(/^(tmdb_|kp_|tv_|movie_)/, "")
  const id = parseInt(rawId, 10)
  if (routeId.startsWith("kp_") && (!/^\d+$/.test(rawId) || !Number.isSafeInteger(id) || id <= 0)) {
    return NaN
  }
  return id
}

/** Explicit KP IDs live in a different namespace. Never use their number directly in TMDB. */
export async function requireKpIdentity(id: number, expectedType?: "tv" | "movie") {
  const resolved = await resolveTmdbInfoByKp(id)
  if (!resolved?.tmdbId) {
    // Alloha caches a negative mapping only after an authoritative, healthy response.
    const definitiveMiss = kpToTmdbCache.peek(id)?.tmdbId === null
    throw new TmdbHttpError(definitiveMiss ? 404 : 502, "Cannot resolve KP identity")
  }
  if (expectedType && resolved.isTv !== (expectedType === "tv")) {
    throw new TmdbHttpError(404, "Mapped title has a different media type")
  }
  return { tmdbId: resolved.tmdbId, isTv: resolved.isTv }
}
