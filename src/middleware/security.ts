import type { Context, Next } from "hono"
import {
  createLocalJWKSet,
  errors as joseErrors,
  jwtVerify,
  type JSONWebKeySet,
  type JWTPayload,
  type JWTVerifyGetKey,
} from "jose"
import { LRUCache } from "lru-cache"
import { config } from "../config"
import { isPathCacheable, isTrustedInternalRevalidation } from "../services/runtimeAdapters"

const DEFAULT_JWKS_URL =
  "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com"
const JWKS_FRESH_MS = 6 * 60 * 60 * 1000 // 6 hours
const JWKS_COOLDOWN_MS = 30 * 1000 // 30 seconds between forced reloads / failed retries
const JWKS_FETCH_TIMEOUT_MS = 5000

class JwksUnavailableError extends Error {
  constructor(message = "JWKS temporarily unavailable") {
    super(message)
    this.name = "JwksUnavailableError"
  }
}

interface CachedJwksState {
  url: string
  local: ReturnType<typeof createLocalJWKSet>
  fetchedAt: number
}

let cachedJwks: CachedJwksState | null = null
let inFlightJwksReload: Promise<void> | null = null
let lastJwksFailureAt = 0

function resolveJwksUrl(): string {
  return (process.env.FIREBASE_JWKS_URL || "").trim() || DEFAULT_JWKS_URL
}

async function fetchAndStoreJwks(url: string): Promise<void> {
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json, application/jwk-set+json" },
      signal: AbortSignal.timeout(JWKS_FETCH_TIMEOUT_MS),
    })
    if (!res.ok) {
      throw new JwksUnavailableError(`JWKS HTTP ${res.status}`)
    }
    const json = (await res.json()) as JSONWebKeySet
    if (!json || !Array.isArray(json.keys) || json.keys.length === 0) {
      throw new JwksUnavailableError("JWKS payload invalid")
    }
    cachedJwks = {
      url,
      local: createLocalJWKSet(json),
      fetchedAt: Date.now(),
    }
    lastJwksFailureAt = 0
  } catch (err) {
    lastJwksFailureAt = Date.now()
    if (err instanceof JwksUnavailableError) throw err
    throw new JwksUnavailableError("JWKS fetch failed")
  }
}

function reloadJwks(url: string): Promise<void> {
  if (!inFlightJwksReload) {
    inFlightJwksReload = fetchAndStoreJwks(url).finally(() => {
      inFlightJwksReload = null
    })
  }
  return inFlightJwksReload
}

/**
 * Stale-while-revalidate + stale-if-error JWKSet resolver.
 * Never fails all authenticated users with 401 when Google's JWKS endpoint
 * has a transient blip after cacheMaxAge: cached keys continue verifying
 * while a background refresh runs, and cold/rotation upstream failures raise
 * JwksUnavailableError (mapped to HTTP 503, never 401).
 */
const googleJwksResolver: JWTVerifyGetKey = async (protectedHeader, token) => {
  const url = resolveJwksUrl()
  const now = Date.now()

  if (!cachedJwks || cachedJwks.url !== url) {
    await reloadJwks(url)
  } else if (
    now - cachedJwks.fetchedAt >= JWKS_FRESH_MS &&
    !inFlightJwksReload &&
    now - lastJwksFailureAt >= JWKS_COOLDOWN_MS
  ) {
    // Non-blocking SWR refresh; keep serving verified requests with existing keys
    void reloadJwks(url).catch(() => {})
  }

  const active = cachedJwks
  if (!active || active.url !== url) {
    throw new JwksUnavailableError("JWKS not loaded")
  }

  try {
    return await active.local(protectedHeader, token)
  } catch (err) {
    const isMissingKey =
      err instanceof joseErrors.JWKSNoMatchingKey ||
      (err as any)?.code === "ERR_JWKS_NO_MATCHING_KEY"
    if (isMissingKey) {
      const checkNow = Date.now()
      if (checkNow - active.fetchedAt >= JWKS_COOLDOWN_MS) {
        if (checkNow - lastJwksFailureAt >= JWKS_COOLDOWN_MS) {
          await reloadJwks(url)
          if (cachedJwks && cachedJwks.url === url) {
            return await cachedJwks.local(protectedHeader, token)
          }
        } else if (lastJwksFailureAt > 0 && active.fetchedAt < lastJwksFailureAt) {
          // A recent JWKS reload failed (cooldown active), so we cannot tell whether this
          // kid is a newly rotated valid key — return 503 instead of a false 401.
          throw new JwksUnavailableError("JWKS refresh temporarily unavailable")
        }
      }
    }
    throw err
  }
}

// Short-lived per-UID ban cache synced from Firebase RTDB (/users/{uid}/isBanned).
// Fail-open with a 30s backoff + circuit breaker so transient RTDB latency never
// stalls every authenticated request by 1.5s.
const BAN_CACHE_TTL_MS = 60 * 1000
const BAN_FAILURE_BACKOFF_MS = 30 * 1000
const RTDB_CIRCUIT_THRESHOLD = 3
const RTDB_CIRCUIT_OPEN_MS = 20 * 1000

const banStatusCache = new LRUCache<string, boolean>({
  max: 2000,
  ttl: BAN_CACHE_TTL_MS,
})
const inFlightBanChecks = new Map<string, Promise<boolean>>()
let rtdbConsecutiveFailures = 0
let rtdbCircuitOpenUntil = 0

export function resetSecurityStateForTesting(): void {
  cachedJwks = null
  inFlightJwksReload = null
  lastJwksFailureAt = 0
  banStatusCache.clear()
  inFlightBanChecks.clear()
  rtdbConsecutiveFailures = 0
  rtdbCircuitOpenUntil = 0
}

export function ageJwksCacheForTesting(fetchedAtMs: number): void {
  if (cachedJwks) {
    cachedJwks.fetchedAt = fetchedAtMs
  }
}

async function isUserBanned(uid: string, idToken: string): Promise<boolean> {
  // Skip live RTDB lookup in local mock/test environments with custom JWKS
  if (process.env.FIREBASE_JWKS_URL) return false

  const cached = banStatusCache.get(uid)
  if (cached !== undefined) return cached

  if (Date.now() < rtdbCircuitOpenUntil) {
    banStatusCache.set(uid, false, { ttl: BAN_FAILURE_BACKOFF_MS })
    return false
  }

  const existing = inFlightBanChecks.get(uid)
  if (existing) return existing

  const promise = (async () => {
    try {
      const url = `https://${config.firebaseProjectId}-default-rtdb.firebaseio.com/users/${encodeURIComponent(uid)}/isBanned.json?auth=${encodeURIComponent(idToken)}`
      const res = await fetch(url, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(1500),
      })
      if (!res.ok) {
        rtdbConsecutiveFailures += 1
        if (rtdbConsecutiveFailures >= RTDB_CIRCUIT_THRESHOLD) {
          rtdbCircuitOpenUntil = Date.now() + RTDB_CIRCUIT_OPEN_MS
        }
        banStatusCache.set(uid, false, { ttl: BAN_FAILURE_BACKOFF_MS })
        return false
      }
      const text = (await res.text()).trim()
      const banned = text === "true"
      rtdbConsecutiveFailures = 0
      banStatusCache.set(uid, banned, { ttl: BAN_CACHE_TTL_MS })
      return banned
    } catch {
      rtdbConsecutiveFailures += 1
      if (rtdbConsecutiveFailures >= RTDB_CIRCUIT_THRESHOLD) {
        rtdbCircuitOpenUntil = Date.now() + RTDB_CIRCUIT_OPEN_MS
      }
      banStatusCache.set(uid, false, { ttl: BAN_FAILURE_BACKOFF_MS })
      return false
    } finally {
      inFlightBanChecks.delete(uid)
    }
  })()

  inFlightBanChecks.set(uid, promise)
  return promise
}

export type VerifyFirebaseTokenOutcome =
  | {
      ok: true
      uid: string
      payload: JWTPayload
      isAdmin: boolean
    }
  | {
      ok: false
      status: 401 | 403 | 503
      message: string
    }

/**
 * Shared Firebase ID token verification (Google RS256 JWKS + optional RTDB ban check).
 * Used identically by HTTP `securityMiddleware` and `/ws` WebSocket upgrades.
 */
export async function verifyFirebaseIdToken(
  idToken: string,
  options: { checkBan?: boolean } = {}
): Promise<VerifyFirebaseTokenOutcome> {
  const token = idToken.trim()
  if (!token || token.length > 8192) {
    return {
      ok: false,
      status: 401,
      message: "Unauthorized: Invalid or expired token.",
    }
  }

  let payload: JWTPayload
  try {
    const verified = await jwtVerify(token, googleJwksResolver, {
      issuer: `https://securetoken.google.com/${config.firebaseProjectId}`,
      audience: config.firebaseProjectId,
      // Firebase ID tokens always carry an expiry; a signature alone cannot create a timeless session.
      requiredClaims: ["exp"],
    })
    payload = verified.payload
  } catch (err: any) {
    if (err instanceof JwksUnavailableError) {
      return {
        ok: false,
        status: 503,
        message: "Authentication service temporarily unavailable. Please retry.",
      }
    }
    return {
      ok: false,
      status: 401,
      message: "Unauthorized: Invalid or expired token.",
    }
  }

  const uid = typeof payload.sub === "string" ? payload.sub.trim() : ""
  if (!uid) {
    return {
      ok: false,
      status: 401,
      message: "Unauthorized: Invalid or expired token.",
    }
  }

  const isAdmin = config.adminUids.includes(uid)
  if (options.checkBan !== false && !isAdmin && (await isUserBanned(uid, token))) {
    return {
      ok: false,
      status: 403,
      message: "Forbidden: Account is suspended.",
    }
  }

  return { ok: true, uid, payload, isAdmin }
}

/**
 * Pure Zero-Static-Secrets Security Middleware:
 * 1. Requires a cryptographically valid Firebase ID token (RS256, Google JWKS) on every /api route.
 *    The token is per-user, short-lived (~1h), refreshed automatically by the client, and revocable.
 * 2. Enforces /users/{uid}/isBanned (cached 60s, fail-open backoff 30s) so banned accounts cannot call API or stream endpoints.
 * 3. Server-side admin guard: mutating artwork overrides requires a UID whitelisted in ADMIN_UIDS.
 */
export async function securityMiddleware(c: Context, next: Next): Promise<void | Response> {
  if (c.req.method === "OPTIONS") {
    return next()
  }

  // Allow public image CDN proxy routes
  if (c.req.path.startsWith("/api/v1/images/") ||
      (c.req.method === "GET" && /^\/api\/v[12]\/brand-logos\/(company|network)\/\d{1,10}$/.test(c.req.path))) {
    return next()
  }

  // Allow process-internal cache prewarm / SWR revalidation on cacheable GET endpoints only.
  // Secret header value is generated fresh in memory at boot and unreachable from external clients.
  if (
    c.req.method === "GET" &&
    isPathCacheable(c.req.path) &&
    isTrustedInternalRevalidation((name) => c.req.header(name))
  ) {
    return next()
  }

  const authHeader = c.req.header("Authorization") || c.req.header("authorization")

  // Require Authorization: Bearer <Firebase ID token>
  if (!authHeader || !authHeader.toLowerCase().startsWith("bearer ")) {
    return c.json(
      {
        status: "error",
        message: "Unauthorized: Access to sloosh API is restricted. Sign in to continue.",
      },
      401
    )
  }

  const idToken = authHeader.slice(7).trim()
  const verified = await verifyFirebaseIdToken(idToken, { checkBan: true })
  if (!verified.ok) {
    if (verified.status === 503) {
      c.header("Retry-After", "5")
    }
    return c.json({ status: "error", message: verified.message }, verified.status)
  }

  c.set("authUser", verified.payload)
  c.set("authToken", idToken)
  const uid = verified.uid

  // Admin guard: mutating artwork overrides is an admin-only operation
  if (c.req.method !== "GET" && c.req.path.includes("/overrides")) {
    if (!uid || !verified.isAdmin) {
      return c.json({ status: "error", message: "Forbidden: Admin privileges required." }, 403)
    }
  }

  return next()
}
