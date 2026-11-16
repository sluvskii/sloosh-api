# sloosh-api

The dedicated backend API service for the **sloosh** ecosystem. Built with TypeScript, Hono web framework, and deployed to Vercel Edge Runtime.

## Features
- **Unified catalog search contract**: `/api/v1|v2/search` and `/discover` share one normalized
  request/response model — title text plus structural filters, per-branch upstream parameters,
  deterministic mixed-type ordering and explicit error codes. See [docs/search-contract.md](docs/search-contract.md).
- **Server-side suggestions & bounded typo correction**: `/search/suggestions` and a disclosed
  query correction that never replaces a non-empty result.
- **Cache correctness**: cache keys include every result-changing field and the contract version;
  empty answers expire in 45 s and upstream failures are never cached.
- **Edge CDN Caching**: Sub-30ms global response times with automated stale-while-revalidate headers.
- **TMDB Integration**: Enriched movie, TV, collection, and person endpoints with smart genre-based similar media fallbacks.
- **Dynamic Stream Config**: Authenticated streaming token rotation and failover.
- **TMDB Image Proxy**: Streaming proxy to bypass ISP restrictions in restricted regions.
- **Russian Localization Engine**: Country and genre translation and normalized crew parsing.

## Running Locally
```bash
bun install
bun run dev
```

## Development commands
```bash
npm install                # dependencies + dev tooling (tsx)
npm test                   # 80 contract/service/route tests against a deterministic mock catalog
npm run typecheck          # tsc --noEmit
npm run preview            # real routers + local test identity provider + demo page on :3000/preview
node tools/search-verify/run.mjs   # authenticated acceptance run against a running preview
```

Preview and tests never touch the production catalog or production credentials. They use
`tests/helpers/mock-catalog.ts` (deterministic fixtures, includes posterless announcements, fresh
low-vote releases, anime mixed scopes and a person match) and a locally generated RS256 identity
provider. JWT verification is **not** disabled: only the key source (`FIREBASE_JWKS_URL`) is
redirected in those environments.

## Environment Variables
- TMDB_TOKEN: The Movie Database Read Access Token
- ALLOHA_TOKEN: Primary streaming balancer token
- ALLOHA_BACKUP_TOKENS: Comma-separated backup tokens (or ALLOHA_BACKUP_TOKEN_1, ALLOHA_BACKUP_TOKEN_2)
- FIREBASE_PROJECT_ID: Firebase project for ID-token verification (default: sloosh-77434)
- ADMIN_UIDS: Comma-separated Firebase UIDs allowed to mutate media artwork overrides
- FIREBASE_JWKS_URL: **preview/testing only** — alternative JWKS endpoint. Signature, issuer and
  audience are always verified; production should leave it unset (Google JWKS).
- DEFAULT_LANGUAGE: Localization language (default: ru-RU)

## Search documentation
- [docs/search-contract.md](docs/search-contract.md) — parameters, response fields, errors, caching, limits.
- [docs/ios-contract-changes.md](docs/ios-contract-changes.md) — what the iOS client must change.
- [docs/search-verification-report.md](docs/search-verification-report.md) — what was verified, how, and what was not.
