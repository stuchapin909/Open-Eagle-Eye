#!/usr/bin/env node
/**
 * validate-registry.js — Checks new or changed cameras when cameras.json is pushed or PR'd.
 *
 * Modes (EVENT_NAME):
 *   push:          validate new/changed cameras; remove the ones that fail
 *   pull_request:  validate new/changed cameras; comment results; fail the check if any are rejected
 *
 * Liveness uses the same rules as the nightly validator (src/liveness.js).
 * Nightly health checks of the whole registry live in validate-shard.js + merge-shards.js.
 *
 * Security:
 *   - SSRF protection and redirect re-validation via safeHttpGet (src/liveness.js → src/security.js)
 *   - Content-type whitelist: only image/jpeg and image/png accepted; known placeholders rejected
 *   - DoS protection: at most MAX_PUSH_VALIDATIONS changed cameras per push/PR
 */

import axios from "axios";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { VALID_CATEGORIES } from "./src/security.js";
import { checkCamera } from "./src/liveness.js";
import { compactState } from "./src/registry-maintenance.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CAMERAS_PATH = path.join(__dirname, "cameras.json");
const LOG_PATH = path.join(__dirname, ".registry-state.json");

const EVENT_NAME = process.env.EVENT_NAME || "push";
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || "";
const PR_NUMBER = process.env.PR_NUMBER || "";
const REPO_OWNER = process.env.REPO_OWNER || "stuchapin909";
const REPO_NAME = process.env.REPO_NAME || "Open-Eagle-Eye";

// Max cameras to validate per push/PR (DoS protection)
const MAX_PUSH_VALIDATIONS = 500;
const REJECTED_FAILURE_COUNT = 2;

function loadCameras() {
  return JSON.parse(fs.readFileSync(CAMERAS_PATH, "utf8"));
}

function saveCameras(data) {
  fs.writeFileSync(CAMERAS_PATH, JSON.stringify(data, null, 2));
}

function loadLog() {
  try {
    return JSON.parse(fs.readFileSync(LOG_PATH, "utf8"));
  } catch {
    return {};
  }
}

function saveLog(data) {
  fs.writeFileSync(LOG_PATH, JSON.stringify(compactState(data), null, 2));
}

/** Soft problems: reported on PRs, never a reason to reject or remove a camera. */
export function schemaWarnings(entry) {
  const warnings = [];
  // Remote cameras (no town within 25 km) legitimately have no city.
  if (!entry.city || typeof entry.city !== "string") warnings.push(`Missing 'city'`);
  return warnings;
}

export function validateSchema(entry) {
  const errors = [];
  if (!entry.name || typeof entry.name !== "string") errors.push(`Missing 'name'`);
  if (!entry.url || typeof entry.url !== "string") errors.push(`Missing 'url'`);
  else {
    try {
      new URL(entry.url);
    } catch {
      errors.push(`Invalid URL: ${entry.url}`);
    }
  }
  if (!entry.location || typeof entry.location !== "string") errors.push(`Missing 'location'`);
  if (!entry.timezone || typeof entry.timezone !== "string") errors.push(`Missing 'timezone'`);
  if (entry.category && !VALID_CATEGORIES.includes(entry.category)) errors.push(`Invalid category: ${entry.category}`);
  if (entry.coordinates) {
    const { lat, lng } = entry.coordinates;
    if (typeof lat !== "number" || typeof lng !== "number" || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      errors.push(`Invalid coordinates: lat must be -90..90, lng must be -180..180`);
    }
  }
  return errors;
}

async function postPRComment(body) {
  if (!GITHUB_TOKEN || !PR_NUMBER) return;
  try {
    await axios.post(
      `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/issues/${PR_NUMBER}/comments`,
      { body },
      { headers: { Authorization: `Bearer ${GITHUB_TOKEN}`, "User-Agent": "registry-bot" } }
    );
    console.log(`Comment posted to PR #${PR_NUMBER}`);
  } catch (e) {
    console.log(`Failed to post comment: ${e.message.substring(0, 100)}`);
  }
}

/**
 * Cameras that are new or whose url/timezone/city changed versus master.
 * Each returned camera is paired with whether its image URL is new (new camera or URL changed).
 */
async function findChangedCameras(allCameras) {
  try {
    console.log(`Fetching upstream baseline to identify changed cameras...`);
    const resp = await axios.get(`https://raw.githubusercontent.com/${REPO_OWNER}/${REPO_NAME}/master/cameras.json`, {
      headers: { "User-Agent": "registry-bot" },
      timeout: 45000,
      maxContentLength: 50 * 1024 * 1024,
    });
    const upstreamMap = new Map();
    if (Array.isArray(resp.data)) for (const c of resp.data) upstreamMap.set(c.id, c);
    const changed = [];
    for (const c of allCameras) {
      const up = upstreamMap.get(c.id);
      if (!up) changed.push({ entry: c, newUrl: true });
      else if (up.url !== c.url || up.timezone !== c.timezone || up.city !== c.city) changed.push({ entry: c, newUrl: up.url !== c.url });
    }
    console.log(`Found ${changed.length} changed or new camera(s) to validate.`);
    return changed;
  } catch (e) {
    console.log(`Failed to fetch upstream baseline: ${e.message}`);
    return allCameras.map((entry) => ({ entry, newUrl: false })); // fallback: report only, never remove
  }
}

async function main() {
  const allCameras = loadCameras();
  const log = loadLog();
  const results = [];
  let removedCount = 0;

  console.log(`Mode: ${EVENT_NAME}`);
  console.log(`Cameras: ${allCameras.length}`);
  if (EVENT_NAME !== "push" && EVENT_NAME !== "pull_request") {
    console.log(`Nothing to do for ${EVENT_NAME}; nightly checks run in validate-shard.js.`);
    return;
  }

  const changed = await findChangedCameras(allCameras);
  if (changed.length > MAX_PUSH_VALIDATIONS) {
    console.log(`REJECT: ${changed.length} changed cameras exceeds limit of ${MAX_PUSH_VALIDATIONS}`);
    if (EVENT_NAME === "pull_request") {
      await postPRComment(
        `## Registry Validation\n\n**REJECTED:** ${changed.length} changed cameras exceeds the maximum of ${MAX_PUSH_VALIDATIONS} per PR.\n\nPlease split your submission.`
      );
      process.exit(1);
    }
    console.log(`Push mode: validating first ${MAX_PUSH_VALIDATIONS} cameras only; nothing will be removed.`);
  }
  const capped = changed.length > MAX_PUSH_VALIDATIONS;
  const toValidate = changed.slice(0, MAX_PUSH_VALIDATIONS);
  const rejected = new Set();
  const now = () => new Date().toISOString();

  for (let i = 0; i < toValidate.length; i++) {
    const { entry, newUrl } = toValidate[i];
    const id = entry.id || `entry-${i}`;
    console.log(`CHECK ${id}...`);

    const schemaErrors = validateSchema(entry);
    if (schemaErrors.length > 0) {
      const details = `Schema: ${schemaErrors.join("; ")}`;
      results.push({ id, name: entry.name, status: "reject", details });
      log[id] = { status: "offline", last_checked: now(), consecutive_failures: REJECTED_FAILURE_COUNT, last_failure_reason: details };
      rejected.add(entry);
      continue;
    }

    const r = await checkCamera(entry);
    if (r.status === "fail" && !newUrl) {
      // Same image URL as on master (metadata-only change): a one-off fetch failure is the
      // nightly validator's call (2+ failed nights, safety brake), not a reason to delete here.
      results.push({ id, name: entry.name, status: "pass", details: `metadata change accepted; image check failed this time (${r.reason}) — left to the nightly validator` });
      continue;
    }
    if (r.status === "fail") {
      results.push({ id, name: entry.name, status: "reject", details: r.reason });
      log[id] = { status: "offline", last_checked: r.checked_at, consecutive_failures: REJECTED_FAILURE_COUNT, last_failure_reason: r.reason };
      rejected.add(entry);
    } else {
      const warn = schemaWarnings(entry);
      results.push({ id, name: entry.name, status: "pass", details: `OK (${r.size} bytes)${warn.length ? `; warning: ${warn.join("; ")}` : ""}` });
      log[id] = { status: "active", last_checked: r.checked_at, consecutive_failures: 0 };
    }
  }

  // Remove rejected entries by object identity (never by position).
  if (EVENT_NAME === "push" && !capped && rejected.size > 0) {
    for (let i = allCameras.length - 1; i >= 0; i--) {
      if (rejected.has(allCameras[i])) {
        allCameras.splice(i, 1);
        removedCount++;
      }
    }
    saveCameras(allCameras);
  }
  if (results.length > 0) saveLog(log);

  const passed = results.filter((r) => r.status === "pass");
  const failed = results.filter((r) => r.status === "reject");
  let report = `## Registry Validation\n\n`;
  report += `- **Mode:** ${EVENT_NAME}\n- **Checked:** ${results.length}\n- **Passed:** ${passed.length}\n- **Failed:** ${failed.length}\n`;
  if (removedCount > 0) report += `- **Removed:** ${removedCount}\n`;
  report += `\n`;
  if (failed.length > 0) {
    report += `### Failed\n\n`;
    for (const r of failed) report += `- **${r.name}** (\`${r.id}\`): ${r.details}\n`;
    report += `\n`;
  }
  if (passed.length > 0) {
    report += `### Passed\n\n`;
    for (const r of passed) report += `- **${r.name}** (\`${r.id}\`): ${r.details}\n`;
  }
  console.log(`\n${report}`);

  // Only comment on PRs that actually add or change cameras.
  if (EVENT_NAME === "pull_request" && results.length > 0) {
    await postPRComment(report);
    if (failed.length > 0) {
      console.log(`\n${failed.length} entries rejected. Failing PR check.`);
      process.exit(1);
    }
  }
  console.log("Done.");
}

// Run only when executed directly (lets tests import validateSchema).
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("validate-registry.js")) {
  main().catch((e) => {
    console.error("Fatal:", e);
    process.exit(1);
  });
}
