#!/usr/bin/env node
// Draws docs/coverage-map.svg (shown in the README) from cameras.json.
// Usage: npm run coverage-map
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(root, "docs", "coverage-map.svg");

// Country outlines (public GeoJSON)
const url = "https://raw.githubusercontent.com/johan/world.geo.json/master/countries.geo.json";
const geoResp = await fetch(url, { signal: AbortSignal.timeout(15000) });
if (!geoResp.ok) throw new Error(`world GeoJSON: HTTP ${geoResp.status}`);
const geo = await geoResp.json();

const cameras = JSON.parse(fs.readFileSync(path.join(root, "cameras.json"), "utf8"));

const WIDTH = 1000;
const HEIGHT = 500;
const PADDING = 40;

function project(lat, lng) {
  const x = ((lng + 180) / 360) * (WIDTH - 2 * PADDING) + PADDING;
  const y = ((90 - lat) / 180) * (HEIGHT - 2 * PADDING) + PADDING;
  return [x, y];
}

// Build land mass paths with aggressive simplification
function processRing(ring) {
  const simplified = [ring[0]];
  for (let i = 1; i < ring.length - 1; i++) {
    const prev = simplified[simplified.length - 1];
    const dx = Math.abs(ring[i][0] - prev[0]);
    const dy = Math.abs(ring[i][1] - prev[1]);
    // 1.5 degree minimum distance = ~150km, good for background map
    if (dx > 1.5 || dy > 1.5) {
      simplified.push(ring[i]);
    }
  }
  simplified.push(ring[ring.length - 1]);
  
  let d = "";
  for (let i = 0; i < simplified.length; i++) {
    const [lng, lat] = simplified[i];
    const [x, y] = project(lat, lng);
    d += (i === 0 ? "M" : "L") + `${x.toFixed(1)},${y.toFixed(1)}`;
  }
  return d + "Z";
}

const landPaths = [];
for (const feature of geo.features) {
  if (feature.geometry.type === "Polygon") {
    landPaths.push(processRing(feature.geometry.coordinates[0]));
  } else if (feature.geometry.type === "MultiPolygon") {
    for (const polygon of feature.geometry.coordinates) {
      landPaths.push(processRing(polygon[0]));
    }
  }
}

const landPathStr = landPaths.join(" ");
console.log("Land paths:", landPaths.length, "combined:", landPathStr.length, "chars");

// Per-country totals (labels) and 1°×1° cells (dots) from real camera coordinates
const counts = {};
const cells = new Map();
const byCountry = {};
for (const c of cameras) {
  if (c.country) counts[c.country] = (counts[c.country] || 0) + 1;
  const lat = c.coordinates?.lat;
  const lng = c.coordinates?.lng;
  if (typeof lat !== "number" || typeof lng !== "number" || (lat === 0 && lng === 0)) continue;
  const key = `${Math.floor(lat)},${Math.floor(lng)}`;
  cells.set(key, (cells.get(key) || 0) + 1);
  if (c.country) (byCountry[c.country] ??= []).push([lat, lng]);
}
const median = (xs) => xs.slice().sort((p, q) => p - q)[Math.floor(xs.length / 2)];

// Build SVG
let svg = '';
svg += `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDTH} ${HEIGHT}" width="${WIDTH}" height="${HEIGHT}">\n`;
svg += `  <rect width="${WIDTH}" height="${HEIGHT}" fill="#0F172A" rx="12"/>\n`;

// Land masses
svg += `  <path d="${landPathStr}" fill="#1E293B" stroke="none"/>\n`;

// Defs for glow
svg += `  <defs>\n`;
svg += `    <filter id="glow" x="-50%" y="-50%" width="200%" height="200%">\n`;
svg += `      <feGaussianBlur stdDeviation="4" result="blur"/>\n`;
svg += `      <feMerge><feMergeNode in="blur"/><feMergeNode in="SourceGraphic"/></feMerge>\n`;
svg += `    </filter>\n`;
svg += `  </defs>\n`;

// Camera dots: one per 1°×1° cell, size and brightness by camera count
for (const [key, n] of cells) {
  const [lat, lng] = key.split(",").map(Number);
  const [x, y] = project(lat + 0.5, lng + 0.5);
  const r = Math.min(6, 1.2 + Math.log10(n + 1) * 1.8);
  const op = Math.min(0.95, 0.35 + Math.log10(n + 1) * 0.25);
  svg += `  <circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${r.toFixed(1)}" fill="#38BDF8" opacity="${op.toFixed(2)}"/>
`;
}

// Labels for the ten largest countries, at the median camera location
const top = Object.entries(counts).sort((p, q) => q[1] - p[1]).slice(0, 10);
for (const [country, count] of top) {
  const pts = byCountry[country];
  if (!pts || !pts.length) continue;
  const [x, y] = project(median(pts.map((p) => p[0])), median(pts.map((p) => p[1])));
  svg += `  <text x="${x.toFixed(1)}" y="${(y - 10).toFixed(1)}" text-anchor="middle" fill="#F1F5F9" stroke="#0F172A" stroke-width="3" paint-order="stroke" font-family="system-ui, -apple-system, sans-serif" font-size="10" font-weight="600">${country} ${count.toLocaleString()}</text>
`;
}

// Title
svg += `  <text x="${WIDTH / 2}" y="24" text-anchor="middle" fill="#F1F5F9" font-family="system-ui, -apple-system, sans-serif" font-size="14" font-weight="700" letter-spacing="0.5">Open Eagle Eye -- Global Camera Coverage</text>\n`;

// Subtitle
const total = cameras.length;
const numCountries = Object.keys(counts).length;
svg += `  <text x="${WIDTH / 2}" y="${HEIGHT - 10}" text-anchor="middle" fill="#64748B" font-family="system-ui, -apple-system, sans-serif" font-size="11">${total.toLocaleString()} cameras across ${numCountries} countries</text>\n`;

svg += `</svg>`;

fs.writeFileSync(OUT, svg);
const size = fs.statSync(OUT).size;
console.log("Wrote coverage-map.svg:", size, "bytes");
