import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import {
  encodeGeohash,
  buildCameraIndexes,
  queryNearby,
  querySearch,
  querySearchDetailed,
  haversineKm,
} from "./geo-index.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixture = JSON.parse(
  fs.readFileSync(path.join(root, "testdata/cameras.fixture.json"), "utf8")
);

describe("geo-index", () => {
  it("encodes a known geohash", () => {
    // ~ Times Square
    const h = encodeGeohash(40.758, -73.985, 5);
    assert.equal(typeof h, "string");
    assert.equal(h.length, 5);
  });

  it("nearby results are within radius and sorted", () => {
    const idx = buildCameraIndexes(fixture);
    const withCoords = fixture.filter((c) => c.coordinates?.lat != null);
    assert.ok(withCoords.length > 0);
    const origin = withCoords[0].coordinates;
    const hits = queryNearby(idx, fixture, origin.lat, origin.lng, 500, 10);
    assert.ok(hits.length >= 1);
    let prev = -1;
    for (const h of hits) {
      assert.ok(h.distance_km <= 500);
      assert.ok(h.distance_km >= prev - 1e-9);
      prev = h.distance_km;
    }
  });

  it("nearby ⊆ brute-force haversine set", () => {
    const idx = buildCameraIndexes(fixture);
    const origin = fixture.find((c) => c.coordinates?.lat)?.coordinates;
    if (!origin) return;
    const r = 200;
    const hits = queryNearby(idx, fixture, origin.lat, origin.lng, r, 50);
    for (const h of hits) {
      const c = fixture[h.index];
      const d = haversineKm(origin.lat, origin.lng, c.coordinates.lat, c.coordinates.lng);
      assert.ok(d <= r + 0.01, `distance ${d} > ${r}`);
    }
  });

  it("search finds tokens from name/city", () => {
    const idx = buildCameraIndexes(fixture);
    const sample = fixture.find((c) => c.city);
    if (!sample) return;
    const hits = querySearch(idx, fixture, sample.city, 20);
    assert.ok(hits.length > 0);
    assert.ok(hits.some((h) => fixture[h.index].city === sample.city));
  });

  it("nearby finds cameras at 15 km and 150 km even when a closer camera exists", () => {
    // Regression test: old 3x3 geohash shortcut stopped scanning when 1+ camera existed nearby
    const synth = [
      { id: "near", name: "Near", category: "city", coordinates: { lat: 47.6062, lng: -122.3321 } },
      { id: "mid15", name: "Mid 15km", category: "airport", coordinates: { lat: 47.741, lng: -122.3321 } },
      { id: "far150", name: "Far 150km", category: "airport", coordinates: { lat: 48.95, lng: -122.3321 } },
    ];
    const idx = buildCameraIndexes(synth);
    const all25 = queryNearby(idx, synth, 47.6062, -122.3321, 25, 10);
    assert.deepEqual(all25.map((h) => synth[h.index].id), ["near", "mid15"]);

    const all200 = queryNearby(idx, synth, 47.6062, -122.3321, 200, 10);
    assert.deepEqual(all200.map((h) => synth[h.index].id), ["near", "mid15", "far150"]);

    const airports = queryNearby(idx, synth, 47.6062, -122.3321, 200, 10, (c) => c.category === "airport");
    assert.deepEqual(airports.map((h) => synth[h.index].id), ["mid15", "far150"]);
  });

  it("querySearchDetailed reports true total beyond limit", () => {
    const synth = Array.from({ length: 5 }, (_, i) => ({
      id: `cam-${i}`,
      name: `Seattle Cam ${i}`,
      city: "Seattle",
      category: "city",
    }));
    const idx = buildCameraIndexes(synth);
    const res = querySearchDetailed(idx, synth, "Seattle", 2);
    assert.equal(res.total, 5);
    assert.equal(res.hits.length, 2);
  });
});
