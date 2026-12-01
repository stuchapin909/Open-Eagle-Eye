#!/usr/bin/env node
/**
 * recheck-removed.js — Weekly re-check of removed cameras (removed-cameras.json).
 *
 * Every removed camera is tested with the same liveness rules as the nightly
 * validator (src/liveness.js). Cameras that work again are restored to
 * cameras.json with a clean state; the rest stay in the graveyard. Entries that
 * are back in the registry or older than a year are dropped.
 *
 * Env vars:
 *   RECHECK_MAX          — max entries per run, least recently re-checked first (default 6000)
 *   RECHECK_CONCURRENCY  — parallel requests (default 12; at most 2 per host at a time)
 */

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { checkCamera, runWithConcurrency } from "./src/liveness.js";
import { applyRecheckResults, pruneGraveyard, emptyGraveyard, compactState } from "./src/registry-maintenance.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CAMERAS_PATH = path.join(__dirname, "cameras.json");
const LOG_PATH = path.join(__dirname, ".registry-state.json");
const GRAVEYARD_PATH = path.join(__dirname, "removed-cameras.json");
const SUMMARY_PATH = path.join(__dirname, ".recheck-summary.json");

const RECHECK_MAX = parseInt(process.env.RECHECK_MAX || "6000", 10);
const CONCURRENCY = parseInt(process.env.RECHECK_CONCURRENCY || "12", 10);
const PER_HOST = 2;

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return "invalid";
  }
}

/** Simple per-host semaphore so one provider never sees more than PER_HOST requests at once. */
function makeHostGate(limit) {
  const active = new Map();
  const waiters = new Map();
  return async function withHost(host, fn) {
    while ((active.get(host) || 0) >= limit) {
      await new Promise((resolve) => {
        const q = waiters.get(host) || [];
        q.push(resolve);
        waiters.set(host, q);
      });
    }
    active.set(host, (active.get(host) || 0) + 1);
    try {
      return await fn();
    } finally {
      active.set(host, active.get(host) - 1);
      const q = waiters.get(host);
      if (q && q.length) q.shift()();
    }
  };
}

async function main() {
  const cameras = JSON.parse(fs.readFileSync(CAMERAS_PATH, "utf8"));
  const log = JSON.parse(fs.readFileSync(LOG_PATH, "utf8"));
  const graveyard = fs.existsSync(GRAVEYARD_PATH)
    ? JSON.parse(fs.readFileSync(GRAVEYARD_PATH, "utf8"))
    : emptyGraveyard();

  const now = new Date();
  const { graveyard: live, dropped } = pruneGraveyard(graveyard, cameras, now);

  // Least recently re-checked first; never-rechecked entries go first.
  const queue = [...live.entries]
    .sort((a, b) => (Date.parse(a.last_rechecked || 0) || 0) - (Date.parse(b.last_rechecked || 0) || 0))
    .slice(0, RECHECK_MAX);

  console.log(`Graveyard: ${live.entries.length} cameras (${dropped} dropped). Re-checking ${queue.length}...`);
  // Interleave hosts so the per-host gate doesn't stall the worker pool on one provider.
  const byHost = new Map();
  for (const e of queue) {
    const h = hostOf(e.camera.url);
    if (!byHost.has(h)) byHost.set(h, []);
    byHost.get(h).push(e);
  }
  const interleaved = [];
  for (let i = 0; interleaved.length < queue.length; i++) {
    for (const arr of byHost.values()) if (arr[i]) interleaved.push(arr[i]);
  }

  const gate = makeHostGate(PER_HOST);
  const started = Date.now();
  let done = 0;
  const results = await runWithConcurrency(
    interleaved,
    async (e) => {
      const r = await gate(hostOf(e.camera.url), () => checkCamera({ id: e.id, url: e.camera.url }));
      done++;
      if (done % 500 === 0) console.log(`  ${done}/${interleaved.length} checked (${((Date.now() - started) / 1000).toFixed(0)}s)`);
      return r;
    },
    CONCURRENCY
  );

  const out = applyRecheckResults({ cameras, log, graveyard: live, results, now });

  fs.writeFileSync(CAMERAS_PATH, JSON.stringify(out.cameras, null, 2));
  fs.writeFileSync(LOG_PATH, JSON.stringify(compactState(out.log), null, 2));
  fs.writeFileSync(GRAVEYARD_PATH, JSON.stringify(out.graveyard, null, 2));

  const restoredByProvider = {};
  for (const e of out.restored) restoredByProvider[e.provider] = (restoredByProvider[e.provider] || 0) + 1;
  const summary = {
    checked: results.length,
    restored: out.restored.length,
    still_failing: results.length - out.restored.length,
    graveyard: out.graveyard.entries.length,
    registry: out.cameras.length,
    restored_by_provider: restoredByProvider,
    seconds: Math.round((Date.now() - started) / 1000),
  };
  fs.writeFileSync(SUMMARY_PATH, JSON.stringify(summary, null, 2));
  console.log(`\n=== Re-check Summary ===`);
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((e) => {
  console.error("Fatal:", e);
  process.exit(1);
});
