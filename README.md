# sloosh-api

The dedicated backend API service for the **sloosh** ecosystem. Built with TypeScript, Hono web framework, and deployed to Vercel Edge Runtime.

## Features
- **Edge CDN Caching**: Sub-30ms global response times with automated stale-while-revalidate headers.
- **TMDB Integration**: Enriched movie, TV, collection, and person endpoints with smart genre-based similar media fallbacks.
- **Dynamic Stream Config**: Authenticated streaming token rotation and failover.
- **TMDB Image Proxy**: Streaming proxy to bypass ISP restrictions in restricted regions.
- **Russian Localization Engine**: Country and genre translation and normalized crew parsing.

## Running Locally
`ash
bun install
bun run dev
`

## Environment Variables
- FIREBASE_PROJECT_ID: Firebase project for ID-token verification (default: sloosh-77434)
- APPCHECK_MODE: Firebase App Check handling — off | monitor | enforce
- ADMIN_UIDS: Comma-separated Firebase UIDs allowed to mutate media artwork overrides
- LEGACY_KEY_GRACE / LEGACY_ALLOWED_API_KEYS: temporary migration window for old client builds (remove after rollout)
- TMDB_TOKEN: The Movie Database Read Access Token
- ALLOHA_TOKEN: Primary streaming balancer token
- ALLOHA_BACKUP_TOKENS: Comma-separated backup tokens (or ALLOHA_BACKUP_TOKEN_1, ALLOHA_BACKUP_TOKEN_2)
