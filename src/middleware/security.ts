import type { Context, Next } from "hono"
import { createRemoteJWKSet, jwtVerify } from "jose"
import { LRUCache } from "lru-cache"
import { config } from "../config"

// Google Public JWKS for Firebase ID Tokens.
// FIREBASE_JWKS_URL exists only so a preview/testing environment can point at its own
// identity provider. Verification itself never changes: the signature, issuer and
// audience are always checked, and production keeps the Google JWKS default.
const JWKS_URL = new URL(
  process.env.FIREBASE_JWKS_URL ||
    "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com"
)
const googleJwks = createRemoteJWKSet(JWKS_URL, {
  cacheMaxAge: 6 * 60 * 60 * 1000, // 6 hours
})

// Short-lived per-UID ban cache synced from Firebase RTDB (/users/{uid}/isBanned).
// Fail-open on network timeouts so transient RTDB latency never blocks valid users.
const banStatusCache = new LRUCache<string, boolean>({
  max: 2000,
  ttl: 60 * 1000, // 60 seconds
})
const inFlightBanChecks = new Map<string, Promise<boolean>>()

async function isUserBanned(uid: string, idToken: string): Promise<boolean> {
  // Skip live RTDB lookup in local mock/test environments with custom JWKS
  if (process.env.FIREBASE_JWKS_URL) return false

  const cached = banStatusCache.get(uid)
  if (cached !== undefined) return cached

  const existing = inFlightBanChecks.get(uid)
  if (existing) return existing

  const promise = (async () => {
    try {
      const url = `https://${config.firebaseProjectId}-default-rtdb.firebaseio.com/users/${encodeURIComponent(uid)}/isBanned.json?auth=${encodeURIComponent(idToken)}`
      const res = await fetch(url, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(1500),
      })
      if (!res.ok) return false
      const text = (await res.text()).trim()
      const banned = text === "true"
      banStatusCache.set(uid, banned)
      return banned
    } catch {
      return false
    } finally {
      inFlightBanChecks.delete(uid)
    }
  })()

  inFlightBanChecks.set(uid, promise)
  return promise
}

/**
 * Pure Zero-Static-Secrets Security Middleware:
 * 1. Requires a cryptographically valid Firebase ID token (RS256, Google JWKS) on every /api route.
 *    The token is per-user, short-lived (~1h), refreshed automatically by the client, and revocable.
 * 2. Enforces /users/{uid}/isBanned (cached 60s) so banned accounts cannot call API or stream endpoints.
 * 3. Server-side admin guard: mutating artwork overrides requires a UID whitelisted in ADMIN_UIDS.
 */
export async function securityMiddleware(c: Context, next: Next): Promise<void | Response> {
  if (c.req.method === "OPTIONS") {
    return next()
  }

  // Allow public image CDN proxy routes
  if (c.req.path.startsWith("/api/v1/images/")) {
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
  let uid: string | undefined
  try {
    const { payload } = await jwtVerify(idToken, googleJwks, {
      issuer: `https://securetoken.google.com/${config.firebaseProjectId}`,
      audience: config.firebaseProjectId,
    })
    c.set("authUser", payload)
    c.set("authToken", idToken)
    uid = typeof payload.sub === "string" ? payload.sub : undefined
  } catch (err: any) {
    return c.json(
      { status: "error", message: `Unauthorized: Invalid Firebase token (${err?.message || "verification failed"}).` },
      401
    )
  }

  if (uid && !config.adminUids.includes(uid) && (await isUserBanned(uid, idToken))) {
    return c.json(
      { status: "error", message: "Forbidden: Account is suspended." },
      403
    )
  }

  // Admin guard: mutating artwork overrides is an admin-only operation
  if (c.req.method !== "GET" && c.req.path.includes("/overrides")) {
    if (!uid || !config.adminUids.includes(uid)) {
      return c.json({ status: "error", message: "Forbidden: Admin privileges required." }, 403)
    }
  }

  return next()
}
