#!/usr/bin/env node
/**
 * sync-providers.mjs — Sync official provider camera feeds (ibi511 + moved providers ny, es, nc).
 * Usage: node scripts/sync-providers.mjs [--providers fl511,ny,es,nc] [--dry-run]
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { assessCompleteness } from "../src/provenance.js";
import { addToGraveyard, emptyGraveyard } from "../src/registry-maintenance.js";
import { haversineKm } from "../src/geo-index.js";
import { hostOf } from "../src/rate-limit.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const UA = "OpenEagleEye-sync (+https://github.com/stuchapin909/Open-Eagle-Eye)";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const distM = (a, b) => (a?.lat != null && b?.lat != null ? haversineKm(a.lat, a.lng, b.lat, b.lng) * 1000 : Infinity);
const titleCase = (s) => String(s || "").toLowerCase().replace(/(^|[\s/-])(\p{L})/gu, (_, a, b) => a + b.toUpperCase());
const slug = (s, max = 50) =>
  String(s || "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max);

export function parseWktPoint(wkt) {
  const m = /POINT\s*\(\s*(-?[\d.]+)\s+(-?[\d.]+)\s*\)/i.exec(wkt || "");
  if (!m) return null;
  const lng = +m[1], lat = +m[2];
  return Number.isFinite(lat) && Number.isFinite(lng) && !(lat === 0 && lng === 0)
    ? { lat: +lat.toFixed(6), lng: +lng.toFixed(6) } : null;
}

async function get(url, as = "json") {
  const r = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`${url} → HTTP ${r.status}`);
  return as === "json" ? r.json() : r.text();
}

async function fetchIbi511(domain) {
  const fetchPage = async (start, length) => {
    const r = await fetch(`https://${domain}/List/GetData/Cameras`, {
      method: "POST",
      headers: { "User-Agent": UA, "Content-Type": "application/json" },
      body: JSON.stringify({ draw: 1, start, length, columns: [{ data: "sortOrder", name: "sortOrder" }] }),
      signal: AbortSignal.timeout(30000),
    });
    if (!r.ok) throw new Error(`${domain}: HTTP ${r.status} at offset ${start}`);
    const d = await r.json();
    return { data: Array.isArray(d.data) ? d.data : [], total: d.recordsTotal || 0 };
  };
  const retry = async (fn, tries = 3) => {
    for (let i = 1; ; i++) {
      try { return await fn(); } catch (e) { if (i >= tries) throw e; await sleep(5000 * i); }
    }
  };
  const first = await retry(() => fetchPage(0, 100));
  const rows = [...first.data], total = first.total;
  let skipped = 0;
  for (let start = 100; start < total; start += 100) {
    await sleep(400);
    try { rows.push(...(await retry(() => fetchPage(start, 100), 2)).data); }
    catch {
      for (let s = start; s < Math.min(start + 100, total); s += 10) {
        try { rows.push(...(await fetchPage(s, 10)).data); }
        catch {
          for (let one = s; one < Math.min(s + 10, total); one++) {
            try { rows.push(...(await fetchPage(one, 1)).data); } catch { skipped++; }
          }
        }
      }
    }
  }
  if (skipped > total * 0.05) throw new Error(`${domain}: ${skipped} of ${total} records unreadable`);
  return rows;
}

export function ibi511Candidates(provider, rows) {
  const countryLabel = provider.country === "US" ? "USA" : provider.country === "CA" ? "Canada" : provider.country;
  const out = [];
  for (const site of rows) {
    const coordinates = parseWktPoint(site.latLng?.geography?.wellKnownText);
    for (const img of site.images || []) {
      if (!img || img.disabled || img.blocked || !img.imageUrl) continue;
      const name = img.description || site.location || [site.roadway, site.direction].filter(Boolean).join(" ") || `Camera ${img.id}`;
      out.push({
        id: `${provider.id_prefix}-${img.id}-${slug(name)}`.replace(/-+$/, ""),
        name, url: new URL(img.imageUrl, `https://${provider.domain}`).href, category: "highway",
        location: [site.roadway, site.county, provider.region, countryLabel].filter(Boolean).join(", "),
        timezone: "", country: provider.country, city: site.city || "", coordinates,
        source_id: provider.source_id, verified: true, auth: false,
      });
    }
  }
  return out;
}

export function pairCandidates(cands, known, maxM = 50) {
  const byUrl = new Map(known.map((k) => [k.url, k]));
  const claimed = new Set(), matchedByUrl = new Map(), matchedByPlace = new Map(), rest = [], fresh = [];
  for (const c of cands) {
    const k = byUrl.get(c.url);
    if (k) { matchedByUrl.set(c.url, k); claimed.add(k); } else rest.push(c);
  }
  const cell = (p) => `${Math.round(p.lat * 200)},${Math.round(p.lng * 200)}`;
  const grid = new Map();
  for (const k of known) {
    if (claimed.has(k) || k.coordinates?.lat == null) continue;
    const key = cell(k.coordinates);
    (grid.get(key) || grid.set(key, []).get(key)).push(k);
  }
  for (const c of rest) {
    let best = null, bestD = maxM;
    if (c.coordinates) {
      const [y, x] = cell(c.coordinates).split(",").map(Number);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        for (const k of grid.get(`${y + dy},${x + dx}`) || []) {
          if (claimed.has(k)) continue;
          const d = distM(c.coordinates, k.coordinates);
          if (d <= bestD) { best = k; bestD = d; }
        }
      }
    }
    if (best) { claimed.add(best); matchedByPlace.set(c.url, best); } else fresh.push(c);
  }
  return { matchedByUrl, matchedByPlace, fresh };
}

// Non-ibi511 custom feed importers (ny, es, nc) — reuse old id/metadata via pairCandidates.
const CUSTOM_IMPORTERS = {
  async ny(prevAll) {
    const fc = await get("https://api-511x-nysdot.carsprogram.org/cameras/map-features");
    const cands = [];
    for (const f of fc.features || []) {
      const p = f.properties || {};
      if (!p.public) continue;
      const view = (p.views || []).find((v) => v.type === "STILL_IMAGE" && v.url) || (p.views || []).find((v) => v.videoPreviewUrl);
      if (!view) continue;
      const [lng, lat] = f.geometry?.coordinates || [];
      cands.push({
        url: view.type === "STILL_IMAGE" ? view.url : view.videoPreviewUrl,
        coordinates: lat != null ? { lat: +lat.toFixed(6), lng: +lng.toFixed(6) } : null,
        isNYC: p.cameraOwner === "NYC DOT", name: p.name, pid: p.id, route: p.route || p.location?.routeId,
      });
    }
    const build = (list, prefix, isNYC) => {
      const { matchedByUrl, matchedByPlace } = pairCandidates(list, prevAll.filter((k) => k.id.startsWith(prefix)), 75);
      return list.map((c) => {
        const prev = matchedByUrl.get(c.url) || matchedByPlace.get(c.url);
        return isNYC
          ? { id: prev?.id || `nyc-${slug(c.name, 60)}`, name: prev?.name || c.name, url: c.url, category: prev?.category || "city", location: prev?.location || "New York City, New York, USA", timezone: "America/New_York", country: "US", city: prev?.city || "New York", coordinates: c.coordinates, source_id: "us-nyc-dot", verified: true, auth: false }
          : { id: prev?.id || `ny-511-${c.pid}`, name: c.name || prev?.name, url: c.url, category: prev?.category || "highway", location: prev?.location || `${c.route || "Highway"}, New York, USA`, timezone: "America/New_York", country: "US", city: prev?.city || "Unknown", coordinates: c.coordinates, source_id: "us-ny-511", verified: true, auth: false };
      });
    };
    return [...build(cands.filter((c) => c.isNYC), "nyc-", true), ...build(cands.filter((c) => !c.isNYC), "ny-", false)];
  },
  async es(prevAll) {
    const xml = await get("https://nap.dgt.es/datex2/v3/dgt/DevicePublication/camaras_datex2_v36.xml", "text");
    const prevById = new Map(prevAll.filter((k) => k.id.startsWith("es-dgt-")).map((k) => [k.id, k]));
    const pick = (s, tag) => (s.match(new RegExp(`<${tag}>([^<]*)</${tag}>`)) || [])[1];
    const out = [];
    for (const [, devId, body] of xml.matchAll(/<ns2:device\b[^>]*\bid="(\d+)"[^>]*>([\s\S]*?)<\/ns2:device>/g)) {
      if (pick(body, "ns2:typeOfDevice") !== "camera") continue;
      const url = pick(body, "fse:deviceUrl");
      if (!url) continue;
      const lat = parseFloat(pick(body, "loc:latitude")), lng = parseFloat(pick(body, "loc:longitude"));
      const road = pick(body, "loc:roadName") || "", km = pick(body, "lse:kilometerPoint"), prov = titleCase(pick(body, "lse:province") || "");
      const id = `es-dgt-${devId}`, prev = prevById.get(id);
      const coordinates = Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : prev?.coordinates || null;
      out.push({
        id, name: prev?.name || [road, km ? `km ${km}` : null].filter(Boolean).join(" ") || `DGT camera ${devId}`,
        url, city: prev?.city || prov || "Unknown", country: "ES", location: prev?.location || [road, prov, "Spain"].filter(Boolean).join(", "),
        category: prev?.category || "highway", timezone: coordinates?.lat < 30 ? "Atlantic/Canary" : "Europe/Madrid",
        coordinates, source_id: "es-dgt", verified: true, auth: false,
      });
    }
    return out;
  },
  async nc(prevAll) {
    const icons = await get("https://www.drivenc.gov/map/mapIcons/Cameras");
    const items = (icons.item2 || []).map((it) => ({
      itemId: it.itemId, title: it.title || "", url: `https://www.drivenc.gov/map/Cctv/${it.itemId}`,
      coordinates: it.location?.[0] != null ? { lat: +(+it.location[0]).toFixed(6), lng: +(+it.location[1]).toFixed(6) } : null,
    }));
    const { matchedByUrl, matchedByPlace } = pairCandidates(items, prevAll.filter((k) => k.id.startsWith("nc-") || k.id.startsWith("ncdot-")), 75);
    const out = [];
    for (const it of items) {
      const prev = matchedByUrl.get(it.url) || matchedByPlace.get(it.url);
      let name = prev?.name || it.title;
      if (!name) {
        try { name = ((await get(`https://www.drivenc.gov/tooltip/Cameras/${it.itemId}?lang=en`, "text")).match(/data-fs-title="([^"]+)"/) || [])[1]; } catch {}
        name ||= `NCDOT camera ${it.itemId}`;
      }
      out.push({
        id: prev?.id || `nc-drivenc-${it.itemId}`, name, url: it.url, category: prev?.category || "highway",
        location: prev?.location || "North Carolina, USA", timezone: "America/New_York", country: "US",
        city: prev?.city || "Unknown", coordinates: it.coordinates, source_id: "us-north-carolina", verified: true, auth: false,
      });
    }
    return out;
  },
};

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const only = args.includes("--providers") ? new Set(args[args.indexOf("--providers") + 1].split(",")) : null;
  const config = JSON.parse(fs.readFileSync(path.join(root, "sources", "connectors.json"), "utf8"));
  const cameras = JSON.parse(fs.readFileSync(path.join(root, "cameras.json"), "utf8"));
  const graveyardPath = path.join(root, "removed-cameras.json");
  let graveyard = fs.existsSync(graveyardPath) ? JSON.parse(fs.readFileSync(graveyardPath, "utf8")) : emptyGraveyard();

  const byUrl = new Map(cameras.map((c) => [c.url, c]));
  const knownUrls = new Set([...byUrl.keys(), ...graveyard.entries.map((e) => e.camera.url)]);
  const knownIds = new Set([...cameras.map((c) => c.id), ...graveyard.entries.map((e) => e.id)]);
  const prevAll = [...graveyard.entries.map((e) => e.camera), ...cameras];
  const summary = { providers: {}, queued: 0, coordinatesFilled: 0, errors: [] };
  const queue = [];

  const enqueue = (list, reason) => {
    let n = 0;
    for (const c of list) {
      if (knownUrls.has(c.url)) continue;
      let id = c.id;
      for (let k = 2; knownIds.has(id); k++) id = `${c.id}-${k}`;
      c.id = id; c.completeness = assessCompleteness(c);
      knownIds.add(id); knownUrls.add(c.url);
      queue.push({ camera: c, reason });
      n++;
    }
    return n;
  };

  for (const p of config.providers) {
    if ((only && !only.has(p.key)) || p.platform !== "ibi511") continue;
    try {
      const rows = await fetchIbi511(p.domain);
      const cands = ibi511Candidates(p, rows);
      const knownForHost = prevAll.filter((c) => hostOf(c.url, "") === p.domain);
      const { matchedByUrl, matchedByPlace, fresh } = pairCandidates(cands, knownForHost);
      let coords = 0;
      for (const c of cands) {
        const live = matchedByUrl.get(c.url);
        if (live && live.coordinates?.lat == null && c.coordinates && byUrl.get(live.url) === live) {
          live.coordinates = c.coordinates; live.completeness = assessCompleteness(live); coords++;
        }
      }
      const queued = enqueue(fresh, "connector: new camera in provider feed");
      const inFeedAndLive = [...matchedByUrl.values(), ...matchedByPlace.values()].filter((k) => byUrl.get(k.url) === k).length;
      const liveForHost = cameras.filter((c) => hostOf(c.url, "") === p.domain).length;
      summary.providers[p.key] = {
        sites: rows.length, images: cands.length, matched_by_url: matchedByUrl.size, matched_by_location: matchedByPlace.size,
        already_live: inFeedAndLive, queued_new: queued, coordinates_filled: coords, live_not_in_feed: liveForHost - inFeedAndLive,
      };
      summary.queued += queued; summary.coordinatesFilled += coords;
      console.log(`${p.key}: ${rows.length} sites, ${cands.length} images, ${queued} new queued, ${coords} coordinates filled`);
    } catch (e) {
      summary.errors.push(`${p.key}: ${e.message}`);
      console.log(`${p.key}: FAILED — ${e.message}`);
    }
  }

  for (const [key, fn] of Object.entries(CUSTOM_IMPORTERS)) {
    if (!only?.has(key)) continue;
    try {
      const list = await fn(prevAll);
      const queued = enqueue(list, "re-import: provider moved its camera feed");
      summary.providers[key] = { in_feed: list.length, already_live: list.length - queued, queued_new: queued };
      summary.queued += queued;
      console.log(`${key}: ${list.length} in feed, ${queued} queued`);
    } catch (e) {
      summary.errors.push(`${key}: ${e.message}`);
      console.log(`${key}: FAILED — ${e.message}`);
    }
  }

  if (!dryRun) {
    graveyard = addToGraveyard(graveyard, queue, new Date());
    fs.writeFileSync(graveyardPath, JSON.stringify(graveyard, null, 2));
    fs.writeFileSync(path.join(root, "cameras.json"), JSON.stringify(cameras, null, 2));
  }
  fs.writeFileSync(path.join(root, ".sync-summary.json"), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify({ dryRun, ...summary }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error("Fatal:", e); process.exit(1); });
}
