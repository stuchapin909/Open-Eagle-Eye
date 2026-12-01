/**
 * geo-index.js — Exact bounding-box spatial index + inverted text index.
 */

export function haversineKm(lat1, lon1, lat2, lon2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const a =
    Math.sin(toRad(lat2 - lat1) / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(toRad(lon2 - lon1) / 2) ** 2;
  return 12742 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

const tokenize = (text) =>
  typeof text === "string" ? text.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 2) : [];

function addTokens(byToken, index, text, weight) {
  for (const tok of tokenize(text)) {
    let m = byToken.get(tok);
    if (!m) byToken.set(tok, (m = new Map()));
    m.set(index, (m.get(index) || 0) + weight);
  }
}

export function buildCameraIndexes(cameras) {
  const byToken = new Map();
  const withCoords = [];
  for (let i = 0; i < cameras.length; i++) {
    const c = cameras[i];
    const lat = c.coordinates?.lat, lng = c.coordinates?.lng;
    if (typeof lat === "number" && typeof lng === "number" && !(lat === 0 && lng === 0)) {
      withCoords.push(i);
    }
    addTokens(byToken, i, c.name, 3);
    addTokens(byToken, i, c.city, 2);
    addTokens(byToken, i, c.location, 1);
    addTokens(byToken, i, c.category, 1);
    addTokens(byToken, i, c.country, 1);
    if (c.id) addTokens(byToken, i, c.id.replace(/[-_]/g, " "), 2);
  }
  return { byToken, withCoords, size: cameras.length };
}

export function queryNearby(indexes, cameras, lat, lng, radiusKm, limit = 10, filterFn = null) {
  const latDelta = radiusKm / 111.32;
  const nearPole = Math.abs(lat) + latDelta >= 89.5;
  const lngDelta = Math.min(180, radiusKm / (111.32 * Math.max(Math.cos((lat * Math.PI) / 180), 1e-6)));

  const results = [];
  for (const i of indexes.withCoords) {
    const c = cameras[i];
    if (filterFn && !filterFn(c)) continue;
    const { lat: cLat, lng: cLng } = c.coordinates;
    if (Math.abs(cLat - lat) > latDelta) continue;
    if (!nearPole) {
      let dLng = Math.abs(cLng - lng);
      if (dLng > 180) dLng = 360 - dLng;
      if (dLng > lngDelta) continue;
    }
    const d = haversineKm(lat, lng, cLat, cLng);
    if (d <= radiusKm) results.push({ index: i, distance_km: d });
  }
  return results.sort((a, b) => a.distance_km - b.distance_km).slice(0, limit);
}

export function querySearchDetailed(indexes, cameras, query, limit = 20) {
  const tokens = tokenize(query);
  if (tokens.length === 0) return { total: 0, hits: [] };

  const scores = new Map();
  for (const tok of tokens) {
    for (const [idx, w] of indexes.byToken.get(tok) || []) {
      scores.set(idx, (scores.get(idx) || 0) + w);
    }
  }

  if (scores.size === 0) {
    const q = query.toLowerCase();
    const out = [];
    for (let i = 0; i < cameras.length; i++) {
      const c = cameras[i];
      if ([c.name, c.city, c.location, c.country, c.category].some((f) => (f || "").toLowerCase().includes(q))) {
        out.push({ index: i, score: 1 });
      }
    }
    return { total: out.length, hits: out.slice(0, limit) };
  }

  const sorted = [...scores.entries()].map(([index, score]) => ({ index, score })).sort((a, b) => b.score - a.score);
  return { total: sorted.length, hits: sorted.slice(0, limit) };
}

export const querySearch = (indexes, cameras, query, limit = 20) =>
  querySearchDetailed(indexes, cameras, query, limit).hits;
