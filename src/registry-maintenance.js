/**
 * registry-maintenance.js — pure functions behind the self-cleaning registry.
 *
 * 1. Safety brake: a camera is normally removed after `maxFailures` consecutive
 *    failed nights. When many cameras from the same provider (or a large share of
 *    the whole registry) become due on the same night, that looks like a provider
 *    outage, block, or URL change rather than individual dead cameras, so those
 *    cameras are "held" until they have failed `massGraceFailures` nights in a row.
 * 2. Graveyard: removed cameras are kept in removed-cameras.json (not deleted),
 *    re-checked weekly, and restored when they work again.
 *
 * No I/O here; callers (merge-shards.js, recheck-removed.js) read and write files.
 */

export const MAINTENANCE_DEFAULTS = Object.freeze({
  maxFailures: 2, // normal: remove after 2 consecutive failed nights
  massGraceFailures: 7, // during a mass failure: remove only after 7 consecutive failed nights
  massMinCameras: 25, // a provider-level event needs more than this many cameras due…
  massFraction: 0.1, // …and more than this share of the provider's cameras
  globalFraction: 0.03, // more than 3% of the whole registry due at once → brake everything
  graveyardMaxAgeDays: 365, // forget removed cameras after a year of failing re-checks
});

/** Group cameras by who serves them. Prefers catalog source_id, else URL host. */
export function providerKey(cam) {
  if (cam && cam.source_id) return cam.source_id;
  try {
    const u = new URL(cam.url);
    const host = u.host.toLowerCase();
    // One host serving many agencies: split by agency path segment.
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
  for (const it of items) {
    const k = keyFn(it);
    m.set(k, (m.get(k) || 0) + 1);
  }
  return m;
}

/**
 * Apply one night's check results to the registry and state log.
 *
 * @param {object} p
 * @param {object[]} p.cameras  registry entries (not mutated)
 * @param {object}   p.log      .registry-state.json map id → state (not mutated)
 * @param {object[]} p.results  [{id, status: "pass"|"fail", reason?, checked_at?}]
 * @param {object}  [p.options] overrides for MAINTENANCE_DEFAULTS
 * @returns {{cameras, log, removed: {camera, reason, failures}[], held: {id, provider, failures, reason}[],
 *            massProviders: {provider, due, size}[], globalBrake: boolean}}
 */
export function applyNightlyResults({ cameras, log, results, options = {} }) {
  const o = { ...MAINTENANCE_DEFAULTS, ...options };
  const byId = new Map(cameras.map((c) => [c.id, c]));
  const nextLog = { ...log };

  // 1. Update consecutive-failure counters.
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

  // 2. Which failing cameras are due for removal under the normal rule?
  const due = failing.filter((f) => f.failures >= o.maxFailures);

  // 3. Brake detection.
  const providerSize = countBy(cameras, providerKey);
  const dueByProvider = countBy(due.map((d) => d.cam), providerKey);
  const massProviders = [];
  for (const [provider, n] of dueByProvider) {
    const size = providerSize.get(provider) || n;
    if (n > Math.max(o.massMinCameras, o.massFraction * size)) massProviders.push({ provider, due: n, size });
  }
  const massSet = new Set(massProviders.map((m) => m.provider));
  const globalBrake = due.length > o.globalFraction * cameras.length;

  // 4. Decide per failing camera.
  const removeIds = new Set();
  const removed = [];
  const held = [];
  for (const f of failing) {
    const provider = providerKey(f.cam);
    const braked = globalBrake || massSet.has(provider);
    const threshold = braked ? Math.max(o.massGraceFailures, o.maxFailures) : o.maxFailures;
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

  return {
    cameras: cameras.filter((c) => !removeIds.has(c.id)),
    log: nextLog,
    removed,
    held,
    massProviders,
    globalBrake,
  };
}

/** Empty graveyard document. */
export function emptyGraveyard() {
  return { schema_version: 1, entries: [] };
}

/** Add newly removed cameras to the graveyard (replacing any older entry with the same id). */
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

/**
 * Drop graveyard entries that are back in the registry (same id or URL) or older
 * than graveyardMaxAgeDays.
 */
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

/**
 * Apply re-check results for graveyard entries: passing cameras go back into the
 * registry with a clean state; failing ones stay with an updated counter.
 */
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
      continue;
    }
    if (r.status === "pass" && !liveIds.has(e.id) && !liveUrls.has(e.camera.url)) {
      nextCameras.push(e.camera);
      liveIds.add(e.id);
      liveUrls.add(e.camera.url);
      nextLog[e.id] = { status: "active", last_checked: r.checked_at || ts, consecutive_failures: 0, restored_at: ts };
      restored.push(e);
    } else if (r.status === "pass") {
      // Already back in the registry some other way; nothing to restore.
    } else {
      kept.push({ ...e, recheck_failures: (e.recheck_failures || 0) + 1, last_rechecked: ts, last_reason: r.reason });
    }
  }
  return { cameras: nextCameras, log: nextLog, graveyard: { ...graveyard, entries: kept }, restored };
}

/**
 * Compact .registry-state.json before it is committed. Healthy cameras (active, no
 * failures) are omitted — readers default a missing entry to "active" — and per-run
 * timestamps are dropped, so the nightly commit only changes when a camera's health
 * actually changes. (Rewriting every camera's last_checked each night was ~85% of the
 * repository's size.)
 */
export function compactState(log) {
  const out = {};
  for (const id of Object.keys(log).sort()) {
    const e = log[id] || {};
    const failures = e.consecutive_failures || 0;
    const status = e.status || "active";
    if (status === "active" && failures === 0) continue;
    const kept = { status, consecutive_failures: failures };
    if (e.last_failure_reason) kept.last_failure_reason = e.last_failure_reason;
    out[id] = kept;
  }
  return out;
}
