import type { Context, Next } from "hono"
import { createRemoteJWKSet, jwtVerify } from "jose"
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

/**
 * Pure Zero-Static-Secrets Security Middleware:
 * 1. Requires a cryptographically valid Firebase ID token (RS256, Google JWKS) on every /api route.
 *    The token is per-user, short-lived (~1h), refreshed automatically by the client, and revocable.
 * 2. Server-side admin guard: mutating artwork overrides requires a UID whitelisted in ADMIN_UIDS.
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
  try {
    const { payload } = await jwtVerify(idToken, googleJwks, {
      issuer: `https://securetoken.google.com/${config.firebaseProjectId}`,
      audience: config.firebaseProjectId,
    })
    c.set("authUser", payload)
  } catch (err: any) {
    return c.json(
      { status: "error", message: `Unauthorized: Invalid Firebase token (${err?.message || "verification failed"}).` },
      401
    )
  }

  // Admin guard: mutating artwork overrides is an admin-only operation
  if (c.req.method !== "GET" && c.req.path.includes("/overrides")) {
    const uid = (c.get("authUser") as any)?.sub
    if (!uid || !config.adminUids.includes(uid)) {
      return c.json({ status: "error", message: "Forbidden: Admin privileges required." }, 403)
    }
  }

  return next()
}
