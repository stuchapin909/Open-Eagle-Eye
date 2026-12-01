#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import fs from "fs";
import path from "path";
import os from "os";
import crypto from "crypto";
import { fileURLToPath } from "url";
import { getHeadersForUrl, detectImageType, safeHttpGet, VALID_CATEGORIES } from "./src/security.js";
import { ghIssueCreate, classifyGhError, checkGhAuth, checkDuplicateUrls } from "./src/github.js";
import { buildCameraIndexes, queryNearby, querySearchDetailed } from "./src/geo-index.js";
import { createHostRateLimiter } from "./src/rate-limit.js";
import { attachProvenance, assessCompleteness, DEFAULT_CATALOG } from "./src/provenance.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8")).version;
const CACHE_DIR = path.join(os.homedir(), ".openeagleeye");
const CAMERAS_PATH = path.join(CACHE_DIR, "cameras.json");
const LOCAL_PATH = path.join(CACHE_DIR, "local-cameras.json");
const LOG_PATH = path.join(CACHE_DIR, ".registry-state.json");
const SNAPSHOTS_DIR = path.join(CACHE_DIR, "snapshots");
const CONFIG_PATH = path.join(CACHE_DIR, "config.json");
const ALLOWED_TYPES = ["image/jpeg", "image/png"];
const CATEGORY_ENUM = /** @type {[string, ...string[]]} */ (VALID_CATEGORIES);

const COUNTRY_ALIASES = {
  uk: "gb", england: "gb", britain: "gb", "great britain": "gb", "united kingdom": "gb",
  usa: "us", america: "us", "united states": "us", "united states of america": "us",
  australia: "au", japan: "jp", singapore: "sg", "hong kong": "hk", ireland: "ie",
  "new zealand": "nz", finland: "fi", brazil: "br", canada: "ca", france: "fr",
  germany: "de", netherlands: "nl", norway: "no", sweden: "se", switzerland: "ch",
  china: "cn", "south korea": "kr", korea: "kr",
};

const readJson = (p, fallback) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return fallback; } };
const normalizeCountry = (s) => (s ? COUNTRY_ALIASES[s.toLowerCase().trim()] || s.toLowerCase().trim() : "");
const ok = (data, pretty = false) => ({ content: [{ type: "text", text: JSON.stringify(data, null, pretty ? 2 : 0) }] });
const err = (error, extra = {}) => ({ content: [{ type: "text", text: JSON.stringify({ error, ...extra }) }], isError: true });

function cleanupSnapshots() {
  try {
    const files = fs.readdirSync(SNAPSHOTS_DIR)
      .map((name) => ({ name, mtime: fs.statSync(path.join(SNAPSHOTS_DIR, name)).mtimeMs }))
      .sort((a, b) => a.mtime - b.mtime);
    while (files.length > 100) fs.unlinkSync(path.join(SNAPSHOTS_DIR, files.shift().name));
  } catch (e) {
    console.error(`[server] Snapshot cleanup failed: ${e.message}`);
  }
}

function isNighttimeAt(tz) {
  if (!tz) return false;
  try {
    const h = parseInt(new Date().toLocaleString("en-US", { timeZone: tz, hour: "numeric", hour12: false }), 10);
    return h >= 20 || h < 6;
  } catch { return false; }
}

function filterCameras(list, { city, country, location, category, completeness }) {
  let out = list;
  if (city) out = out.filter((c) => (c.city || "").toLowerCase() === city.toLowerCase());
  if (country) { const nc = normalizeCountry(country); out = out.filter((c) => normalizeCountry(c.country) === nc); }
  if (location) out = out.filter((c) => (c.location || "").toLowerCase().includes(location.toLowerCase()));
  if (category) out = out.filter((c) => (c.category || "") === category);
  if (completeness) out = out.filter((c) => (c.completeness || assessCompleteness(c)).level === completeness);
  return out;
}

function mapMeta(c, logs) {
  const completeness = c.completeness || assessCompleteness(c);
  const prov = attachProvenance(c, DEFAULT_CATALOG);
  return {
    id: c.id, name: c.name, city: c.city || null, country: c.country || null,
    location: c.location || "Unknown", category: c.category || "other",
    timezone: c.timezone || null, coordinates: c.coordinates || null,
    status: logs?.[c.id]?.status || "active", source: c.source || "upstream",
    auth_required: !!c.auth?.key_required, completeness,
    source_id: prov.source_id, operator: prov.operator || null,
  };
}

export async function startServer(preloadedCameras = null) {
  fs.mkdirSync(SNAPSHOTS_DIR, { recursive: true });
  const server = new McpServer({ name: "openeagleeye", version: VERSION });

  const cameras = Array.isArray(preloadedCameras) ? preloadedCameras : readJson(CAMERAS_PATH, []);
  const localCameras = readJson(LOCAL_PATH, []);
  const allCameras = [...cameras, ...localCameras.map((c) => ({ ...c, source: "local" }))];
  let cameraIndexes = buildCameraIndexes(allCameras);
  console.error(`[server] Indexes built: withCoords=${cameraIndexes.withCoords.length} tokens=${cameraIndexes.byToken.size}`);

  const cityCounts = {}, countryCounts = {}, categoryCounts = {};
  for (const c of allCameras) {
    cityCounts[c.city || "Unknown"] = (cityCounts[c.city || "Unknown"] || 0) + 1;
    countryCounts[c.country || "unknown"] = (countryCounts[c.country || "unknown"] || 0) + 1;
    categoryCounts[c.category || "other"] = (categoryCounts[c.category || "other"] || 0) + 1;
  }

  const getUserConfig = () => readJson(CONFIG_PATH, {});
  const cfg = getUserConfig();
  const opsConfig = {
    allow_insecure_http: cfg.allow_insecure_http !== false,
    rate_per_sec: cfg.rate_limit?.per_host_rps ?? 2,
    rate_burst: cfg.rate_limit?.burst ?? 4,
  };
  const hostRateLimiter = createHostRateLimiter({ ratePerSec: opsConfig.rate_per_sec, burst: opsConfig.rate_burst });
  const findWebcam = (idOrUrl) => allCameras.find((c) => c.id === idOrUrl || c.url === idOrUrl);
  const saveLocal = () => { cameraIndexes = buildCameraIndexes(allCameras); fs.writeFileSync(LOCAL_PATH, JSON.stringify(localCameras, null, 2)); };

  function buildRequestConfig(cam) {
    const auth = cam.auth;
    if (!auth?.key_required) return { url: cam.url, headers: getHeadersForUrl(cam.url) };
    const apiKeys = getUserConfig().api_keys || {};
    const configKey = auth.config_key || auth.key_names?.[0];
    if (!configKey || !apiKeys[configKey]) {
      return {
        error: `This camera requires an API key from ${auth.provider}.\nSign up: ${auth.signup_url}\nThen add to ${CONFIG_PATH}:\n{\n  "api_keys": {\n    "${configKey}": "your-key-here"\n  }\n}`,
      };
    }
    const url = new URL(cam.url);
    const headers = getHeadersForUrl(cam.url);
    for (const keyName of auth.key_names || [configKey]) {
      if (auth.key_type === "header") headers[keyName] = apiKeys[configKey];
      else url.searchParams.set(keyName, apiKeys[configKey]);
    }
    return { url: url.toString(), headers };
  }

  async function downloadSnapshot(cam) {
    const reqCfg = buildRequestConfig(cam);
    if (reqCfg.error) return { error: "API key required", details: reqCfg.error };
    await hostRateLimiter.acquire(reqCfg.url);

    const fetched = await safeHttpGet(reqCfg.url, {
      headers: reqCfg.headers,
      timeout: 10000,
      maxContentLength: 5 * 1024 * 1024,
      maxRedirects: 1,
      allowInsecureHttp: opsConfig.allow_insecure_http,
      allowMjpeg: true,
    });
    if (!fetched.ok) {
      if (fetched.error.includes("plain HTTP disabled")) {
        return { error: "Blocked: plain HTTP disabled", details: `Set allow_insecure_http: true in ${CONFIG_PATH} to allow http:// cameras` };
      }
      return { error: fetched.error.startsWith("Blocked:") || fetched.error.startsWith("MJPEG") ? fetched.error : `Snapshot failed: ${fetched.error}` };
    }

    let ct = fetched.headers["content-type"] || "";
    const buf = fetched.data;
    if (!ALLOWED_TYPES.some((t) => ct.includes(t))) {
      const detected = detectImageType(buf);
      if (!detected) return { error: `Rejected content-type: ${ct}` };
      ct = detected;
    }
    if (buf.length < 500) return { error: `Response too small: ${buf.length} bytes (likely placeholder)` };

    const fullPath = path.join(SNAPSHOTS_DIR, `${crypto.randomBytes(8).toString("hex")}.jpg`);
    fs.writeFileSync(fullPath, buf);
    cleanupSnapshots();
    return {
      success: true,
      file_path: fullPath,
      size_bytes: buf.length,
      content_type: ct.includes("png") ? "image/png" : "image/jpeg",
      ...(fetched.mjpeg && { source: "mjpeg" }),
      camera: { id: cam.id, name: cam.name, city: cam.city || null, location: cam.location || null, category: cam.category || "other", coordinates: cam.coordinates || null },
    };
  }

  const tool = (name, description, shape, fn) =>
    server.registerTool(name, { description, ...(shape && Object.keys(shape).length ? { inputSchema: z.object(shape) } : {}) }, fn);

  tool("get_snapshot", "Fetch a live image from a camera. Downloads the image to disk and returns the file path. Works on both upstream registry cameras and locally-added cameras. Use list_cameras or search_cameras first to find IDs.", {
    cam_id: z.string().describe("Camera ID (from list_cameras/search_cameras), or a direct image URL"),
  }, async ({ cam_id }) => {
    const cam = findWebcam(cam_id);
    if (!cam) return err("Camera not found", { cam_id });
    const res = await downloadSnapshot(cam);
    return res.error ? err(res.error, { camera: cam.name, id: cam.id }) : ok(res);
  });

  tool("list_cameras", "Browse the camera registry. Returns cameras with id, name, city, country, location, category, coordinates, and source (upstream or local). Supports filtering by city, country, location, category, and completeness. Use limit/offset for pagination — the full registry is large. City/country aggregates are omitted by default (use cameras://stats or include_aggregates) to keep agent context small.", {
    city: z.string().optional().describe("Filter by city name (e.g. 'London', 'New York', 'Sydney')"),
    country: z.string().optional().describe("Filter by country code or name (e.g. 'US', 'UK', 'Australia', 'JP')"),
    location: z.string().optional().describe("Filter by location string (e.g. 'Manhattan', 'Borough')"),
    category: z.string().optional().describe(`Filter by category: ${VALID_CATEGORIES.join(", ")}`),
    completeness: z.enum(["full", "partial", "minimal"]).optional().describe("Filter by metadata completeness level"),
    limit: z.number().int().min(1).max(100).optional().describe("Max cameras to return (default 20, max 100)"),
    offset: z.number().int().min(0).optional().describe("Skip this many cameras (for pagination, default 0)"),
    include_aggregates: z.boolean().optional().describe("If true, include full city count map (large). Prefer cameras://stats for rollups. Default false."),
  }, async (params) => {
    if (!allCameras.length) return ok({ version: VERSION, total: 0, cameras: [], message: "Registry is empty." });
    const logs = readJson(LOG_PATH, {});
    const filtered = filterCameras(allCameras, params);
    const limit = Math.min(params.limit || 20, 100), offset = params.offset || 0;
    const payload = {
      version: VERSION, total: allCameras.length, filtered: filtered.length, offset, limit,
      cameras: filtered.slice(offset, offset + limit).map((c) => mapMeta(c, logs)),
      ...(params.include_aggregates && { cities: cityCounts, countries: countryCounts, categories: categoryCounts }),
    };
    return ok(payload, true);
  });

  tool("search_cameras", "Search cameras by text (inverted index). Matches against name, city, country, location, category, and id tokens. Use when looking for cameras in a specific place or of a specific type.", {
    query: z.string().describe("Search term — matches camera name, city, country, location, and category"),
    limit: z.number().int().min(1).max(100).optional().describe("Max results to return (default 20, max 100)"),
  }, async ({ query, limit }) => {
    const { total, hits } = querySearchDetailed(cameraIndexes, allCameras, query, Math.min(limit || 20, 100));
    if (!hits.length) return ok({ query, total: 0, cameras: [] });
    const logs = readJson(LOG_PATH, {});
    const mapped = hits.map((h) => ({ ...mapMeta(allCameras[h.index], logs), score: h.score }));
    return ok({ query, total, returned: mapped.length, cameras: mapped }, true);
  });

  tool("get_camera_info", "Look up camera metadata by ID. Returns full details for a single camera without fetching a snapshot. Use this to check if an ID is valid or to get current metadata for a known camera.", {
    cam_id: z.string().describe("Camera ID to look up"),
  }, async ({ cam_id }) => {
    const cam = findWebcam(cam_id);
    if (!cam) return err("Camera not found", { cam_id });
    return ok({ ...mapMeta(cam, readJson(LOG_PATH, {})), url: cam.url }, true);
  });

  tool("nearby_cameras", "Find cameras within a geographic radius. Returns cameras sorted by distance from the given point. Use for spatial queries like 'webcams near Times Square' or 'cameras within 10km of the Opera House'.", {
    lat: z.number().min(-90).max(90).describe("Latitude of the center point"),
    lng: z.number().min(-180).max(180).describe("Longitude of the center point"),
    radius_km: z.number().min(1).max(500).optional().describe("Search radius in kilometers (default 25, max 500)"),
    limit: z.number().int().min(1).max(50).optional().describe("Max results (default 10, max 50)"),
    category: z.string().optional().describe(`Filter by category: ${VALID_CATEGORIES.join(", ")}`),
  }, async ({ lat, lng, radius_km, limit, category }) => {
    const radius = Math.min(radius_km || 25, 500);
    const logs = readJson(LOG_PATH, {});
    const hits = queryNearby(cameraIndexes, allCameras, lat, lng, radius, Math.min(limit || 10, 50), category ? (c) => (c.category || "") === category : null);
    const results = hits.map((h) => ({ ...mapMeta(allCameras[h.index], logs), distance_km: Math.round(h.distance_km * 10) / 10 }));
    return ok({ query: { lat, lng, radius_km: radius }, total: results.length, index: "bbox-v1", cameras: results }, true);
  });

  tool("explore_cameras", "Get random cameras from the registry for discovery. Returns a surprise selection. Filter by city, country, or category to narrow the pool, or leave empty for a truly random pick.", {
    city: z.string().optional().describe("Filter pool to this city (e.g. 'Tokyo', 'Paris')"),
    country: z.string().optional().describe("Filter pool to this country (e.g. 'JP', 'France')"),
    category: z.string().optional().describe(`Filter by category: ${VALID_CATEGORIES.join(", ")}`),
    count: z.number().int().min(1).max(10).optional().describe("How many random cameras to return (default 3, max 10)"),
  }, async ({ city, country, category, count }) => {
    const num = Math.min(count || 3, 10);
    const pool = filterCameras(allCameras, { city, country, category });
    if (!pool.length) return err("No cameras match the filters", { filters: { city, country, category }, pool_size: 0 });
    const shuffled = [...pool];
    for (let i = shuffled.length - 1; i > 0 && i > shuffled.length - num - 1; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    const logs = readJson(LOG_PATH, {});
    return ok({ pool_size: pool.length, cameras: shuffled.slice(shuffled.length - num).map((c) => mapMeta(c, logs)) }, true);
  });

  tool("get_snapshots", "Fetch live images from multiple cameras in one call. Returns all snapshot file paths. Use to compare several cameras at once or to monitor a set of favorites. Max 5 cameras per call.", {
    cam_ids: z.array(z.string()).min(1).max(5).describe("Array of camera IDs (from list_cameras/search_cameras). Max 5."),
  }, async ({ cam_ids }) => {
    const results = [];
    for (const cam_id of cam_ids) {
      const cam = findWebcam(cam_id);
      results.push(cam ? { cam_id, ...(await downloadSnapshot(cam)) } : { cam_id, error: "Camera not found" });
    }
    const succeeded = results.filter((r) => r.success).length;
    return ok({ requested: cam_ids.length, succeeded, failed: cam_ids.length - succeeded, snapshots: results }, true);
  });

  tool("add_local_camera", "Add a camera to your local collection. Local cameras persist in ~/.openeagleeye/local-cameras.json and survive restarts and registry updates. They appear in list_cameras and search_cameras with source 'local'. Share upstream anytime with submit_local.", {
    name: z.string().describe("Human-readable camera name"),
    url: z.string().url().describe("Direct image URL — must return JPEG or PNG on HTTP GET"),
    city: z.string().describe("City name (e.g. 'London', 'New York', 'Sydney')"),
    location: z.string().describe("Location description (e.g. 'Manhattan, New York, USA')"),
    timezone: z.string().describe("IANA timezone (e.g. 'America/New_York', 'Europe/London')"),
    category: z.enum(CATEGORY_ENUM).optional().describe("Camera category"),
    lat: z.number().min(-90).max(90).optional().describe("Latitude of the camera"),
    lng: z.number().min(-180).max(180).optional().describe("Longitude of the camera"),
    auth_provider: z.string().optional().describe("Provider name if API key is needed (e.g. 'Transport for London')"),
    auth_signup_url: z.string().optional().describe("URL to register for API key"),
    auth_key_required: z.boolean().optional().describe("Whether the image URL requires an API key at fetch time"),
    auth_key_type: z.enum(["query_params", "header"]).optional().describe("How to inject the key"),
    auth_key_names: z.array(z.string()).optional().describe("Query param or header names for the key"),
    auth_config_key: z.string().optional().describe("Key name to use in ~/.openeagleeye/config.json"),
    auth_note: z.string().optional().describe("Notes about authentication"),
  }, async ({ auth_provider, auth_signup_url, auth_key_required, auth_key_type, auth_key_names, auth_config_key, auth_note, lat, lng, ...camFields }) => {
    const id = `local-${Date.now()}`;
    const entry = {
      ...camFields, id, verified: false, added_at: new Date().toISOString(),
      ...(lat !== undefined && lng !== undefined && { coordinates: { lat, lng } }),
      ...(auth_provider && {
        auth: {
          provider: auth_provider, signup_url: auth_signup_url || null, key_required: auth_key_required ?? true,
          ...(auth_key_type && { key_type: auth_key_type }), ...(auth_key_names && { key_names: auth_key_names }),
          ...(auth_config_key && { config_key: auth_config_key }), ...(auth_note && { note: auth_note }),
        },
      }),
    };
    localCameras.push(entry);
    allCameras.push({ ...entry, source: "local" });
    saveLocal();
    return ok({ success: true, id, name: camFields.name, url: camFields.url, source: "local", auth_required: !!entry.auth?.key_required, message: "Camera added locally. Test with get_snapshot, share upstream with submit_local." });
  });

  tool("list_local", "Show your locally-added cameras. These persist in ~/.openeagleeye/local-cameras.json and survive restarts and registry updates. They appear in list_cameras and search_cameras with source 'local'. Returns camera IDs, names, URLs, coordinates, and auth requirements.", {}, async () => {
    if (!localCameras.length) return ok({ total: 0, cameras: [], message: "No local cameras. Use add_local_camera to add cameras." });
    return ok({
      total: localCameras.length,
      cameras: localCameras.map((c) => ({
        id: c.id, name: c.name, url: c.url, city: c.city || null, location: c.location || "Unknown",
        category: c.category || "other", timezone: c.timezone || null, coordinates: c.coordinates || null,
        auth_required: !!c.auth?.key_required, added_at: c.added_at || null,
      })),
    }, true);
  });

  tool("remove_local", "Delete a locally-added camera by ID. Removes it from ~/.openeagleeye/local-cameras.json and the in-memory merged view. The camera is also auto-removed from the merged list. Use after sharing upstream via submit_local, or when a URL stops working.", {
    cam_id: z.string().describe("Local camera ID to remove (starts with 'local-')"),
  }, async ({ cam_id }) => {
    const idx = localCameras.findIndex((c) => c.id === cam_id);
    if (idx === -1) return err("Local camera not found", { cam_id });
    const [removed] = localCameras.splice(idx, 1);
    const mIdx = allCameras.findIndex((c) => c.id === cam_id);
    if (mIdx !== -1) allCameras.splice(mIdx, 1);
    saveLocal();
    return ok({ success: true, removed: { id: removed.id, name: removed.name } });
  });

  tool("submit_local", "Share your locally-added cameras with the upstream Open Eagle Eye registry by filing a GitHub issue. Validates each camera URL, checks for duplicates, and embeds a snapshot preview. Requires the 'gh' CLI installed and authenticated (gh auth login). Your local cameras are not removed — use remove_local after they are accepted.", {}, async () => {
    if (!localCameras.length) return err("No local cameras to submit. Use add_local_camera to add cameras first.");
    const authCheck = checkGhAuth();
    if (!authCheck.ok) return err(authCheck.message, { error_type: authCheck.type, fix: authCheck.fix, message: "Local cameras are saved. Fix gh CLI, then retry." });

    const validations = [];
    for (const cam of localCameras) {
      const snap = await downloadSnapshot(cam);
      if (!snap.error) try { fs.unlinkSync(snap.file_path); } catch {}
      validations.push({ cam, valid: !snap.error, reason: snap.error });
    }
    const validCams = validations.filter((v) => v.valid).map((v) => v.cam);
    const invalidCams = validations.filter((v) => !v.valid);
    if (!validCams.length) {
      return err("No valid cameras to submit — all URLs failed validation", {
        failed: invalidCams.map((v) => ({ name: v.cam.name, url: v.cam.url, reason: v.reason })),
        message: "Fix the broken URLs with remove_local + add_local_camera, then retry.",
      });
    }

    const duplicates = checkDuplicateUrls(validCams.map((c) => c.url));
    const dupUrls = new Set(duplicates.map((d) => d.url));
    const toSubmit = validCams.filter((c) => !dupUrls.has(c.url));
    if (!toSubmit.length) {
      return err("All cameras already have open submission issues", {
        duplicates: duplicates.map((d) => ({ url: d.url, issue: `#${d.issue_number}`, title: d.issue_title })),
      });
    }

    const warnings = [
      ...(invalidCams.length ? [`**${invalidCams.length} camera(s) skipped** (failed validation): ${invalidCams.map((v) => `${v.cam.name} — ${v.reason}`).join("; ")}`] : []),
      ...(duplicates.length ? [`**${duplicates.length} camera(s) skipped** (duplicate open issue): ${duplicates.map((d) => `[${d.url}](${d.url}) — see #${d.issue_number}`).join("; ")}`] : []),
    ];
    const previews = toSubmit.slice(0, 5);
    const body = [
      "## New Camera Submission", "", `${toSubmit.length} camera(s) submitted via Open Eagle Eye MCP server.`,
      ...(warnings.length ? ["", "> [!WARNING]", ...warnings.map((w) => `> ${w}`)] : []),
      "", "```json", JSON.stringify(toSubmit.map(({ added_at, ...clean }) => clean), null, 2), "```",
      "", "### Snapshot Previews",
      ...previews.flatMap((c) => ["", `**${c.name}** — ${c.location || c.city || "Unknown"}`, `![${c.name}](${c.url})`]),
      "", "---", `*Submitted automatically from openeagleeye v${VERSION}*`,
    ].join("\n");

    try {
      const issue_url = ghIssueCreate(`New camera submission: ${toSubmit.length} camera(s) from ${toSubmit[0]?.city || "unknown"}`, body, "webcam-submission");
      return ok({
        success: true, submitted: toSubmit.length, skipped_invalid: invalidCams.length, skipped_duplicates: duplicates.length,
        snapshots_embedded: previews.length, issue_url,
        message: `Submitted ${toSubmit.length} camera(s) with ${previews.length} snapshot preview(s). Your local cameras are unchanged — use remove_local after they are accepted upstream.`,
      });
    } catch (e) {
      const info = classifyGhError(e);
      return err("Failed to create GitHub issue", { error_type: info.type, details: info.message, fix: info.fix });
    }
  });

  tool("report_camera", "Report a broken or low-quality camera. Files a GitHub issue with a snapshot showing the current state, and saves the report locally. If the camera is local with a broken link, it is automatically removed. Requires 'gh' CLI for GitHub issue creation.", {
    cam_id: z.string().describe("Camera ID to report"),
    status: z.enum(["offline", "broken_link", "low_quality"]).describe("Type of issue"),
    notes: z.string().optional().describe("Additional details about the issue"),
  }, async ({ cam_id, status, notes }) => {
    const cam = findWebcam(cam_id);
    if (!cam) return err("Camera not found", { cam_id });
    if (cam.source === "local" && isNighttimeAt(cam.timezone)) return err("Report blocked: nighttime at camera location", { camera: cam.name, timezone: cam.timezone });

    const logs = readJson(LOG_PATH, {});
    logs[cam_id] = { status, notes, timestamp: new Date().toISOString() };
    fs.writeFileSync(LOG_PATH, JSON.stringify(logs, null, 2));

    if (cam.source === "local" && status === "broken_link") {
      const idx = localCameras.findIndex((c) => c.id === cam_id);
      if (idx !== -1) {
        localCameras.splice(idx, 1);
        const mIdx = allCameras.findIndex((c) => c.id === cam_id);
        if (mIdx !== -1) allCameras.splice(mIdx, 1);
        saveLocal();
      }
    }

    const authCheck = checkGhAuth();
    if (!authCheck.ok) {
      return ok({ success: true, saved_locally: true, github_error: authCheck.message, error_type: authCheck.type, fix: authCheck.fix, message: "Report saved locally. Fix gh CLI to also file a GitHub issue." });
    }

    const snap = await downloadSnapshot(cam);
    if (snap.success) try { fs.unlinkSync(snap.file_path); } catch {}
    const snapSection = snap.success
      ? `\n### Current Snapshot\n\n![${cam.name}](${cam.url})\n\n*Image fetched at report time: ${new Date().toISOString()} (${snap.size_bytes} bytes, ${snap.content_type})*`
      : `\n### Snapshot Attempt\n\n*Failed to fetch snapshot: ${snap.error} — this confirms the reported issue.*`;
    const body = [
      "## Webcam Issue Report", "", `**Camera:** ${cam.name} (\`${cam.id}\`)`, `**Status:** ${status}`,
      `**Location:** ${cam.location || "Unknown"}`, `**URL:** ${cam.url}`, ...(notes ? [`**Notes:** ${notes}`] : []),
      snapSection, "", "---", `*Reported via openeagleeye v${VERSION}*`,
    ].join("\n");

    try {
      const issue_url = ghIssueCreate(`Camera issue [${status}]: ${cam.name}`, body, "webcam-report");
      return ok({ success: true, saved_locally: true, issue_url, camera: { id: cam.id, name: cam.name }, status, snapshot_embedded: !!snap.success, message: "Report saved locally and filed as a GitHub issue with snapshot." });
    } catch (e) {
      const info = classifyGhError(e);
      return err("Failed to create GitHub issue", { error_type: info.type, details: info.message, fix: info.fix });
    }
  });

  tool("check_config", "Show API key configuration status. Lists all cameras in the registry that require authentication, the provider name, whether a key is configured in ~/.openeagleeye/config.json, and the signup URL for each. Use when a snapshot fails with an API key error to see which keys are missing.", {}, async () => {
    const apiKeys = getUserConfig().api_keys || {};
    const status = cameras.filter((c) => c.auth?.key_required).map((c) => {
      const configKey = c.auth.config_key || c.auth.key_names?.[0];
      return { camera: c.name, id: c.id, provider: c.auth.provider, config_key: configKey, key_set: !!(configKey && apiKeys[configKey]), signup_url: c.auth.signup_url };
    });
    return ok({ config_path: CONFIG_PATH, api_keys_configured: Object.keys(apiKeys).length, auth_required_cameras: status.length, cameras: status }, true);
  });

  server.registerResource("registry-stats", "cameras://stats", { mimeType: "application/json" }, async () => {
    const logs = readJson(LOG_PATH, {});
    const health = { active: 0, suspect: 0, offline: 0 };
    for (const c of allCameras) {
      const s = logs[c.id]?.status || "active";
      health[s === "active" ? "active" : s === "suspect" ? "suspect" : "offline"]++;
    }
    const stats = {
      version: VERSION, total: allCameras.length, upstream: cameras.length, local: localCameras.length,
      health, countries: countryCounts, categories: categoryCounts,
      top_cities: Object.entries(cityCounts).sort((a, b) => b[1] - a[1]).slice(0, 20),
      indexes: { type: "bbox-v1+inverted-text", text_tokens: cameraIndexes.byToken.size, with_coordinates: cameraIndexes.withCoords.length },
      rate_limit: hostRateLimiter.snapshot(), allow_insecure_http: opsConfig.allow_insecure_http,
    };
    return { contents: [{ uri: "cameras://stats", mimeType: "application/json", text: JSON.stringify(stats, null, 2) }] };
  });

  const promptMsg = (text) => ({ messages: [{ role: "user", content: { type: "text", text } }] });
  server.registerPrompt("discover-cameras", { description: "Guide for finding and adding new public webcam sources to Open Eagle Eye" }, async () =>
    promptMsg(`Find publicly accessible webcam sources and add them to Open Eagle Eye.\n\nA valid webcam URL must return a JPEG or PNG image on a plain HTTP GET — no JavaScript rendering, no authentication, no streams.\n\n**Good sources to check:** City/state DOT traffic camera APIs, weather station webcams, ski resorts, national parks, port authorities, airport perimeters, university campuses.\n\n**To verify a URL:**\n1. \`curl -I -s URL | grep content-type\` — must return \`image/\`\n2. Fetch twice, 5 seconds apart — file size should change for live cameras\n3. Must be accessible without cookies, sessions, or CAPTCHAs\n\n**To add cameras:** \`add_local_camera\` -> test with \`get_snapshot\` -> share upstream with \`submit_local\`.\n\n**Invalid sources:** YouTube/RTSP/HLS/DASH streams, JS-rendered pages, Cloudflare/cookie-walled URLs.`)
  );
  server.registerPrompt("traffic-check", {
    description: "Check live traffic conditions near a place using public cameras",
    argsSchema: z.object({ place: z.string().describe("City, neighborhood, or landmark (e.g. 'Times Square', 'Sydney Harbour')") }),
  }, async ({ place }) =>
    promptMsg(`Check live traffic / road conditions near: ${place}\n\n1. Use search_cameras or nearby_cameras (if you have lat/lng) to find highway/city cameras.\n2. Pick 1–3 cameras with good names for the area.\n3. get_snapshot (or get_snapshots) and inspect the images.\n4. Summarize congestion, weather on road, incidents, or that the feed is dark/night.\nPrefer completeness: full cameras when available.`)
  );
  server.registerPrompt("weather-check", {
    description: "Check outdoor conditions via public weather/nature cameras",
    argsSchema: z.object({ place: z.string().describe("Place name (e.g. 'Vail', 'Reykjavik', 'Queenstown')") }),
  }, async ({ place }) =>
    promptMsg(`Check outdoor weather / visibility near: ${place}\n\n1. search_cameras for the place; prefer category weather, nature, ski_resort, beach, aurora when relevant.\n2. get_snapshot on 1–2 cameras.\n3. Describe sky, precipitation, snow cover, fog, daylight — and uncertainty if night/dark.`)
  );

  await server.connect(new StdioServerTransport());
  console.error(`Open Eagle Eye v${VERSION}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer().catch(console.error);
}
