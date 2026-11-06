import type { Context, Next } from "hono"
import { createRemoteJWKSet, jwtVerify } from "jose"
import { config } from "../config"

// Google Public JWKS for Firebase ID Tokens
const GOOGLE_JWKS_URL = new URL(
  "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com"
)
const googleJwks = createRemoteJWKSet(GOOGLE_JWKS_URL, {
  cacheMaxAge: 6 * 60 * 60 * 1000, // 6 hours
})

// Firebase App Check JWKS — DeviceCheck/App Attest tokens are exchanged (client-side)
// for short-lived App Check JWTs, signed by Google and verifiable with this key set.
const APPCHECK_JWKS_URL = new URL("https://firebaseappcheck.googleapis.com/v1/jwks")
const appCheckJwks = createRemoteJWKSet(APPCHECK_JWKS_URL, {
  cacheMaxAge: 60 * 60 * 1000, // 1 hour
})

/**
 * Extracts the legacy API key (X-API-Key / Authorization: Bearer) used ONLY by the
 * temporary migration grace path. No key is hardcoded anywhere — the allowlist comes
 * from the LEGACY_ALLOWED_API_KEYS env variable and dies together with the flag.
 */
function extractLegacyApiKey(c: Context): string | null {
  const xApiKey = c.req.header("X-API-Key") || c.req.header("x-api-key") || c.req.header("X-Api-Key")
  if (xApiKey) return xApiKey.trim()
  const authHeader = c.req.header("Authorization") || c.req.header("authorization")
  if (authHeader && authHeader.toLowerCase().startsWith("bearer ")) {
    return authHeader.slice(7).trim()
  }
  return null
}

/**
 * Single-layer Security Middleware (zero static secrets):
 * 1. Requires a cryptographically valid Firebase ID token (RS256, Google JWKS) on every /api route.
 *    The token is per-user, short-lived (~1h), refreshed by the client, and revocable per account.
 * 2. Optional Firebase App Check verification (DeviceCheck attestation) in off | monitor | enforce modes.
 * 3. Server-side admin guard: write access to media artwork overrides requires a UID whitelisted in ADMIN_UIDS.
 * 4. Temporary legacy-key grace branch (LEGACY_KEY_GRACE=true) keeps old client builds working
 *    during the rollout window; the allowlist lives only in env and is removed together with the flag.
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

  // 1. Firebase ID token is the only API credential
  if (authHeader && authHeader.toLowerCase().startsWith("bearer ")) {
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

    // 2. Firebase App Check (device attestation)
    if (config.appCheckMode !== "off") {
      const appCheckToken = c.req.header("X-Firebase-AppCheck")
      if (appCheckToken) {
        try {
          await jwtVerify(appCheckToken, appCheckJwks, {
            issuer: `https://firebaseappcheck.googleapis.com/${config.firebaseProjectId}`,
            audience: config.firebaseProjectId,
          })
        } catch (err: any) {
          if (config.appCheckMode === "enforce") {
            return c.json(
              { status: "error", message: `Unauthorized: Invalid App Check token (${err?.message || "verification failed"}).` },
              401
            )
          }
          console.warn(`[AppCheck:monitor] Invalid App Check token: ${err?.message || "unknown"}`)
        }
      } else {
        if (config.appCheckMode === "enforce") {
          return c.json({ status: "error", message: "Unauthorized: App Check token required." }, 401)
        }
        console.warn(`[AppCheck:monitor] Missing App Check token on ${c.req.method} ${c.req.path}`)
      }
    }
  } else if (config.legacyKeyGrace) {
    // 2b. Temporary legacy grace branch — old builds during the migration window.
    //     Serves public data only: without a verified identity the admin guard below still blocks writes.
    const legacyKey = extractLegacyApiKey(c)
    if (!(legacyKey && config.legacyAllowedApiKeys.includes(legacyKey))) {
      return c.json(
        {
          status: "error",
          message: "Unauthorized: Access to sloosh API is restricted. Sign in to continue.",
        },
        401
      )
    }
    c.header("X-Sloosh-Key-Deprecated", "true")
    if (c.req.method !== "GET" && c.req.path.includes("/overrides")) {
      return c.json({ status: "error", message: "Forbidden: Admin privileges required." }, 403)
    }
    return next()
  } else {
    // No Bearer and (no grace or key mismatch)
    return c.json(
      {
        status: "error",
        message: "Unauthorized: Access to sloosh API is restricted. Sign in to continue.",
      },
      401
    )
  }

  // 3. Admin guard: mutating artwork overrides is an admin-only operation.
  //    (GET /admin/overrides stays readable by every signed-in client — it drives curated artwork.)
  if (c.req.method !== "GET" && c.req.path.includes("/overrides")) {
    const uid = (c.get("authUser") as any)?.sub
    if (!uid || !config.adminUids.includes(uid)) {
      return c.json({ status: "error", message: "Forbidden: Admin privileges required." }, 403)
    }
  }

  return next()
}
