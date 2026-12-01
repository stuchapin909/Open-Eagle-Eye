#!/usr/bin/env node
/**
 * import-moved-providers.mjs — Re-import providers whose camera URLs moved.
 *
 * Reads each provider's current public feed, builds registry entries, and reuses
 * the old camera id + metadata when a feed camera matches a previous entry (same
 * provider id, same image URL, or within 75 m of the old coordinates).
 *
 * The candidates are written into removed-cameras.json (the graveyard) rather
 * than straight into cameras.json, so recheck-removed.js applies the normal
 * liveness rules before anything is published.
 *
 * Providers:
 *   ny  — 511NY (NYSDOT + NYC DOT)   https://api-511x-nysdot.carsprogram.org/cameras/map-features
 *   es  — Spain DGT (DATEX II)       https://nap.dgt.es/datex2/v3/dgt/DevicePublication/camaras_datex2_v36.xml
 *   nc  — DriveNC (NCDOT)            https://www.drivenc.gov/map/mapIcons/Cameras
 *
 * Usage: node scripts/import-moved-providers.mjs [--providers ny,es,nc] [--dry-run]
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { assessCompleteness } from "../src/provenance.js";
import { addToGraveyard, emptyGraveyard } from "../src/registry-maintenance.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, "..");
const CAMERAS_PATH = path.join(root, "cameras.json");
const GRAVEYARD_PATH = path.join(root, "removed-cameras.json");
const UA = "OpenEagleEye-importer (+https://github.com/stuchapin909/Open-Eagle-Eye)";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const providers = (args[args.indexOf("--providers") + 1] && args.includes("--providers")
  ? args[args.indexOf("--providers") + 1]
  : "ny,es,nc"
).split(",");

async function get(url, as = "json") {
  const r = await fetch(url, { headers: { "User-Agent": UA } });
  if (!r.ok) throw new Error(`${url} → HTTP ${r.status}`);
  return as === "json" ? r.json() : r.text();
}

function slug(s) {
  return String(s)
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}
const titleCase = (s) => String(s || "").toLowerCase().replace(/(^|[\s/-])(\p{L})/gu, (m, a, b) => a + b.toUpperCase());

function distM(a, b) {
  if (!a || !b || a.lat == null || b.lat == null) return Infinity;
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Nearest previous entry (by prefix) within maxM metres, each previous entry used once. */
function makeMatcher(previous) {
  const used = new Set();
  const byUrl = new Map(previous.map((p) => [p.url, p]));
  return function match(candidate, { maxM = 75 } = {}) {
    const exact = byUrl.get(candidate.url);
    if (exact && !used.has(exact.id)) {
      used.add(exact.id);
      return exact;
    }
    let best = null;
    let bestD = maxM;
    for (const p of previous) {
      if (used.has(p.id)) continue;
      const d = distM(p.coordinates, candidate.coordinates);
      if (d <= bestD) {
        best = p;
        bestD = d;
      }
    }
    if (best) used.add(best.id);
    return best;
  };
}

function finalize(entry) {
  const e = { ...entry, verified: true, auth: false };
  e.completeness = assessCompleteness(e);
  return e;
}

// ---------------------------------------------------------------- New York (511NY)
async function importNY(previousAll) {
  const fc = await get("https://api-511x-nysdot.carsprogram.org/cameras/map-features");
  const prevNY = previousAll.filter((p) => p.id.startsWith("ny-"));
  const prevNYC = previousAll.filter((p) => p.id.startsWith("nyc-"));
  const matchNY = makeMatcher(prevNY);
  const matchNYC = makeMatcher(prevNYC);
  const out = [];
  for (const f of fc.features || []) {
    const p = f.properties || {};
    if (!p.public) continue;
    const view = (p.views || []).find((v) => v.type === "STILL_IMAGE" && v.url) || (p.views || []).find((v) => v.videoPreviewUrl);
    if (!view) continue;
    const url = view.type === "STILL_IMAGE" ? view.url : view.videoPreviewUrl;
    const [lng, lat] = f.geometry?.coordinates || [];
    const coordinates = lat != null ? { lat: +lat.toFixed(6), lng: +lng.toFixed(6) } : null;
    const isNYC = p.cameraOwner === "NYC DOT";
    const base = { url, coordinates };
    const prev = isNYC ? matchNYC(base) : matchNY(base);
    if (isNYC) {
      out.push(
        finalize({
          id: prev?.id || `nyc-${slug(p.name)}`,
          name: prev?.name || p.name,
          url,
          category: prev?.category || "city",
          location: prev?.location || "New York City, New York, USA",
          timezone: "America/New_York",
          country: "US",
          city: prev?.city || "New York",
          coordinates,
          source_id: "us-nyc-dot",
        })
      );
    } else {
      out.push(
        finalize({
          id: prev?.id || `ny-511-${p.id}`,
          name: p.name || prev?.name,
          url,
          category: prev?.category || "highway",
          location: prev?.location || `${p.route || p.location?.routeId || "Highway"}, New York, USA`,
          timezone: "America/New_York",
          country: "US",
          city: prev?.city || "Unknown",
          coordinates,
          source_id: "us-ny-511",
        })
      );
    }
  }
  return out;
}

// ---------------------------------------------------------------- Spain (DGT DATEX II)
async function importES(previousAll) {
  const xml = await get("https://nap.dgt.es/datex2/v3/dgt/DevicePublication/camaras_datex2_v36.xml", "text");
  const prevById = new Map(previousAll.filter((p) => p.id.startsWith("es-dgt-")).map((p) => [p.id, p]));
  const out = [];
  const devRe = /<ns2:device\b[^>]*\bid="(\d+)"[^>]*>([\s\S]*?)<\/ns2:device>/g;
  const pick = (s, tag) => (s.match(new RegExp(`<${tag}>([^<]*)</${tag}>`)) || [])[1];
  let m;
  while ((m = devRe.exec(xml))) {
    const [, devId, body] = m;
    if (pick(body, "ns2:typeOfDevice") !== "camera") continue;
    const url = pick(body, "fse:deviceUrl");
    if (!url) continue;
    const lat = parseFloat(pick(body, "loc:latitude"));
    const lng = parseFloat(pick(body, "loc:longitude"));
    const road = pick(body, "loc:roadName") || "";
    const km = pick(body, "lse:kilometerPoint");
    const province = titleCase(pick(body, "lse:province") || "");
    const id = `es-dgt-${devId}`;
    const prev = prevById.get(id);
    const coordinates = Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : prev?.coordinates || null;
    out.push(
      finalize({
        id,
        name: prev?.name || [road, km ? `km ${km}` : null].filter(Boolean).join(" ") || `DGT camera ${devId}`,
        url,
        city: prev?.city || province || "Unknown",
        country: "ES",
        location: prev?.location || [road, province, "Spain"].filter(Boolean).join(", "),
        category: prev?.category || "highway",
        timezone: coordinates && coordinates.lat < 30 ? "Atlantic/Canary" : "Europe/Madrid",
        coordinates,
        source_id: "es-dgt",
      })
    );
  }
  return out;
}

// ---------------------------------------------------------------- North Carolina (DriveNC)
async function importNC(previousAll) {
  const icons = await get("https://www.drivenc.gov/map/mapIcons/Cameras");
  const matchNC = makeMatcher(previousAll.filter((p) => p.id.startsWith("nc-") || p.id.startsWith("ncdot-")));
  const out = [];
  const needTitle = [];
  for (const it of icons.item2 || []) {
    const [lat, lng] = it.location || [];
    const coordinates = lat != null ? { lat: +(+lat).toFixed(6), lng: +(+lng).toFixed(6) } : null;
    const url = `https://www.drivenc.gov/map/Cctv/${it.itemId}`;
    const prev = matchNC({ url, coordinates });
    const entry = {
      id: prev?.id || `nc-drivenc-${it.itemId}`,
      name: prev?.name || it.title || "",
      url,
      category: prev?.category || "highway",
      location: prev?.location || "North Carolina, USA",
      timezone: "America/New_York",
      country: "US",
      city: prev?.city || "Unknown",
      coordinates,
      source_id: "us-north-carolina",
    };
    if (!entry.name) needTitle.push({ entry, itemId: it.itemId });
    out.push(entry);
  }
  // Names for cameras with no previous entry: the public tooltip carries the camera title.
  for (const { entry, itemId } of needTitle) {
    try {
      const html = await get(`https://www.drivenc.gov/tooltip/Cameras/${itemId}?lang=en`, "text");
      entry.name = (html.match(/data-fs-title="([^"]+)"/) || [])[1] || `NCDOT camera ${itemId}`;
    } catch {
      entry.name = `NCDOT camera ${itemId}`;
    }
  }
  return out.map(finalize);
}

// ---------------------------------------------------------------- main
async function main() {
  const cameras = JSON.parse(fs.readFileSync(CAMERAS_PATH, "utf8"));
  let graveyard = fs.existsSync(GRAVEYARD_PATH) ? JSON.parse(fs.readFileSync(GRAVEYARD_PATH, "utf8")) : emptyGraveyard();
  const previousAll = [...graveyard.entries.map((e) => e.camera), ...cameras];
  const liveIds = new Set(cameras.map((c) => c.id));
  const liveUrls = new Set(cameras.map((c) => c.url));

  const importers = { ny: importNY, es: importES, nc: importNC };
  const report = {};
  const toQueue = [];
  for (const p of providers) {
    if (!importers[p]) throw new Error(`Unknown provider ${p}`);
    const list = await importers[p](previousAll);
    // Unique ids within the batch
    const seen = new Map();
    for (const e of list) {
      const n = (seen.get(e.id) || 0) + 1;
      seen.set(e.id, n);
      if (n > 1) e.id = `${e.id}-${n}`;
    }
    const fresh = list.filter((e) => !liveIds.has(e.id) && !liveUrls.has(e.url));
    report[p] = { in_feed: list.length, already_live: list.length - fresh.length, queued: fresh.length };
    toQueue.push(...fresh);
  }

  if (!dryRun) {
    graveyard = addToGraveyard(
      graveyard,
      toQueue.map((camera) => ({ camera, reason: "re-import: provider moved its camera feed" })),
      new Date()
    );
    // Queued entries have never been re-checked, so the next re-check tests them first.
    fs.writeFileSync(GRAVEYARD_PATH, JSON.stringify(graveyard, null, 2));
  }
  console.log(JSON.stringify({ dryRun, report, graveyard: graveyard.entries.length }, null, 2));
}

main().catch((e) => {
  console.error("Fatal:", e);
  process.exit(1);
});
