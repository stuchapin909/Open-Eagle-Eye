#!/usr/bin/env node
/**
 * fill-location-metadata.mjs — Fill missing source_id/country/timezone/city from catalog + optional GeoNames.
 * Usage: node scripts/fill-location-metadata.mjs [--geonames path/to/cities1000.txt] [--report] [--write]
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { inferSourceId, assessCompleteness, DEFAULT_CATALOG } from "../src/provenance.js";
import { haversineKm } from "../src/geo-index.js";
import { hostOf } from "../src/rate-limit.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const CAMERAS_PATH = path.join(root, "cameras.json");
const args = process.argv.slice(2);
const write = args.includes("--write");
const writeReport = args.includes("--report");
const gIdx = args.indexOf("--geonames");
const citiesFile = gIdx >= 0 ? args[gIdx + 1] : null;
const blank = (v) => v == null || v === "" || v === "Unknown";
const cameras = JSON.parse(fs.readFileSync(CAMERAS_PATH, "utf8"));

// Step 1: source-derived catalog backfill (always runs offline, no external files needed).
const backfill = { total: cameras.length, source_id_attached: 0, country_filled: 0, timezone_filled: 0, zero_coords_cleared: 0 };
for (const c of cameras) {
  if (!c.source_id) {
    const sid = inferSourceId(c.id);
    if (sid) { c.source_id = sid; backfill.source_id_attached++; }
  }
  const cat = c.source_id ? DEFAULT_CATALOG[c.source_id] : null;
  if (blank(c.country) && cat?.country) { c.country = cat.country; backfill.country_filled++; }
  if (blank(c.timezone) && cat?.timezone) { c.timezone = cat.timezone; backfill.timezone_filled++; }
  if (c.coordinates?.lat === 0 && c.coordinates?.lng === 0) { delete c.coordinates; backfill.zero_coords_cleared++; }
  c.completeness = assessCompleteness(c);
}

// Step 2: optional offline GeoNames + same-provider neighbor fallback.
let geoStats = null;
if (citiesFile) {
  const MAX_KM = 25, TZ_MAX_KM = 150;
  const places = [], grid = new Map(), tzByCountry = new Map(), countryByName = new Map();
  for (const line of fs.readFileSync(citiesFile, "utf8").split(/\r?\n/)) {
    const f = line.split("\t");
    if (f.length < 18) continue;
    const p = { name: f[1], lat: +f[4], lng: +f[5], cc: f[8], tz: f[17] };
    places.push(p);
    const k = `${Math.floor(p.lat)},${Math.floor(p.lng)}`;
    (grid.get(k) || grid.set(k, []).get(k)).push(p);
    (tzByCountry.get(p.cc) || tzByCountry.set(p.cc, new Set()).get(p.cc)).add(p.tz);
  }
  const countryInfo = path.join(path.dirname(citiesFile), "countryInfo.txt");
  if (fs.existsSync(countryInfo)) {
    for (const line of fs.readFileSync(countryInfo, "utf8").split(/\r?\n/)) {
      if (line.startsWith("#")) continue;
      const f = line.split("\t");
      if (f.length > 4 && f[0] && f[4]) countryByName.set(f[4].toLowerCase(), f[0]);
    }
  }
  const nearestTown = (lat, lng, maxKm, cc = null) => {
    let best = null, bestD = maxKm;
    const la = Math.floor(lat), lo = Math.floor(lng);
    const rLat = Math.ceil(maxKm / 111);
    const rLng = Math.min(60, Math.ceil(maxKm / (111 * Math.max(0.1, Math.cos((lat * Math.PI) / 180)))));
    for (let dy = -rLat; dy <= rLat; dy++) for (let dx = -rLng; dx <= rLng; dx++) {
      for (const p of grid.get(`${la + dy},${lo + dx}`) || []) {
        if (cc && p.cc !== cc) continue;
        const d = haversineKm(lat, lng, p.lat, p.lng);
        if (d < bestD) { best = p; bestD = d; }
      }
    }
    return best;
  };
  const tzNeighbors = new Map();
  for (const c of cameras) {
    if (blank(c.timezone) || typeof c.coordinates?.lat !== "number") continue;
    const h = hostOf(c.url, "");
    (tzNeighbors.get(h) || tzNeighbors.set(h, []).get(h)).push(c);
  }
  const nearestProviderTz = (c, maxKm) => {
    let best = null, bestD = maxKm;
    for (const n of tzNeighbors.get(hostOf(c.url, "")) || []) {
      if (n === c) continue;
      const d = haversineKm(c.coordinates.lat, c.coordinates.lng, n.coordinates.lat, n.coordinates.lng);
      if (d < bestD) { best = n; bestD = d; }
    }
    return best;
  };

  geoStats = { towns: places.length, city: 0, country: 0, timezone: 0, timezoneFromSameProvider: 0, timezoneFromWiderSearch: 0, countryFromName: 0 };
  for (const c of cameras) {
    if (!blank(c.city) && !blank(c.country) && !blank(c.timezone)) continue;
    const hasCoords = typeof c.coordinates?.lat === "number" && typeof c.coordinates?.lng === "number" && !(c.coordinates.lat === 0 && c.coordinates.lng === 0);
    if (hasCoords) {
      const cc = blank(c.country) ? null : c.country;
      const p = nearestTown(c.coordinates.lat, c.coordinates.lng, MAX_KM, cc);
      if (p) {
        if (blank(c.city)) { c.city = p.name; geoStats.city++; }
        if (blank(c.country)) { c.country = p.cc; geoStats.country++; }
        if (blank(c.timezone)) { c.timezone = p.tz; geoStats.timezone++; }
      } else if (blank(c.timezone)) {
        const n = nearestProviderTz(c, TZ_MAX_KM);
        const far = n ? null : nearestTown(c.coordinates.lat, c.coordinates.lng, TZ_MAX_KM, cc);
        if (n) { c.timezone = n.timezone; geoStats.timezone++; geoStats.timezoneFromSameProvider++; }
        else if (far) {
          c.timezone = far.tz; geoStats.timezone++; geoStats.timezoneFromWiderSearch++;
          if (blank(c.country)) { c.country = far.cc; geoStats.country++; }
        }
      }
    } else {
      const parts = String(c.name || "").split(/\s+[-–—]\s+/).map((x) => x.trim().toLowerCase());
      const cc = blank(c.country) ? parts.map((x) => countryByName.get(x)).find(Boolean) : c.country;
      if (cc) {
        if (blank(c.country)) { c.country = cc; geoStats.country++; geoStats.countryFromName++; }
        const tzs = tzByCountry.get(cc);
        if (blank(c.timezone) && tzs?.size === 1) { c.timezone = [...tzs][0]; geoStats.timezone++; }
      }
    }
    c.completeness = assessCompleteness(c);
  }
}

const remaining = {
  city: cameras.filter((c) => blank(c.city)).length,
  country: cameras.filter((c) => blank(c.country)).length,
  timezone: cameras.filter((c) => blank(c.timezone)).length,
  coordinates: cameras.filter((c) => !c.coordinates?.lat && !c.coordinates?.lng).length,
};
if (writeReport) {
  const rp = path.join(root, "docs", "backfill-report.json");
  fs.mkdirSync(path.dirname(rp), { recursive: true });
  fs.writeFileSync(rp, JSON.stringify({ ...backfill, remaining }, null, 2) + "\n");
}
if (write) fs.writeFileSync(CAMERAS_PATH, JSON.stringify(cameras, null, 2));
console.log(JSON.stringify({ write, backfill, geonames: geoStats, remaining }, null, 2));
