import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { SignJWT, exportJWK, generateKeyPair, type KeyLike } from "jose"

/**
 * Local Firebase-compatible identity provider for tests and the preview server.
 *
 * It replaces only the *key source* (`FIREBASE_JWKS_URL`): tokens are still real
 * RS256 JWTs and the middleware still validates signature, issuer and audience.
 * There is no "skip auth" switch. Production keeps the Google JWKS default.
 *
 * `startIdentityProvider()` must run before `src/config` is imported, so callers
 * import config-dependent modules dynamically.
 */
export const projectId = "sloosh-test"
export const issuer = `https://securetoken.google.com/${projectId}`

let server: Server | undefined
let signingKey: KeyLike | undefined
let ready: Promise<void> | undefined

export function startIdentityProvider(port = 0): Promise<void> {
  if (!ready) {
    ready = (async () => {
      const { publicKey, privateKey } = await generateKeyPair("RS256")
      signingKey = privateKey
      const jwk = { ...(await exportJWK(publicKey)), kid: "test-key", alg: "RS256", use: "sig" }
      server = createServer((request, response) => {
        if (request.url === "/jwks") {
          response.setHeader("content-type", "application/json")
          response.setHeader("cache-control", "no-store")
          response.end(JSON.stringify({ keys: [jwk] }))
          return
        }
        response.statusCode = 404
        response.end("not found")
      })
      await new Promise<void>((resolve, reject) => {
        server?.once("error", reject)
        server?.listen(port, "127.0.0.1", () => resolve())
      })
      const actualPort = (server.address() as AddressInfo).port
      process.env.FIREBASE_JWKS_URL = `http://127.0.0.1:${actualPort}/jwks`
      process.env.FIREBASE_PROJECT_ID = projectId
      process.env.ADMIN_UIDS = process.env.ADMIN_UIDS || "admin-uid"
    })()
  }
  return ready
}

export interface TokenOptions {
  audience?: string
  issuer?: string
  expiresIn?: string
  omitExpiration?: boolean
}

export async function tokenFor(uid: string, options: TokenOptions = {}): Promise<string> {
  await startIdentityProvider()
  if (!signingKey) throw new Error("identity provider is not ready")
  const jwt = new SignJWT({ sub: uid, uid })
    .setProtectedHeader({ alg: "RS256", kid: "test-key" })
    .setIssuer(options.issuer || issuer)
    .setAudience(options.audience || projectId)
    .setSubject(uid)
    .setIssuedAt()
  if (!options.omitExpiration) jwt.setExpirationTime(options.expiresIn || "1h")
  return jwt.sign(signingKey)
}

export async function closeIdentityProvider(): Promise<void> {
  if (!server) return
  await new Promise<void>((resolve) => server?.close(() => resolve()))
  server = undefined
  ready = undefined
}
