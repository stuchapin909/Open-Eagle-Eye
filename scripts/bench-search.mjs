#!/usr/bin/env node
import fs from "fs";
import { buildCameraIndexes, queryNearby, querySearch, haversineKm } from "../src/geo-index.js";

const cameras = JSON.parse(fs.readFileSync(new URL("../cameras.json", import.meta.url)));
const t0 = performance.now();
const idx = buildCameraIndexes(cameras);
const buildMs = performance.now() - t0;

function pct(arr, p) {
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
}

const nearbyTimes = [];
const searchTimes = [];
for (let i = 0; i < 100; i++) {
  const c = cameras[Math.floor(Math.random() * cameras.length)];
  const lat = c.coordinates?.lat ?? 40.7;
  const lng = c.coordinates?.lng ?? -74.0;
  const a = performance.now();
  queryNearby(idx, cameras, lat, lng, 25, 10);
  nearbyTimes.push(performance.now() - a);
  const b = performance.now();
  querySearch(idx, cameras, c.city || c.name?.split(" ")[0] || "london", 20);
  searchTimes.push(performance.now() - b);
}

// Correctness check: 20 distinct cameras across registry x 4 radii, exact top-N match (precision + recall)
const withCoords = cameras.filter(
  (c) => typeof c.coordinates?.lat === "number" && typeof c.coordinates?.lng === "number" && !(c.coordinates.lat === 0 && c.coordinates.lng === 0)
);
const step = Math.max(1, Math.floor(withCoords.length / 20));
const sample = [];
for (let i = 0; i < withCoords.length && sample.length < 20; i += step) {
  sample.push(withCoords[i]);
}

let ok = 0, fail = 0;
for (const c of sample) {
  const lat = c.coordinates.lat, lng = c.coordinates.lng;
  for (const r of [5, 25, 100, 300]) {
    const hits = queryNearby(idx, cameras, lat, lng, r, 50);
    const brute = [];
    for (let j = 0; j < cameras.length; j++) {
      const cam = cameras[j];
      const cLat = cam.coordinates?.lat, cLng = cam.coordinates?.lng;
      if (typeof cLat !== "number" || typeof cLng !== "number" || (cLat === 0 && cLng === 0)) continue;
      const d = haversineKm(lat, lng, cLat, cLng);
      if (d <= r) brute.push({ index: j, distance_km: d });
    }
    brute.sort((a, b) => a.distance_km - b.distance_km);
    const expected = brute.slice(0, 50).map((b) => cameras[b.index].id);
    const actual = hits.map((h) => cameras[h.index].id);
    const match = expected.length === actual.length && expected.every((id, k) => id === actual[k]);
    if (match) ok++; else fail++;
  }
}

console.log(JSON.stringify({
  cameras: cameras.length,
  build_ms: Math.round(buildMs),
  nearby_p50_ms: +pct(nearbyTimes, 50).toFixed(3),
  nearby_p95_ms: +pct(nearbyTimes, 95).toFixed(3),
  search_p50_ms: +pct(searchTimes, 50).toFixed(3),
  search_p95_ms: +pct(searchTimes, 95).toFixed(3),
  correctness_ok: ok,
  correctness_fail: fail,
}, null, 2));

if (fail > 0) process.exit(1);
