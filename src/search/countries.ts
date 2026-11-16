import { COUNTRY_CODE_TO_RU, RUSSIAN_COUNTRY_TO_CODE, resolveCountryCode } from "../utils/countries"
import { searchKey } from "./text"

/**
 * Country filtering for catalog search.
 *
 * Upstream cards are inconsistent: `/discover` honours `with_origin_country`,
 * while search cards usually carry no country at all. We therefore keep an
 * explicit tri-state per item: matched / definitely-mismatched / unknown.
 * "Unknown" is never silently treated as a match.
 */

const RU_NAME_TO_CODE = new Map<string, string>()
for (const [code, ru] of Object.entries(COUNTRY_CODE_TO_RU)) {
  RU_NAME_TO_CODE.set(searchKey(ru), code)
}
for (const [ru, code] of Object.entries(RUSSIAN_COUNTRY_TO_CODE)) {
  if (!RU_NAME_TO_CODE.has(searchKey(ru))) RU_NAME_TO_CODE.set(searchKey(ru), code)
}
RU_NAME_TO_CODE.set(searchKey("сша"), "US")
RU_NAME_TO_CODE.set(searchKey("usa"), "US")
RU_NAME_TO_CODE.set(searchKey("uk"), "GB")
RU_NAME_TO_CODE.set(searchKey("великобритания"), "GB")
RU_NAME_TO_CODE.set(searchKey("ссср"), "SU")
RU_NAME_TO_CODE.set(searchKey("корея"), "KR")

const EXTRA_ISO_CODES = new Set(["SU", "XC", "XK"])

export function isIsoCountryCode(value: string): boolean {
  const code = value.trim().toUpperCase()
  if (!/^[A-Z]{2}$/.test(code)) return false
  return Boolean(COUNTRY_CODE_TO_RU[code]) || EXTRA_ISO_CODES.has(code)
}

/** Resolve one user token (ISO code, Russian or English name) to an ISO code. */
export function resolveCountryToken(token: string): string | undefined {
  const trimmed = token.trim()
  if (!trimmed) return undefined
  const upper = trimmed.toUpperCase()
  if (isIsoCountryCode(upper)) return upper
  const byRuName = RU_NAME_TO_CODE.get(searchKey(trimmed))
  if (byRuName) return byRuName
  const resolved = resolveCountryCode(trimmed)
  if (resolved) {
    const first = resolved.split("|")[0]
    if (first && isIsoCountryCode(first)) return first.toUpperCase()
  }
  return undefined
}

/** Parse a comma/pipe separated country list. Returns unknown tokens separately. */
export function parseCountryList(raw: string | undefined): { codes: string[]; unknown: string[] } {
  const codes: string[] = []
  const unknown: string[] = []
  if (!raw) return { codes, unknown }
  for (const token of raw.split(/[,|]/).map((part) => part.trim()).filter(Boolean)) {
    const code = resolveCountryToken(token)
    if (!code) {
      unknown.push(token)
      continue
    }
    if (!codes.includes(code)) codes.push(code)
  }
  return { codes, unknown }
}

/**
 * ISO codes for a catalog card. Cards expose either localized names
 * ("США"), ISO codes ("US") or `{ iso_3166_1 }`-shaped objects already mapped
 * to names. Unknown entries are dropped; an empty array means "no evidence".
 */
export function itemCountryCodes(countries: string[] | undefined | null): string[] {
  if (!Array.isArray(countries)) return []
  const codes: string[] = []
  for (const value of countries) {
    if (!value) continue
    const code = resolveCountryToken(String(value))
    if (code && !codes.includes(code)) codes.push(code)
  }
  return codes
}
