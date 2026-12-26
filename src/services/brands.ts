import { paramountWordmarkDarkPngBase64 } from "./approvedBrandLogoAssets/paramountWordmarkDark"
import { paramountWordmarkLightPngBase64 } from "./approvedBrandLogoAssets/paramountWordmarkLight"
import { twentiethCenturyStudiosDarkPngBase64 } from "./approvedBrandLogoAssets/twentiethCenturyStudiosDark"
import { twentiethCenturyStudiosLightPngBase64 } from "./approvedBrandLogoAssets/twentiethCenturyStudiosLight"
import { dreamworksDarkPngBase64 } from "./approvedBrandLogoAssets/dreamworksDark"
import { dreamworksLightPngBase64 } from "./approvedBrandLogoAssets/dreamworksLight"
import { marvelStudiosDarkPngBase64 } from "./brandLogoAssets"
import { LRUCache } from "lru-cache"
import { config } from "../config"
import { searchKey } from "../search/text"
import { tmdbFetch, TmdbHttpError } from "./tmdb"

export type BrandKind = "company" | "network"
export type CatalogBrand = (typeof config.studios)[number]
export interface BrandScope { kind: BrandKind; id: number; brand?: CatalogBrand }

export function parseBrandId(value: string): number | undefined {
  if (!/^\d{1,10}$/.test(value)) return undefined
  const id = Number(value)
  return Number.isSafeInteger(id) && id > 0 && id <= 2147483647 ? id : undefined
}

function scopeOfBrand(brand: CatalogBrand): BrandScope | undefined {
  const id = brand.isNetwork ? brand.tmdbNetworkId : brand.tmdbCompanyId
  return id ? { kind: brand.isNetwork ? "network" : "company", id, brand } : undefined
}

export function resolveBrandScope(raw: string): BrandScope | undefined {
  const value = raw.trim().toLowerCase()
  const explicit = /^(company|network):(\d+)$/.exec(value)
  if (explicit) {
    const id = parseBrandId(explicit[2])
    if (!id) return undefined
    const kind = explicit[1] as BrandKind
    const brand = config.studios.find((b) => scopeOfBrand(b)?.kind === kind && scopeOfBrand(b)?.id === id)
    return { kind, id, brand }
  }
  // Match exact name or slug first: Disney and Disney+ / Paramount and Paramount+ are distinct.
  const keys = (b: CatalogBrand) => [b.id, b.slug, b.name, ...(b.aliases ?? [])]
  let brand = config.studios.find((b) => keys(b).some((k) => k.toLowerCase() === value))
  const numeric = parseBrandId(value)
  if (!brand && numeric) {
    // Before typed scopes, bare IDs defaulted to companies except four existing networks.
    // Adding new network IDs must not silently reinterpret old numeric company URLs.
    const legacyNetwork = [213, 49, 2552, 1024].includes(numeric)
    brand = config.studios.find((b) => scopeOfBrand(b)?.id === numeric && scopeOfBrand(b)?.kind === (legacyNetwork ? "network" : "company"))
    return brand ? scopeOfBrand(brand) : { kind: "company", id: numeric }
  }
  if (!brand) {
    const matches = config.studios.filter((b) => keys(b).some((k) => searchKey(k) === searchKey(value)))
    if (matches.length === 1) brand = matches[0]
  }
  return brand ? scopeOfBrand(brand) : undefined
}

export function brandLogoUrl(kind: BrandKind, id: number): string {
  // Do not trust request Host / forwarded headers or an arbitrary configured CDN.
  // PUBLIC_API_BASE_URL is the explicit API origin, independent of image CDN config.
  let origin = "https://api.slooshapp.ru"
  try {
    const url = new URL(process.env.PUBLIC_API_BASE_URL || "")
    if (url.protocol === "https:" && !url.username && !url.password) origin = url.origin
  } catch { /* use primary API origin */ }
  return `${origin}/api/v1/brand-logos/${kind}/${id}`
}

const POSITIVE_TTL = 24 * 60 * 60 * 1000
const NEGATIVE_TTL = 60 * 60 * 1000
const logos = new LRUCache<string, { path: string | null }>({ max: 1000 })
const pending = new Map<string, Promise<string | null>>()
// Limit concurrent cold unique-ID requests, even across anonymous clients.
const MAX_CONCURRENT = 8

// Source-reviewed exceptions only: each entry is either an approved alternate
// TMDB path or an individually reviewed PNG embedded as base64.
// Appearance-specific exceptions are separate from the default, theme-neutral catalog.
type BrandLogoOverride = { tmdbPath: string } | { pngBase64: string }
const logoOverrides: Readonly<Record<string, BrandLogoOverride>> = {}
const darkLogoOverrides: Readonly<Record<string, BrandLogoOverride>> = {
  "company:420": { pngBase64: marvelStudiosDarkPngBase64 },
  "company:4": { pngBase64: paramountWordmarkDarkPngBase64 },
  "company:127928": { pngBase64: twentiethCenturyStudiosDarkPngBase64 },
  "company:521": { pngBase64: dreamworksDarkPngBase64 },
}
const lightLogoOverrides: Readonly<Record<string, BrandLogoOverride>> = {
  "company:4": { pngBase64: paramountWordmarkLightPngBase64 },
  "company:127928": { pngBase64: twentiethCenturyStudiosLightPngBase64 },
  "company:521": { pngBase64: dreamworksLightPngBase64 },
}
const MAX_OVERRIDE_BYTES = 512 * 1024

export function decodeBrandLogoOverride(value: string): Uint8Array | undefined {
  if (value.length > Math.ceil(MAX_OVERRIDE_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return
  try {
    const raw = atob(value)
    if (raw.length < 24 || raw.length > MAX_OVERRIDE_BYTES) return
    const pngSignature = [137, 80, 78, 71, 13, 10, 26, 10]
    if (!pngSignature.every((b, i) => raw.charCodeAt(i) === b)) return
    return Uint8Array.from(raw, (ch) => ch.charCodeAt(0))
  } catch { return undefined }
}

export function getBrandLogoPngOverride(kind: BrandKind, id: number, appearance?: string): Uint8Array | undefined {
  const key = `${kind}:${id}`
  const appearanceOverride = appearance === "dark" ? darkLogoOverrides[key]
    : appearance === "light" ? lightLogoOverrides[key]
    : undefined
  const override = appearanceOverride ?? logoOverrides[key]
  return override && "pngBase64" in override ? decodeBrandLogoOverride(override.pngBase64) : undefined
}
function isLogoPath(value: unknown): value is string {
  return typeof value === "string" && /^\/[a-zA-Z0-9_-]+\.png$/i.test(value)
}

export class BrandLogoBusy extends Error {}

export async function resolveBrandLogoPath(kind: BrandKind, id: number): Promise<string | null> {
  const key = `${kind}:${id}`
  const override = logoOverrides[key]
  if (override && "tmdbPath" in override && isLogoPath(override.tmdbPath)) return override.tmdbPath
  const cached = logos.get(key)
  if (cached) return cached.path
  const active = pending.get(key)
  if (active) return active
  if (pending.size >= MAX_CONCURRENT) throw new BrandLogoBusy()
  const request = (async () => {
    let path: string | null = null
    try {
      const metadata = await tmdbFetch<{ logo_path?: unknown }>(`/${kind}/${id}`, { language: "" }, { timeoutMs: 3500 })
      if (isLogoPath(metadata.logo_path)) path = metadata.logo_path
    } catch (error) {
      if (!(error instanceof TmdbHttpError && error.status === 404)) throw error
    }
    logos.set(key, { path }, { ttl: path ? POSITIVE_TTL : NEGATIVE_TTL })
    return path
  })().finally(() => pending.delete(key))
  pending.set(key, request)
  return request
}
