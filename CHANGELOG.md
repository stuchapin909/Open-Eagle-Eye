# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [8.1.0] - 2026-11-30

### Fixed
- `validate-registry.js`: magic-byte content-type fallback no longer throws (`const ct` → `let ct`), matching `server.js` (#51)
- `list_cameras`: stop embedding the full city-count map (~50KB) on every response; opt in with `include_aggregates` or use `cameras://stats` (#52)
- Redirect hops re-validated with `isSafeUrl` + DNS pin via shared `safeHttpGet` (server, validators, MJPEG path), plus IPv4-mapped IPv6 SSRF hardening, cross-origin redirect header stripping, and `allow_insecure_http` redirect enforcement (#55)
- Registry `auth` field normalized to boolean `false` or real `key_required` objects; empty/`null`/`{required:false}` removed (#54)
- `.registry-state.json` ghost keys pruned; merge-shards prunes on every nightly merge (#54)
- Snapshot responses include `city` and `coordinates` (parity with README examples)
- `update-counts.js` rewrites README country **table** via markers (was expecting bullet list → silent drift) (R6)
- `index.js`: fetch remote `registry-manifest.json` first (falling back locally only if offline) and omit it from the npm tarball so npm users always receive nightly updates
- `src/geo-index.js`: use exact bounding-box prefilter + Haversine in `nearby_cameras` (100% recall across all radii and category filters) and report true `total` count in `search_cameras`
- `scripts/validate-new-entries.js`: fix unreachable `auth` schema validation
- `.github/workflows/parallel-validation.yml`: drop gitignored `stats.json` from `git add`

### Added
- Shared `VALID_CATEGORIES` includes specialty tags (`beach`, `volcano`, `ski_resort`, …) (#54)
- `normalizeAuth`, `safeHttpGet`, `validateRedirectTarget`, `buildPinnedLookup` in `src/security.js`
- **R1:** `registry-manifest.json` + checksum-verified bootstrap (`index.js`)
- **R2:** completeness policy, `completeness` on camera meta, `list_cameras` filter, `scripts/backfill-metadata.mjs`
- **R3:** exact bounding-box nearby index + inverted text index (`src/geo-index.js`) for nearby/search
- **R4:** expanded unit tests + `testdata/cameras.fixture.json` + CI `test.yml` + `scripts/bench-search.mjs`
- **R5:** issue/PR templates, CODE_OF_CONDUCT, topics (via PR notes)
- **R7:** `sources/catalog.json` + prefix `source_id` inference + provenance on tool meta
- **R8:** `docs/demo.md`, example MCP configs, `traffic-check` / `weather-check` prompts
- **R9:** per-host rate limit, `allow_insecure_http` config, SECURITY abuse path
- Unit tests for auth, redirects, IPv4-mapped IPv6 SSRF, geo-index recall, provenance, rate-limit

### Changed
- User-Agent identifies OpenEagleEye + project URL on MCP fetches while `validate-shard.js` retains its proven validator UA
- Nightly validator and push-triggered `validate-registry.yml` both rebuild `registry-manifest.json`, so the checksum never lags `cameras.json`; the builder skips writing when nothing changed
- Bootstrap reports every failed download attempt instead of only the last one

### Security
- Dependencies updated: `@modelcontextprotocol/sdk` 1.28.0 → 1.32.2, `axios` 1.14.0 → 1.21.1, `zod` 4.3.6 → 4.6.7, plus `npm audit fix` for transitive packages (`proxy-addr`, `ip-address`, `hono`, `qs`); `npm audit` now reports 0 vulnerabilities

### Documentation
- README MCP tool table documents all 13 tools plus `cameras://stats` and all 3 prompts (#53)
- README country counts resynced from current `cameras.json`
- CONTRIBUTING: expanded categories, auth shape, completeness + provenance policy
- SECURITY: redirect re-validation, client identity, rate limit, checksum bootstrap

## [8.0.0] - 2026-03-31

### Added
- Expanded MCP surface: `get_snapshots`, `get_camera_info`, `nearby_cameras`, `explore_cameras`
- Parallel nightly validation shards with vision recheck
- Local camera layer (`add_local_camera` / `list_local` / `remove_local` / `submit_local`)
- Shared `src/security.js` SSRF + magic-byte checks with unit tests

### Notes
- Registry (`cameras.json`) is fetched at runtime from GitHub; not shipped in the npm tarball
- npm package name: `openeagleeye`

## [1.0.0] - 2026-03-30

Initial public release (then branded Open Public Cam) — MCP server over a curated public-camera registry.
