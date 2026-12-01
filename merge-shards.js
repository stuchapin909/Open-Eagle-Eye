#!/usr/bin/env node
/**
 * merge-shards.js — Collect shard results and update cameras.json
 *
 * Reads all .shard-results/shard-N.json files, applies removals with the
 * mass-failure safety brake (src/registry-maintenance.js), moves removed cameras
 * to removed-cameras.json for weekly re-checks, and updates .registry-state.json.
 *
 * Env vars:
 *   MAX_CONSECUTIVE_FAILURES — Failures before removal (default: 2)
 *   MASS_GRACE_FAILURES      — Failures before removal during a mass failure (default: 7)
 */

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import {
  applyNightlyResults,
  addToGraveyard,
  pruneGraveyard,
  emptyGraveyard,
  compactState,
} from "./src/registry-maintenance.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CAMERAS_PATH = path.join(__dirname, "cameras.json");
const LOG_PATH = path.join(__dirname, ".registry-state.json");
const GRAVEYARD_PATH = path.join(__dirname, "removed-cameras.json");
const SHARD_RESULTS_DIR = path.join(__dirname, ".shard-results");

const MAX_CONSECUTIVE_FAILURES = parseInt(process.env.MAX_CONSECUTIVE_FAILURES || "2", 10);
const MASS_GRACE_FAILURES = parseInt(process.env.MASS_GRACE_FAILURES || "7", 10);

function findShardFiles() {
  // actions/download-artifact@v4 creates subdirectories per artifact:
  //   .shard-results/shard-0/shard-0.json
  // Handle both flat (.shard-results/shard-0.json) and nested structures
  const files = [];
  for (const entry of fs.readdirSync(SHARD_RESULTS_DIR, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.startsWith("shard-") && entry.name.endsWith(".json")) {
      files.push(entry.name);
    } else if (entry.isDirectory() && entry.name.startsWith("shard-")) {
      const inner = fs.readdirSync(path.join(SHARD_RESULTS_DIR, entry.name));
      const jsonFile = inner.find((f) => f.startsWith("shard-") && f.endsWith(".json"));
      if (jsonFile) files.push(path.join(entry.name, jsonFile));
    }
  }
  return files.sort((a, b) => parseInt(a.match(/\d+/)[0], 10) - parseInt(b.match(/\d+/)[0], 10));
}

function main() {
  const allCameras = JSON.parse(fs.readFileSync(CAMERAS_PATH, "utf8"));
  const log = JSON.parse(fs.readFileSync(LOG_PATH, "utf8"));
  const graveyard = fs.existsSync(GRAVEYARD_PATH)
    ? JSON.parse(fs.readFileSync(GRAVEYARD_PATH, "utf8"))
    : emptyGraveyard();

  if (!fs.existsSync(SHARD_RESULTS_DIR)) {
    console.log("No shard results directory. Nothing to merge.");
    process.exit(0);
  }
  const shardFiles = findShardFiles();
  if (shardFiles.length === 0) {
    console.log("No shard results found. Nothing to merge.");
    process.exit(0);
  }

  console.log(`Merging ${shardFiles.length} shard results...`);
  let totalChecked = 0;
  let totalPassed = 0;
  let totalFailed = 0;
  const results = [];
  for (const file of shardFiles) {
    const shard = JSON.parse(fs.readFileSync(path.join(SHARD_RESULTS_DIR, file), "utf8"));
    console.log(`  ${file}: ${shard.passed} passed, ${shard.failed} failed (${shard.duration_seconds}s)`);
    totalChecked += shard.total_cameras;
    totalPassed += shard.passed;
    totalFailed += shard.failed;
    results.push(...shard.results);
  }

  const now = new Date();
  const out = applyNightlyResults({
    cameras: allCameras,
    log,
    results,
    options: { maxFailures: MAX_CONSECUTIVE_FAILURES, massGraceFailures: MASS_GRACE_FAILURES },
  });

  // Removed cameras go to the graveyard for weekly re-checks instead of vanishing.
  let nextGraveyard = addToGraveyard(graveyard, out.removed, now);
  const pruned = pruneGraveyard(nextGraveyard, out.cameras, now);
  nextGraveyard = pruned.graveyard;

  // Prune registry-state: keep live camera IDs + IDs removed this run (offline trail).
  // Drops ghost keys for cameras long gone from the registry (#54).
  const keepIds = new Set(out.cameras.map((c) => c.id));
  for (const r of out.removed) keepIds.add(r.camera.id);
  let prunedGhosts = 0;
  const prunedLog = {};
  for (const [id, entry] of Object.entries(out.log)) {
    if (keepIds.has(id)) prunedLog[id] = entry;
    else prunedGhosts++;
  }

  fs.writeFileSync(CAMERAS_PATH, JSON.stringify(out.cameras, null, 2));
  fs.writeFileSync(LOG_PATH, JSON.stringify(compactState(prunedLog), null, 2));
  fs.writeFileSync(GRAVEYARD_PATH, JSON.stringify(nextGraveyard, null, 2));
  fs.rmSync(SHARD_RESULTS_DIR, { recursive: true, force: true });

  console.log(`\n=== Merge Summary ===`);
  console.log(`Shards merged: ${shardFiles.length}`);
  console.log(`Cameras checked: ${totalChecked}`);
  console.log(`Passed: ${totalPassed}`);
  console.log(`Failed: ${totalFailed}`);
  console.log(`Removed: ${out.removed.length} (moved to removed-cameras.json for weekly re-check)`);
  console.log(`Held by safety brake: ${out.held.length}`);
  if (out.globalBrake) console.log(`GLOBAL BRAKE: more than 3% of the registry failed at once; removals need ${MASS_GRACE_FAILURES} failed nights`);
  for (const m of out.massProviders) {
    console.log(`MASS FAILURE: ${m.provider} — ${m.due} of ${m.size} cameras due; held until ${MASS_GRACE_FAILURES} failed nights`);
  }
  console.log(`Registry-state ghost keys pruned: ${prunedGhosts}`);
  console.log(`Graveyard: ${nextGraveyard.entries.length} cameras (${pruned.dropped} dropped: restored or older than a year)`);
  console.log(`Remaining in registry: ${out.cameras.length}`);

  if (out.removed.length > 0) {
    console.log(`\nRemoved cameras:`);
    out.removed.forEach((r) => console.log(`  - ${r.camera.id}: ${r.reason}`));
  }

  const summary = {
    total_checked: totalChecked,
    passed: totalPassed,
    failed: totalFailed,
    removed: out.removed.length,
    held: out.held.length,
    mass_providers: out.massProviders,
    global_brake: out.globalBrake,
    remaining: out.cameras.length,
    graveyard: nextGraveyard.entries.length,
    removed_ids: out.removed.map((r) => r.camera.id),
  };
  fs.writeFileSync(path.join(__dirname, ".validation-summary.json"), JSON.stringify(summary, null, 2));
}

main();
