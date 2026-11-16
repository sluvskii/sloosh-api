/**
 * Opaque pagination cursor.
 *
 * The cursor is stateless: it only pins the page that continuation resumed from
 * and the fingerprint of the normalized query, so a cursor can never be replayed
 * against different filters. It is additive — legacy `page` pagination keeps
 * working with identical results.
 */
export interface SearchCursor {
  v: number
  /** Fingerprint of the normalized criteria (filters, order, text) — not the page. */
  q: string
  page: number
}

export const CURSOR_VERSION = 1

function toBase64Url(value: string): string {
  const bytes = new TextEncoder().encode(value)
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

function fromBase64Url(value: string): string | undefined {
  try {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4)
    const binary = atob(padded)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    return new TextDecoder().decode(bytes)
  } catch {
    return undefined
  }
}

export function encodeCursor(cursor: SearchCursor): string {
  return toBase64Url(JSON.stringify({ v: cursor.v, q: cursor.q, p: cursor.page }))
}

export function decodeCursor(raw: string | undefined): SearchCursor | undefined {
  if (!raw) return undefined
  const decoded = fromBase64Url(raw.trim())
  if (!decoded) return undefined
  try {
    const parsed = JSON.parse(decoded) as { v?: number; q?: string; p?: number }
    if (parsed.v !== CURSOR_VERSION) return undefined
    if (typeof parsed.q !== "string" || !parsed.q) return undefined
    if (!Number.isInteger(parsed.p) || (parsed.p as number) < 1) return undefined
    return { v: CURSOR_VERSION, q: parsed.q, page: parsed.p as number }
  } catch {
    return undefined
  }
}

/** Small deterministic, non-cryptographic fingerprint for query identity. */
export function fingerprint(value: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(36)
}
