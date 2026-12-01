#!/usr/bin/env node
/**
 * fill-location-metadata.mjs — Fill blank city / country / timezone fields offline
 * from GeoNames (https://www.geonames.org, CC BY 4.0). No web reverse-geocoding.
 *
 * Only fields that are empty or "Unknown" are filled; existing values are never changed.
 *   - Cameras with coordinates: the nearest GeoNames town (population >= 1,000) within
 *     MAX_KM supplies the city, plus country and timezone when those are blank.
 *   - Cameras without coordinates: only when a part of the camera name is a country
 *     name ("La Rochelle - France") is the country filled, plus the timezone when every
 *     GeoNames town in that country shares one. Place-name lookups were tried and
 *     rejected: islands and regions ("Tenerife", "Crete") match same-named towns abroad.
 *
 * Usage:
 *   1. Download https://download.geonames.org/export/dump/cities1000.zip (unzip it) and
 *      https://download.geonames.org/export/dump/countryInfo.txt into the same folder
 *   2. node scripts/fill-location-metadata.mjs --geonames path/to/cities1000.txt [--write]
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { assessCompleteness } from "../src/provenance.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const CAMERAS_PATH = path.join(root, "cameras.json");
const MAX_KM = 25;

const args = process.argv.slice(2);
const write = args.includes("--write");
const gIdx = args.indexOf("--geonames");
if (gIdx < 0 || !args[gIdx + 1]) {
  console.error("Usage: node scripts/fill-location-metadata.mjs --geonames path/to/cities1000.txt [--write]");
  process.exit(2);
}
const citiesFile = args[gIdx + 1];
const countryInfoFile = path.join(path.dirname(citiesFile), "countryInfo.txt");

// --- GeoNames towns (tab-separated; https://download.geonames.org/export/dump/readme.txt)
const places = [];
for (const line of fs.readFileSync(citiesFile, "utf8").split(/\r?\n/)) {
  const f = line.split("\t");
  if (f.length < 18) continue;
  places.push({ name: f[1], lat: +f[4], lng: +f[5], cc: f[8], tz: f[17] });
}
const grid = new Map();
for (const p of places) {
  const k = `${Math.floor(p.lat)},${Math.floor(p.lng)}`;
  if (!grid.has(k)) grid.set(k, []);
  grid.get(k).push(p);
}

// --- Country names → ISO code, and countries whose towns all share one timezone
const countryByName = new Map();
for (const line of fs.readFileSync(countryInfoFile, "utf8").split(/\r?\n/)) {
  if (line.startsWith("#")) continue;
  const f = line.split("\t");
  if (f.length > 4 && f[0] && f[4]) countryByName.set(f[4].toLowerCase(), f[0]);
}
const tzByCountry = new Map();
for (const p of places) {
  if (!tzByCountry.has(p.cc)) tzByCountry.set(p.cc, new Set());
  tzByCountry.get(p.cc).add(p.tz);
}
const singleTz = (cc) => (tzByCountry.get(cc)?.size === 1 ? [...tzByCountry.get(cc)][0] : null);

function km(a, b) {
  const R = 6371;
  const r = (d) => (d * Math.PI) / 180;
  const h = Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function nearest(lat, lng) {
  let best = null;
  let bestD = MAX_KM;
  const la = Math.floor(lat);
  const lo = Math.floor(lng);
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      for (const p of grid.get(`${la + dy},${lo + dx}`) || []) {
        const d = km({ lat, lng }, p);
        if (d < bestD) {
          best = p;
          bestD = d;
        }
      }
    }
  }
  return best;
}

const blank = (v) => v == null || v === "" || v === "Unknown";
const cameras = JSON.parse(fs.readFileSync(CAMERAS_PATH, "utf8"));
const stats = { city: 0, country: 0, timezone: 0, countryFromName: 0, leftBlankNoCoords: 0, noTownWithin25km: 0 };

for (const c of cameras) {
  if (!blank(c.city) && !blank(c.country) && !blank(c.timezone)) continue;
  const hasCoords =
    typeof c.coordinates?.lat === "number" &&
    typeof c.coordinates?.lng === "number" &&
    !(c.coordinates.lat === 0 && c.coordinates.lng === 0);

  if (hasCoords) {
    const p = nearest(c.coordinates.lat, c.coordinates.lng);
    if (!p) {
      stats.noTownWithin25km++;
      continue;
    }
    if (blank(c.city)) {
      c.city = p.name;
      stats.city++;
    }
    if (blank(c.country)) {
      c.country = p.cc;
      stats.country++;
    }
    if (blank(c.timezone)) {
      c.timezone = p.tz;
      stats.timezone++;
    }
  } else {
    const parts = String(c.name || "")
      .split(/\s+[-–—]\s+/)
      .map((x) => x.trim().toLowerCase());
    const cc = blank(c.country) ? parts.map((x) => countryByName.get(x)).find(Boolean) : c.country;
    if (!cc) {
      stats.leftBlankNoCoords++;
      continue;
    }
    if (blank(c.country)) {
      c.country = cc;
      stats.country++;
      stats.countryFromName++;
    }
    const tz = singleTz(cc);
    if (blank(c.timezone) && tz) {
      c.timezone = tz;
      stats.timezone++;
    }
  }
  c.completeness = assessCompleteness(c);
}

if (write) fs.writeFileSync(CAMERAS_PATH, JSON.stringify(cameras, null, 2));
console.log(JSON.stringify({ write, towns: places.length, filled: stats }, null, 2));
