#!/usr/bin/env node
/**
 * sync-providers.mjs — Weekly sync of provider camera lists (sources/connectors.json).
 *
 * For each provider it reads the official camera list and:
 *   - treats a feed camera as already known when its image URL is in the registry or the
 *     removed-camera list, or (for providers that renumber cameras) when an unmatched
 *     camera from the same provider sits within 50 m;
 *   - queues the remaining cameras
 *     into removed-cameras.json, so recheck-removed.js applies the normal liveness
 *     rules before anything is published;
 *   - fills coordinates on existing cameras that have none, when the feed has them.
 * It never deletes or renames cameras: cameras that vanish from a feed are left to the
 * nightly validator (which removes them only when their image actually stops working).
 *
 * Usage: node scripts/sync-providers.mjs [--providers fl511,511ga] [--dry-run]
 * Writes .sync-summary.json.
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { assessCompleteness } from "../src/provenance.js";
import { addToGraveyard, emptyGraveyard } from "../src/registry-maintenance.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const CAMERAS_PATH = path.join(root, "cameras.json");
const GRAVEYARD_PATH = path.join(root, "removed-cameras.json");
const CONFIG_PATH = path.join(root, "sources", "connectors.json");
const SUMMARY_PATH = path.join(root, ".sync-summary.json");
const UA = "OpenEagleEye-sync (+https://github.com/stuchapin909/Open-Eagle-Eye)";
const PAGE = 100;
const PAUSE_MS = 400;

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const only = args.includes("--providers") ? new Set(args[args.indexOf("--providers") + 1].split(",")) : null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function slug(s) {
  return String(s || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50);
}

/** "POINT (-80.89 26.17)" → {lat, lng} */
export function parseWktPoint(wkt) {
  const m = /POINT\s*\(\s*(-?[\d.]+)\s+(-?[\d.]+)\s*\)/i.exec(wkt || "");
  if (!m) return null;
  const lng = +m[1];
  const lat = +m[2];
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) return null;
  return { lat: +lat.toFixed(6), lng: +lng.toFixed(6) };
}

async function withRetry(fn, tries = 3) {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= tries) throw e;
      await sleep(5000 * i);
    }
  }
}

async function fetchPage(domain, start, length) {
  const r = await fetch(`https://${domain}/List/GetData/Cameras`, {
    method: "POST",
    headers: { "User-Agent": UA, "Content-Type": "application/json" },
    body: JSON.stringify({ draw: 1, start, length, columns: [{ data: "sortOrder", name: "sortOrder" }] }),
    signal: AbortSignal.timeout(30000),
  });
  if (!r.ok) throw new Error(`${domain}: HTTP ${r.status} at offset ${start}`);
  const d = await r.json();
  return { data: Array.isArray(d.data) ? d.data : [], total: d.recordsTotal || 0 };
}

/**
 * Read every camera site from a 511-platform list endpoint (paginated, polite).
 * Some sites fail a whole page because of one bad record; such a page is re-read in
 * pages of 10, then one by one, so only the bad record(s) are skipped.
 */
async function fetchIbi511(domain) {
  const rows = [];
  let skipped = 0;
  const first = await withRetry(() => fetchPage(domain, 0, PAGE));
  rows.push(...first.data);
  const total = first.total;
  for (let start = PAGE; start < total; start += PAGE) {
    await sleep(PAUSE_MS);
    try {
      rows.push(...(await withRetry(() => fetchPage(domain, start, PAGE), 2)).data);
    } catch {
      for (let s = start; s < Math.min(start + PAGE, total); s += 10) {
        try {
          rows.push(...(await fetchPage(domain, s, 10)).data);
        } catch {
          for (let one = s; one < Math.min(s + 10, total); one++) {
            try {
              rows.push(...(await fetchPage(domain, one, 1)).data);
            } catch {
              skipped++;
            }
          }
        }
      }
    }
  }
  if (skipped > total * 0.05) throw new Error(`${domain}: ${skipped} of ${total} records unreadable`);
  if (skipped) console.log(`${domain}: skipped ${skipped} unreadable record(s)`);
  return rows;
}

/** Turn 511-platform sites into one candidate camera per enabled still image. */
export function ibi511Candidates(provider, rows) {
  const out = [];
  for (const site of rows) {
    const coordinates = parseWktPoint(site.latLng?.geography?.wellKnownText);
    for (const img of site.images || []) {
      if (!img || img.disabled || img.blocked || !img.imageUrl) continue;
      const url = new URL(img.imageUrl, `https://${provider.domain}`).href;
      const name = img.description || site.location || [site.roadway, site.direction].filter(Boolean).join(" ") || `Camera ${img.id}`;
      out.push({
        id: `${provider.id_prefix}-${img.id}-${slug(name)}`.replace(/-+$/, ""),
        name,
        url,
        category: "highway",
        location: [site.roadway, site.county, provider.region, provider.country === "US" ? "USA" : provider.country === "CA" ? "Canada" : provider.country]
          .filter(Boolean)
          .join(", "),
        timezone: "",
        country: provider.country,
        city: site.city || "",
        coordinates,
        source_id: provider.source_id,
        verified: true,
        auth: false,
      });
    }
  }
  return out;
}

function metres(a, b) {
  const R = 6371000;
  const r = (d) => (d * Math.PI) / 180;
  const h = Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/**
 * Pair feed candidates with known cameras of the same provider: first by exact URL, then
 * (for cameras a provider renumbered) by the nearest still-unpaired known camera within maxM.
 * Returns { matchedByUrl: Map(candUrl → known), matchedByPlace: Map(candUrl → known), fresh: cand[] }.
 */
export function pairCandidates(cands, known, maxM = 50) {
  const byUrl = new Map(known.map((k) => [k.url, k]));
  const claimed = new Set();
  const matchedByUrl = new Map();
  const rest = [];
  for (const c of cands) {
    const k = byUrl.get(c.url);
    if (k) {
      matchedByUrl.set(c.url, k);
      claimed.add(k);
    } else rest.push(c);
  }
  const cell = (p) => `${Math.round(p.lat * 200)},${Math.round(p.lng * 200)}`; // ~500 m cells
  const grid = new Map();
  for (const k of known) {
    if (claimed.has(k) || !k.coordinates || k.coordinates.lat == null) continue;
    const key = cell(k.coordinates);
    if (!grid.has(key)) grid.set(key, []);
    grid.get(key).push(k);
  }
  const matchedByPlace = new Map();
  const fresh = [];
  for (const c of rest) {
    let best = null;
    let bestD = maxM;
    if (c.coordinates) {
      const [y, x] = cell(c.coordinates).split(",").map(Number);
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++)
          for (const k of grid.get(`${y + dy},${x + dx}`) || []) {
            if (claimed.has(k)) continue;
            const d = metres(c.coordinates, k.coordinates);
            if (d <= bestD) {
              best = k;
              bestD = d;
            }
          }
    }
    if (best) {
      claimed.add(best);
      matchedByPlace.set(c.url, best);
    } else fresh.push(c);
  }
  return { matchedByUrl, matchedByPlace, fresh };
}

async function main() {
  const config = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  const cameras = JSON.parse(fs.readFileSync(CAMERAS_PATH, "utf8"));
  let graveyard = fs.existsSync(GRAVEYARD_PATH) ? JSON.parse(fs.readFileSync(GRAVEYARD_PATH, "utf8")) : emptyGraveyard();

  const byUrl = new Map(cameras.map((c) => [c.url, c]));
  const knownUrls = new Set([...byUrl.keys(), ...graveyard.entries.map((e) => e.camera.url)]);
  const knownIds = new Set([...cameras.map((c) => c.id), ...graveyard.entries.map((e) => e.id)]);
  const summary = { providers: {}, queued: 0, coordinatesFilled: 0, errors: [] };
  const queue = [];

  for (const p of config.providers) {
    if (only && !only.has(p.key)) continue;
    if (p.platform !== "ibi511") continue;
    try {
      const rows = await fetchIbi511(p.domain);
      const cands = ibi511Candidates(p, rows);
      const sameHost = (url) => {
        try {
          return new URL(url).host === p.domain;
        } catch {
          return false;
        }
      };
      const knownForHost = [
        ...cameras.filter((c) => sameHost(c.url)),
        ...graveyard.entries.map((e) => e.camera).filter((c) => sameHost(c.url)),
      ];
      const { matchedByUrl, matchedByPlace, fresh } = pairCandidates(cands, knownForHost);
      let queued = 0;
      let coords = 0;
      for (const c of cands) {
        const live = matchedByUrl.get(c.url);
        if (live && (!live.coordinates || live.coordinates.lat == null) && c.coordinates && byUrl.get(live.url) === live) {
          live.coordinates = c.coordinates;
          live.completeness = assessCompleteness(live);
          coords++;
        }
      }
      for (const c of fresh) {
        if (knownUrls.has(c.url)) continue;
        let id = c.id;
        for (let n = 2; knownIds.has(id); n++) id = `${c.id}-${n}`;
        c.id = id;
        c.completeness = assessCompleteness(c);
        knownIds.add(id);
        knownUrls.add(c.url);
        queue.push(c);
        queued++;
      }
      const inFeedAndLive = [...matchedByUrl.values(), ...matchedByPlace.values()].filter((k) => byUrl.get(k.url) === k).length;
      const liveForHost = cameras.filter((c) => {
        try {
          return new URL(c.url).host === p.domain;
        } catch {
          return false;
        }
      }).length;
      summary.providers[p.key] = {
        sites: rows.length,
        images: cands.length,
        matched_by_url: matchedByUrl.size,
        matched_by_location: matchedByPlace.size,
        already_live: inFeedAndLive,
        queued_new: queued,
        coordinates_filled: coords,
        live_not_in_feed: liveForHost - inFeedAndLive,
      };
      summary.queued += queued;
      summary.coordinatesFilled += coords;
      console.log(`${p.key}: ${rows.length} sites, ${cands.length} images, ${queued} new queued, ${coords} coordinates filled`);
    } catch (e) {
      summary.errors.push(`${p.key}: ${e.message}`);
      console.log(`${p.key}: FAILED — ${e.message}`);
    }
  }

  if (!dryRun) {
    graveyard = addToGraveyard(
      graveyard,
      queue.map((camera) => ({ camera, reason: "connector: new camera in provider feed" })),
      new Date()
    );
    fs.writeFileSync(GRAVEYARD_PATH, JSON.stringify(graveyard, null, 2));
    fs.writeFileSync(CAMERAS_PATH, JSON.stringify(cameras, null, 2));
  }
  fs.writeFileSync(SUMMARY_PATH, JSON.stringify(summary, null, 2));
  console.log(JSON.stringify({ dryRun, ...summary }, null, 2));
}

if (process.argv[1] && process.argv[1].endsWith("sync-providers.mjs")) {
  main().catch((e) => {
    console.error("Fatal:", e);
    process.exit(1);
  });
}
