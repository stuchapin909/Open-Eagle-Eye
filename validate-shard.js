#!/usr/bin/env node
/**
 * validate-shard.js — Parallel shard validator for GitHub Actions matrix
 *
 * Each shard validates a slice of cameras and writes results to a JSON file.
 * A separate merge job (merge-shards.js) collects all shard results and commits.
 *
 * Env vars:
 *   SHARD_INDEX   — Which shard this is (0-based)
 *   TOTAL_SHARDS  — Total number of shards
 *   RETRY_DELAY_MS — Pause before re-trying failures (default 60000)
 */

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { checkCamera, runWithConcurrency } from "./src/liveness.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CAMERAS_PATH = path.join(__dirname, "cameras.json");
const SHARD_RESULTS_DIR = path.join(__dirname, ".shard-results");

const SHARD_INDEX = parseInt(process.env.SHARD_INDEX || "0", 10);
const TOTAL_SHARDS = parseInt(process.env.TOTAL_SHARDS || "8", 10);
const RETRY_DELAY_MS = parseInt(process.env.RETRY_DELAY_MS || "60000", 10);
const MAX_CONCURRENT = 10;

async function main() {
  const allCameras = JSON.parse(fs.readFileSync(CAMERAS_PATH, "utf8"));
  const total = allCameras.length;
  const shardSize = Math.ceil(total / TOTAL_SHARDS);
  const start = SHARD_INDEX * shardSize;
  const end = Math.min(start + shardSize, total);
  const shardCameras = allCameras.slice(start, end);

  console.log(`Shard ${SHARD_INDEX}/${TOTAL_SHARDS}: cameras ${start}-${end - 1} (${shardCameras.length})`);

  // Phase 1: check every camera with the shared liveness rules (src/liveness.js).
  const startTime = Date.now();
  const results = await runWithConcurrency(
    shardCameras,
    async (cam) => {
      const result = await checkCamera(cam);
      const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
      const symbol = result.status === "pass" ? "+" : "!";
      console.log(`[${elapsed}s] ${symbol} ${cam.id}: ${result.status}${result.reason ? ` — ${result.reason}` : ` (${result.size}B)`}`);
      return result;
    },
    MAX_CONCURRENT
  );

  // Phase 2: one more try for failures after a pause, to ride out brief timeouts and
  // rate limits. Placeholder images are deterministic, so they are not retried.
  const retryIdx = results
    .map((r, i) => (r.status === "fail" && !String(r.reason).startsWith("Placeholder image") ? i : -1))
    .filter((i) => i >= 0);
  if (retryIdx.length > 0) {
    console.log(`\nRetrying ${retryIdx.length} failures in ${RETRY_DELAY_MS / 1000}s...`);
    await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
    let recovered = 0;
    await runWithConcurrency(
      retryIdx,
      async (i) => {
        const again = await checkCamera(shardCameras[i]);
        if (again.status === "pass") {
          recovered++;
          console.log(`  RECOVERED on retry: ${shardCameras[i].id}`);
          results[i] = { ...again, recovered_on_retry: true };
        }
      },
      Math.min(MAX_CONCURRENT, 4)
    );
    console.log(`Retry recovered ${recovered} of ${retryIdx.length}`);
  }

  fs.mkdirSync(SHARD_RESULTS_DIR, { recursive: true });
  const shardFile = path.join(SHARD_RESULTS_DIR, `shard-${SHARD_INDEX}.json`);
  const shardData = {
    shard_index: SHARD_INDEX,
    total_shards: TOTAL_SHARDS,
    camera_range: { start, end },
    total_cameras: shardCameras.length,
    passed: results.filter((r) => r.status === "pass").length,
    failed: results.filter((r) => r.status === "fail").length,
    duration_seconds: ((Date.now() - startTime) / 1000).toFixed(1),
    results,
  };
  fs.writeFileSync(shardFile, JSON.stringify(shardData, null, 2));

  console.log(`\nShard ${SHARD_INDEX} complete: ${shardData.passed} passed, ${shardData.failed} failed in ${shardData.duration_seconds}s`);
  console.log(`Results written to ${shardFile}`);
}

main().catch((e) => {
  console.error("Fatal:", e);
  process.exit(1);
});
