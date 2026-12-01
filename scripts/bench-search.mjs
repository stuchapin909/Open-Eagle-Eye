#!/usr/bin/env node
import fs from "fs";
import { buildCameraIndexes, queryNearby, querySearch, haversineKm } from "../src/geo-index.js";

const cameras = JSON.parse(fs.readFileSync(new URL("../cameras.json", import.meta.url)));
const t0 = performance.now();
const idx = buildCameraIndexes(cameras);
const buildMs = performance.now() - t0;
const pct = (a, p) => [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor((p / 100) * a.length))];

const nearbyTimes = [], searchTimes = [];
for (let i = 0; i < 100; i++) {
  const c = cameras[Math.floor(Math.random() * cameras.length)];
  const a = performance.now(); queryNearby(idx, cameras, c.coordinates?.lat ?? 40.7, c.coordinates?.lng ?? -74, 25, 10); nearbyTimes.push(performance.now() - a);
  const b = performance.now(); querySearch(idx, cameras, c.city || c.name?.split(" ")[0] || "london", 20); searchTimes.push(performance.now() - b);
}

const withCoords = idx.withCoords.map((i) => cameras[i]);
const step = Math.max(1, Math.floor(withCoords.length / 20));
let ok = 0, fail = 0;
for (let k = 0; k < withCoords.length && ok + fail < 80; k += step) {
  const { lat, lng } = withCoords[k].coordinates;
  for (const r of [5, 25, 100, 300]) {
    const actual = queryNearby(idx, cameras, lat, lng, r, 50).map((h) => cameras[h.index].id);
    const expected = idx.withCoords
      .map((j) => ({ id: cameras[j].id, d: haversineKm(lat, lng, cameras[j].coordinates.lat, cameras[j].coordinates.lng) }))
      .filter((x) => x.d <= r).sort((a, b) => a.d - b.d).slice(0, 50).map((x) => x.id);
    if (expected.length === actual.length && expected.every((id, j) => id === actual[j])) ok++; else fail++;
  }
}

console.log(JSON.stringify({
  cameras: cameras.length, build_ms: Math.round(buildMs),
  nearby_p50_ms: +pct(nearbyTimes, 50).toFixed(3), nearby_p95_ms: +pct(nearbyTimes, 95).toFixed(3),
  search_p50_ms: +pct(searchTimes, 50).toFixed(3), search_p95_ms: +pct(searchTimes, 95).toFixed(3),
  correctness_ok: ok, correctness_fail: fail,
}, null, 2));
if (fail) process.exit(1);
