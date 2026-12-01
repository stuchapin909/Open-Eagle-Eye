# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased — timezone fill]

### Fixed
- 273 remote cameras (mostly Alaska, Ontario, Alberta) had no timezone because no town lies within 25 km. `fill-location-metadata.mjs` now takes their timezone from the nearest camera of the same provider within 150 km (same state/province), falling back to the nearest town in the same country; town lookups no longer cross borders. Blank timezones: 455 → 182 (the rest have no coordinates).
- Upload-time check (`validate-registry.js`) no longer deletes cameras for a blank city (now a warning — remote cameras have none) or for a one-off image failure when only metadata changed (left to the nightly validator and its safety brake). Found when this PR's 273 timezone fixes would otherwise have removed 271 cameras on merge.

## [Unreleased — provider connectors]

### Added
- `scripts/sync-providers.mjs` + `sources/connectors.json`: weekly sync of 13 providers on the shared 511 platform from their official camera lists. Known cameras are matched by image URL, or — for providers that renumber cameras (Utah, Nevada, Georgia) — by an unmatched camera of the same provider within 50 m, so renumbering doesn't create duplicates. New cameras are queued through `removed-cameras.json` and only go live after passing the liveness check. Nothing is deleted or renamed by the sync.
- Weekly workflow now runs: provider sync → re-check → GeoNames location fill → counts/manifest
- Catalog: `us-new-england-511`, `us-alaska-511`

### Changed
- `.registry-state.json` is saved compactly: healthy cameras are omitted (readers already default to "active") and per-run timestamps are dropped. Rewriting every camera's `last_checked` each night made this file 77 MB of the repository's 91 MB history; it is now ~1 KB and only changes when a camera's health changes. Existing history is untouched.

## [Unreleased — registry quality]

### Fixed
- Security: `cross-spawn` 7.1.2 (Dependabot #1, critical, command injection on Windows)
- Registry metadata: 1,786 blank or "Unknown" cities filled with the nearest GeoNames town within 25 km of the camera's coordinates; 7 timezones and 3 countries filled (countries only from an explicit country name in the camera name). Entries failing the schema check: 578 → 161; "Unknown" cities: 1,394 → 18. New script: `scripts/fill-location-metadata.mjs` (offline, CC BY 4.0 attribution in README)
- Removed 1 duplicate camera (`nc-1857-us1-durham-rd` shared its image URL with `nc-1855-nc98-durham-rd`)

## [Unreleased — self-cleaning, merged #67]

### Registry
- **30,724 → 40,283 cameras.** All 11,893 removed or re-imported candidates were re-tested from GitHub's runners with the nightly rules; 9,559 passed and were restored, 2,334 stay in `removed-cameras.json` for weekly re-checks. Largest gains: Spain DGT 1,932 · 511NY 1,820 · Oregon TripCheck 1,186 · NYC DOT 974 · North Carolina 876 (DriveNC) · Minnesota 870 · Finland 432 · Wisconsin 339 · Georgia 244 · Alberta 201
- `docs/coverage-map.svg` redrawn from real camera coordinates (was 11 hard-coded country dots)

### Fixed
- Nightly validator no longer wipes whole providers during outages: a **safety brake** holds cameras when more than max(25, 10%) of one provider's cameras, or more than 3% of the registry, become due for removal on the same night; held cameras are removed only after 7 consecutive failed nights. (Between April and November 2026 single nights removed all of Oregon, all of New York state, Minnesota's 403 burst, and more — about 3,850 of those cameras still worked.)
- Liveness check rejects the 511-platform "no image" placeholder PNG, which was being counted as a live camera (~1,100 registry entries estimated by sampling)

### Added
- `removed-cameras.json`: removed cameras are kept instead of discarded; seeded from git history with every camera the nightly validator removed since March 2026
- `recheck-removed.js` + weekly `recheck-removed.yml`: re-tests removed cameras with the nightly rules and restores those that work again
- `src/liveness.js` (shared nightly/re-check rules) and `src/registry-maintenance.js` (brake + graveyard logic) with unit tests
- `scripts/import-moved-providers.mjs`: re-imports 511NY (now incl. 1,076 NYC DOT cameras), Spain DGT (DATEX II feed, new image host), and DriveNC (NCDOT's replacement for the retired eapps API); old camera ids reused where matched
- `es-dgt` source in `sources/catalog.*`

### Removed
- Vision AI re-check (GitHub Models GPT-4o-mini) from the nightly and push validators: it returned no verdict on any of the 52 failures in the last four nightly runs and only ran on cameras that had already failed. Replaced by a same-night retry and placeholder fingerprints.
- Unused cron mode of `validate-registry.js` (the workflow only runs it on push/PR); it also removed cameras without the safety brake
- 37 leftover one-off script and state files from `scripts/` (discovery state, ad-hoc test scripts, Python probes, scripts hard-coded to `/root/projects/...`); all remain in git history

### Changed
- `validate-registry.js` (push/PR) uses the shared `src/liveness.js` rules and only comments on PRs that add or change cameras
- `publish.yml` uses npm trusted publishing (OIDC) instead of a stored npm token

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
