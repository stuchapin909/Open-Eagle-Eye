/**
 * provenance.js — source_id inference, catalog metadata, and completeness assessment.
 */
import fs from "fs";

export function loadCatalog() {
  try {
    return JSON.parse(fs.readFileSync(new URL("../sources/catalog.json", import.meta.url), "utf8"));
  } catch {
    return {};
  }
}

export const DEFAULT_CATALOG = loadCatalog();
export const SOURCE_PREFIX_RULES = Object.entries(DEFAULT_CATALOG).flatMap(([sourceId, entry]) =>
  (entry.prefixes || []).map((prefix) => [prefix, sourceId])
);

export function inferSourceId(cameraId) {
  if (!cameraId || typeof cameraId !== "string") return null;
  const id = cameraId.toLowerCase();
  let best = null, bestLen = 0;
  for (const [prefix, sourceId] of SOURCE_PREFIX_RULES) {
    if (id.startsWith(prefix) && prefix.length > bestLen) {
      best = sourceId;
      bestLen = prefix.length;
    }
  }
  return best;
}

export function attachProvenance(cam, catalog = DEFAULT_CATALOG) {
  const source_id = cam.source_id || inferSourceId(cam.id);
  const e = source_id && catalog?.[source_id];
  return e
    ? { source_id, operator: e.operator || null, terms_url: e.terms_url || null, license_note: e.license_note || null }
    : { source_id: source_id || null };
}

export function assessCompleteness(cam) {
  const missing = [];
  if (!cam.city) missing.push("city");
  if (!cam.country) missing.push("country");
  if (!cam.timezone) missing.push("timezone");
  if (cam.coordinates?.lat == null || cam.coordinates?.lng == null || (cam.coordinates.lat === 0 && cam.coordinates.lng === 0)) {
    missing.push("coordinates");
  }
  const level = missing.length === 0 ? "full" : missing.length <= 2 ? "partial" : "minimal";
  return { level, missing };
}
