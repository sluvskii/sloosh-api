import type { Context, Next } from "hono"
import { createRemoteJWKSet, jwtVerify } from "jose"
import { LRUCache } from "lru-cache"
import { config } from "../config"
import { extractApiKey, isValidApiKey } from "./auth"

// Google Public JWKS for Firebase ID Tokens
const GOOGLE_JWKS_URL = new URL(
  "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com"
)
const googleJwks = createRemoteJWKSet(GOOGLE_JWKS_URL, {
  cacheMaxAge: 6 * 60 * 60 * 1000, // 6 hours
})

// LRU Cache for Nonces to prevent replay attacks (120-second TTL)
const nonceCache = new LRUCache<string, boolean>({
  max: 50000,
  ttl: 120 * 1000, // 120 seconds
})

/**
 * Computes HMAC-SHA256 hex digest using Web Crypto API (supported on Vercel Edge, Cloudflare, Bun, Node)
 */
async function computeHmacSha256(keyStr: string, message: string): Promise<string> {
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(keyStr),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  )
  const signature = await crypto.subtle.sign("HMAC", key, enc.encode(message))
  return Array.from(new Uint8Array(signature))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
}

/**
 * Constant-time string comparison to prevent timing attacks
 */
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let result = 0
  for (let i = 0; i < a.length; i++) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return result === 0
}

/**
 * Multi-layer Security Middleware:
 * 1. Verifies dynamic HMAC-SHA256 signature (Method, Path, Timestamp, Nonce)
 * 2. Enforces timestamp drift protection (within 60 seconds)
 * 3. Enforces single-use Nonce (prevents replay attacks)
 * 4. Verifies genuine Google Firebase ID Token (cryptographic RS256 JWT)
 * 5. Supports graceful fallback to allowed legacy API keys during migration
 */
export async function securityMiddleware(c: Context, next: Next) {
  if (c.req.method === "OPTIONS") {
    return next()
  }

  // Allow public image CDN proxy routes
  if (c.req.path.startsWith("/api/v1/images/")) {
    return next()
  }

  // 1. Check for modern dynamic credentials
  const timestampHeader = c.req.header("X-Sloosh-Timestamp")
  const nonceHeader = c.req.header("X-Sloosh-Nonce")
  const signatureHeader = c.req.header("X-Sloosh-Signature")
  const authHeader = c.req.header("Authorization") || c.req.header("authorization")

  const hasModernHeaders = Boolean(timestampHeader && nonceHeader && signatureHeader)

  if (hasModernHeaders) {
    const rawTimestamp = parseInt(timestampHeader!, 10)
    if (isNaN(rawTimestamp)) {
      return c.json({ status: "error", message: "Unauthorized: Invalid timestamp." }, 401)
    }

    // Convert milliseconds to seconds if needed
    const timestampSec = rawTimestamp > 10_000_000_000 ? Math.floor(rawTimestamp / 1000) : rawTimestamp
    const currentSec = Math.floor(Date.now() / 1000)

    // A. Timestamp drift check (+/- 60 seconds)
    if (Math.abs(currentSec - timestampSec) > 60) {
      return c.json({ status: "error", message: "Unauthorized: Request timestamp expired or invalid." }, 401)
    }

    // B. Replay attack check: Nonce must be unique within TTL window
    const nonce = nonceHeader!.trim()
    if (nonce.length < 8 || nonceCache.has(nonce)) {
      return c.json({ status: "error", message: "Unauthorized: Replay attack detected. Nonce reused." }, 401)
    }
    nonceCache.set(nonce, true)

    // C. HMAC signature check: METHOD:PATH:TIMESTAMP:NONCE
    const normalizedMethod = c.req.method.toUpperCase()
    const normalizedPath = c.req.path
    const message = `${normalizedMethod}:${normalizedPath}:${rawTimestamp}:${nonce}`
    const expectedSignature = await computeHmacSha256(config.hmacSecret, message)

    if (!constantTimeEqual(signatureHeader!.trim().toLowerCase(), expectedSignature.toLowerCase())) {
      return c.json({ status: "error", message: "Unauthorized: Invalid request signature." }, 401)
    }

    // D. Firebase ID Token check (if provided or required)
    if (authHeader && authHeader.toLowerCase().startsWith("bearer ")) {
      const idToken = authHeader.slice(7).trim()
      try {
        const { payload } = await jwtVerify(idToken, googleJwks, {
          issuer: `https://securetoken.google.com/${config.firebaseProjectId}`,
          audience: config.firebaseProjectId,
        })
        c.set("authUser", payload)
      } catch (err: any) {
        // If Bearer token is invalid/expired
        return c.json({ status: "error", message: `Unauthorized: Invalid Firebase token (${err?.message || "verification failed"}).` }, 401)
      }
    }

    // Request is fully authenticated via modern secure pipeline!
    return next()
  }

  // 2. Dual-mode fallback: check legacy API key (for testing and backward compatibility)
  const legacyApiKey = extractApiKey(c)
  if (legacyApiKey && isValidApiKey(legacyApiKey)) {
    // Valid legacy API key accepted during grace period
    return next()
  }

  return c.json(
    {
      status: "error",
      message: "Unauthorized: Access to sloosh API is restricted. Valid authentication required.",
    },
    401
  )
}
