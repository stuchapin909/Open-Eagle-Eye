/**
 * registry-maintenance.js — Pure safety-brake, graveyard, and state-compaction logic.
 */

export const MAINTENANCE_DEFAULTS = Object.freeze({
  maxFailures: 2,
  massGraceFailures: 7,
  massMinCameras: 25,
  massFraction: 0.1,
  globalFraction: 0.03,
  graveyardMaxAgeDays: 365,
});

export function providerKey(cam) {
  if (cam?.source_id) return cam.source_id;
  try {
    const u = new URL(cam.url);
    const host = u.host.toLowerCase();
    if (host === "public.carsprogram.org") {
      const seg = u.pathname.split("/").filter(Boolean);
      if (seg[0] === "cameras" && seg[1]) return `${host}/${seg[1]}`;
    }
    return host;
  } catch {
    return "unknown";
  }
}

function countBy(items, keyFn) {
  const m = new Map();
  for (const it of items) m.set(keyFn(it), (m.get(keyFn(it)) || 0) + 1);
  return m;
}

export function applyNightlyResults({ cameras, log, results, options = {} }) {
  const o = { ...MAINTENANCE_DEFAULTS, ...options };
  const byId = new Map(cameras.map((c) => [c.id, c]));
  const nextLog = { ...log };
  const failing = [];

  for (const r of results) {
    const prev = nextLog[r.id] || {};
    const entry = { ...prev, last_checked: r.checked_at || prev.last_checked };
    if (r.status === "pass") {
      entry.status = "active";
      entry.consecutive_failures = 0;
      delete entry.last_failure_reason;
    } else {
      entry.consecutive_failures = (prev.consecutive_failures || 0) + 1;
      entry.last_failure_reason = r.reason;
      if (byId.has(r.id)) failing.push({ cam: byId.get(r.id), failures: entry.consecutive_failures, reason: r.reason });
    }
    nextLog[r.id] = entry;
  }

  const due = failing.filter((f) => f.failures >= o.maxFailures);
  const providerSize = countBy(cameras, providerKey);
  const massProviders = [];
  for (const [provider, n] of countBy(due.map((d) => d.cam), providerKey)) {
    const size = providerSize.get(provider) || n;
    if (n > Math.max(o.massMinCameras, o.massFraction * size)) massProviders.push({ provider, due: n, size });
  }
  const massSet = new Set(massProviders.map((m) => m.provider));
  const globalBrake = due.length > o.globalFraction * cameras.length;

  const removeIds = new Set();
  const removed = [];
  const held = [];
  for (const f of failing) {
    const provider = providerKey(f.cam);
    const threshold = globalBrake || massSet.has(provider) ? Math.max(o.massGraceFailures, o.maxFailures) : o.maxFailures;
    const entry = nextLog[f.cam.id];
    if (f.failures >= threshold) {
      removeIds.add(f.cam.id);
      removed.push({ camera: f.cam, reason: f.reason, failures: f.failures });
      entry.status = "offline";
    } else if (f.failures >= o.maxFailures) {
      held.push({ id: f.cam.id, provider, failures: f.failures, reason: f.reason });
      entry.status = "held";
    } else {
      entry.status = "suspect";
    }
  }

  return { cameras: cameras.filter((c) => !removeIds.has(c.id)), log: nextLog, removed, held, massProviders, globalBrake };
}

export const emptyGraveyard = () => ({ schema_version: 1, entries: [] });

export function addToGraveyard(graveyard, removed, now = new Date()) {
  const ts = now.toISOString();
  const byId = new Map(graveyard.entries.map((e) => [e.id, e]));
  for (const r of removed) {
    byId.set(r.camera.id, {
      id: r.camera.id,
      provider: providerKey(r.camera),
      removed_at: ts,
      reason: r.reason || null,
      recheck_failures: 0,
      last_rechecked: null,
      camera: r.camera,
    });
  }
  return { ...graveyard, entries: [...byId.values()] };
}

export function pruneGraveyard(graveyard, cameras, now = new Date(), options = {}) {
  const o = { ...MAINTENANCE_DEFAULTS, ...options };
  const ids = new Set(cameras.map((c) => c.id));
  const urls = new Set(cameras.map((c) => c.url));
  const cutoff = now.getTime() - o.graveyardMaxAgeDays * 86400000;
  const kept = [];
  let dropped = 0;
  for (const e of graveyard.entries) {
    const tooOld = e.removed_at && Date.parse(e.removed_at) < cutoff;
    if (ids.has(e.id) || urls.has(e.camera?.url) || tooOld) dropped++;
    else kept.push(e);
  }
  return { graveyard: { ...graveyard, entries: kept }, dropped };
}

export function applyRecheckResults({ cameras, log, graveyard, results, now = new Date() }) {
  const ts = now.toISOString();
  const resultById = new Map(results.map((r) => [r.id, r]));
  const liveIds = new Set(cameras.map((c) => c.id));
  const liveUrls = new Set(cameras.map((c) => c.url));
  const nextCameras = [...cameras];
  const nextLog = { ...log };
  const kept = [];
  const restored = [];
  for (const e of graveyard.entries) {
    const r = resultById.get(e.id);
    if (!r) {
      kept.push(e);
    } else if (r.status === "pass" && !liveIds.has(e.id) && !liveUrls.has(e.camera.url)) {
      nextCameras.push(e.camera);
      liveIds.add(e.id);
      liveUrls.add(e.camera.url);
      nextLog[e.id] = { status: "active", last_checked: r.checked_at || ts, consecutive_failures: 0, restored_at: ts };
      restored.push(e);
    } else if (r.status !== "pass") {
      kept.push({ ...e, recheck_failures: (e.recheck_failures || 0) + 1, last_rechecked: ts, last_reason: r.reason });
    }
  }
  return { cameras: nextCameras, log: nextLog, graveyard: { ...graveyard, entries: kept }, restored };
}

export function compactState(log) {
  const out = {};
  for (const id of Object.keys(log).sort()) {
    const e = log[id] || {};
    const failures = e.consecutive_failures || 0;
    const status = e.status || "active";
    if (status === "active" && failures === 0) continue;
    out[id] = { status, consecutive_failures: failures, ...(e.last_failure_reason && { last_failure_reason: e.last_failure_reason }) };
  }
  return out;
}
