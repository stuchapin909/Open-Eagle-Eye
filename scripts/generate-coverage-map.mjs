#!/usr/bin/env node
// Draws docs/coverage-map.svg from cameras.json. Usage: npm run coverage-map
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const outPath = path.join(root, "docs", "coverage-map.svg");
const W = 1000, H = 500, PAD = 40;
const project = (lat, lng) => [((lng + 180) / 360) * (W - 2 * PAD) + PAD, ((90 - lat) / 180) * (H - 2 * PAD) + PAD];

const geoResp = await fetch("https://raw.githubusercontent.com/johan/world.geo.json/master/countries.geo.json", { signal: AbortSignal.timeout(15000) });
if (!geoResp.ok) throw new Error(`world GeoJSON: HTTP ${geoResp.status}`);
const geo = await geoResp.json();
const cameras = JSON.parse(fs.readFileSync(path.join(root, "cameras.json"), "utf8"));

const ringPath = (ring) => {
  const pts = [ring[0]];
  for (let i = 1; i < ring.length - 1; i++) {
    const p = pts[pts.length - 1];
    if (Math.abs(ring[i][0] - p[0]) > 1.5 || Math.abs(ring[i][1] - p[1]) > 1.5) pts.push(ring[i]);
  }
  pts.push(ring[ring.length - 1]);
  return pts.map(([lng, lat], i) => {
    const [x, y] = project(lat, lng);
    return `${i ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`;
  }).join("") + "Z";
};

const land = geo.features.flatMap((f) =>
  f.geometry.type === "Polygon" ? [ringPath(f.geometry.coordinates[0])] :
  f.geometry.type === "MultiPolygon" ? f.geometry.coordinates.map((p) => ringPath(p[0])) : []
).join(" ");

const counts = {}, cells = new Map(), byCountry = {};
for (const c of cameras) {
  if (c.country) counts[c.country] = (counts[c.country] || 0) + 1;
  const lat = c.coordinates?.lat, lng = c.coordinates?.lng;
  if (typeof lat !== "number" || typeof lng !== "number" || (lat === 0 && lng === 0)) continue;
  const k = `${Math.floor(lat)},${Math.floor(lng)}`;
  cells.set(k, (cells.get(k) || 0) + 1);
  if (c.country) (byCountry[c.country] ??= []).push([lat, lng]);
}
const median = (xs) => xs.slice().sort((a, b) => a - b)[Math.floor(xs.length / 2)];

const dots = [...cells].map(([k, n]) => {
  const [lat, lng] = k.split(",").map(Number);
  const [x, y] = project(lat + 0.5, lng + 0.5);
  return `  <circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${Math.min(6, 1.2 + Math.log10(n + 1) * 1.8).toFixed(1)}" fill="#38BDF8" opacity="${Math.min(0.95, 0.35 + Math.log10(n + 1) * 0.25).toFixed(2)}"/>`;
}).join("\n");

const labels = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 10)
  .filter(([cc]) => byCountry[cc]?.length)
  .map(([cc, n]) => {
    const [x, y] = project(median(byCountry[cc].map((p) => p[0])), median(byCountry[cc].map((p) => p[1])));
    return `  <text x="${x.toFixed(1)}" y="${(y - 10).toFixed(1)}" text-anchor="middle" fill="#F1F5F9" stroke="#0F172A" stroke-width="3" paint-order="stroke" font-family="system-ui, -apple-system, sans-serif" font-size="10" font-weight="600">${cc} ${n.toLocaleString()}</text>`;
  }).join("\n");

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">
  <rect width="${W}" height="${H}" fill="#0F172A" rx="12"/>
  <path d="${land}" fill="#1E293B" stroke="none"/>
${dots}
${labels}
  <text x="${W / 2}" y="24" text-anchor="middle" fill="#F1F5F9" font-family="system-ui, -apple-system, sans-serif" font-size="14" font-weight="700" letter-spacing="0.5">Open Eagle Eye -- Global Camera Coverage</text>
  <text x="${W / 2}" y="${H - 10}" text-anchor="middle" fill="#64748B" font-family="system-ui, -apple-system, sans-serif" font-size="11">${cameras.length.toLocaleString()} cameras across ${Object.keys(counts).length} countries</text>
</svg>`;

fs.writeFileSync(outPath, svg);
console.log("Wrote coverage-map.svg:", fs.statSync(outPath).size, "bytes");
