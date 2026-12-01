#!/usr/bin/env node
/**
 * registry-ops.mjs — Unified registry maintenance CLI:
 *   shard | merge | recheck | validate-upload | counts | manifest
 */
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";
import { VALID_CATEGORIES } from "../src/security.js";
import { checkCamera, runWithConcurrency } from "../src/liveness.js";
import { createHostGate, hostOf } from "../src/rate-limit.js";
import {
  applyNightlyResults,
  applyRecheckResults,
  addToGraveyard,
  pruneGraveyard,
  emptyGraveyard,
  compactState,
} from "../src/registry-maintenance.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const p = (f) => path.join(root, f);
const readJson = (f, fallback = null) => { try { return JSON.parse(fs.readFileSync(p(f), "utf8")); } catch { return fallback; } };
const writeJson = (f, data, nl = false) => fs.writeFileSync(p(f), JSON.stringify(data, null, 2) + (nl ? "\n" : ""));

export function schemaWarnings(entry) {
  return !entry.city || typeof entry.city !== "string" ? ["Missing 'city'"] : [];
}

export function validateSchema(entry) {
  const errors = [];
  for (const k of ["name", "url", "location", "timezone"]) {
    if (!entry[k] || typeof entry[k] !== "string") errors.push(`Missing '${k}'`);
  }
  if (entry.url && typeof entry.url === "string") {
    try { new URL(entry.url); } catch { errors.push(`Invalid URL: ${entry.url}`); }
  }
  if (entry.category && !VALID_CATEGORIES.includes(entry.category)) errors.push(`Invalid category: ${entry.category}`);
  if (entry.coordinates) {
    const { lat, lng } = entry.coordinates;
    if (typeof lat !== "number" || typeof lng !== "number" || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      errors.push("Invalid coordinates: lat must be -90..90, lng must be -180..180");
    }
  }
  return errors;
}

async function cmdShard() {
  const idx = parseInt(process.env.SHARD_INDEX || "0", 10);
  const totalShards = parseInt(process.env.TOTAL_SHARDS || "8", 10);
  const retryDelay = parseInt(process.env.RETRY_DELAY_MS || "60000", 10);
  const all = readJson("cameras.json", []);
  const size = Math.ceil(all.length / totalShards);
  const start = idx * size, end = Math.min(start + size, all.length);
  const slice = all.slice(start, end);
  console.log(`Shard ${idx}/${totalShards}: cameras ${start}-${end - 1} (${slice.length})`);

  const t0 = Date.now();
  const results = await runWithConcurrency(slice, async (cam) => {
    const r = await checkCamera(cam);
    console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${r.status === "pass" ? "+" : "!"} ${cam.id}: ${r.status}${r.reason ? ` — ${r.reason}` : ` (${r.size}B)`}`);
    return r;
  }, 10);

  const retryIdx = results.map((r, i) => (r.status === "fail" && !String(r.reason).startsWith("Placeholder image") ? i : -1)).filter((i) => i >= 0);
  if (retryIdx.length) {
    console.log(`\nRetrying ${retryIdx.length} failures in ${retryDelay / 1000}s...`);
    await new Promise((r) => setTimeout(r, retryDelay));
    let recovered = 0;
    await runWithConcurrency(retryIdx, async (i) => {
      const again = await checkCamera(slice[i]);
      if (again.status === "pass") { recovered++; results[i] = { ...again, recovered_on_retry: true }; }
    }, 4);
    console.log(`Retry recovered ${recovered} of ${retryIdx.length}`);
  }

  fs.mkdirSync(p(".shard-results"), { recursive: true });
  const data = {
    shard_index: idx, total_shards: totalShards, camera_range: { start, end }, total_cameras: slice.length,
    passed: results.filter((r) => r.status === "pass").length,
    failed: results.filter((r) => r.status === "fail").length,
    duration_seconds: ((Date.now() - t0) / 1000).toFixed(1),
    results,
  };
  writeJson(path.join(".shard-results", `shard-${idx}.json`), data);
  console.log(`\nShard ${idx} complete: ${data.passed} passed, ${data.failed} failed in ${data.duration_seconds}s`);
}

function cmdMerge() {
  const dir = p(".shard-results");
  if (!fs.existsSync(dir)) return console.log("No shard results directory. Nothing to merge.");
  const files = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isFile() && /^shard-.*\.json$/.test(e.name)) files.push(e.name);
    else if (e.isDirectory() && e.name.startsWith("shard-")) {
      const inner = fs.readdirSync(path.join(dir, e.name)).find((f) => /^shard-.*\.json$/.test(f));
      if (inner) files.push(path.join(e.name, inner));
    }
  }
  if (!files.length) return console.log("No shard results found. Nothing to merge.");
  files.sort((a, b) => parseInt(a.match(/\d+/)[0], 10) - parseInt(b.match(/\d+/)[0], 10));

  let totalChecked = 0, totalPassed = 0, totalFailed = 0;
  const results = [];
  for (const f of files) {
    const s = readJson(path.join(".shard-results", f));
    console.log(`  ${f}: ${s.passed} passed, ${s.failed} failed (${s.duration_seconds}s)`);
    totalChecked += s.total_cameras; totalPassed += s.passed; totalFailed += s.failed;
    results.push(...s.results);
  }

  const now = new Date();
  const out = applyNightlyResults({
    cameras: readJson("cameras.json", []),
    log: readJson(".registry-state.json", {}),
    results,
    options: {
      maxFailures: parseInt(process.env.MAX_CONSECUTIVE_FAILURES || "2", 10),
      massGraceFailures: parseInt(process.env.MASS_GRACE_FAILURES || "7", 10),
    },
  });
  const graveyard = pruneGraveyard(addToGraveyard(readJson("removed-cameras.json", emptyGraveyard()), out.removed, now), out.cameras, now);
  const keepIds = new Set([...out.cameras.map((c) => c.id), ...out.removed.map((r) => r.camera.id)]);
  const prunedLog = Object.fromEntries(Object.entries(out.log).filter(([id]) => keepIds.has(id)));

  writeJson("cameras.json", out.cameras);
  writeJson(".registry-state.json", compactState(prunedLog));
  writeJson("removed-cameras.json", graveyard.graveyard);
  fs.rmSync(dir, { recursive: true, force: true });

  const summary = {
    total_checked: totalChecked, passed: totalPassed, failed: totalFailed,
    removed: out.removed.length, held: out.held.length, mass_providers: out.massProviders,
    global_brake: out.globalBrake, remaining: out.cameras.length, graveyard: graveyard.graveyard.entries.length,
    removed_ids: out.removed.map((r) => r.camera.id),
  };
  writeJson(".validation-summary.json", summary);
  console.log("\n=== Merge Summary ===\n" + JSON.stringify(summary, null, 2));
}

async function cmdRecheck() {
  const max = parseInt(process.env.RECHECK_MAX || "6000", 10);
  const conc = parseInt(process.env.RECHECK_CONCURRENCY || "12", 10);
  const cameras = readJson("cameras.json", []);
  const log = readJson(".registry-state.json", {});
  const now = new Date();
  const { graveyard: live, dropped } = pruneGraveyard(readJson("removed-cameras.json", emptyGraveyard()), cameras, now);

  const queue = [...live.entries]
    .sort((a, b) => (Date.parse(a.last_rechecked || 0) || 0) - (Date.parse(b.last_rechecked || 0) || 0))
    .slice(0, max);
  console.log(`Graveyard: ${live.entries.length} cameras (${dropped} dropped). Re-checking ${queue.length}...`);

  const byHost = new Map();
  for (const e of queue) {
    const h = hostOf(e.camera.url, "invalid");
    (byHost.get(h) || byHost.set(h, []).get(h)).push(e);
  }
  const interleaved = [];
  for (let i = 0; interleaved.length < queue.length; i++) {
    for (const arr of byHost.values()) if (arr[i]) interleaved.push(arr[i]);
  }

  const gate = createHostGate(2);
  const t0 = Date.now();
  let done = 0;
  const results = await runWithConcurrency(interleaved, async (e) => {
    const r = await gate(hostOf(e.camera.url, "invalid"), () => checkCamera({ id: e.id, url: e.camera.url }));
    if (++done % 500 === 0) console.log(`  ${done}/${interleaved.length} checked (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
    return r;
  }, conc);

  const out = applyRecheckResults({ cameras, log, graveyard: live, results, now });
  writeJson("cameras.json", out.cameras);
  writeJson(".registry-state.json", compactState(out.log));
  writeJson("removed-cameras.json", out.graveyard);

  const restored_by_provider = {};
  for (const e of out.restored) restored_by_provider[e.provider] = (restored_by_provider[e.provider] || 0) + 1;
  const summary = {
    checked: results.length, restored: out.restored.length, still_failing: results.length - out.restored.length,
    graveyard: out.graveyard.entries.length, registry: out.cameras.length, restored_by_provider,
    seconds: Math.round((Date.now() - t0) / 1000),
  };
  writeJson(".recheck-summary.json", summary);
  console.log("\n=== Re-check Summary ===\n" + JSON.stringify(summary, null, 2));
}

async function cmdValidateUpload() {
  const event = process.env.EVENT_NAME || "push";
  const token = process.env.GITHUB_TOKEN || "";
  const prNum = process.env.PR_NUMBER || "";
  const owner = process.env.REPO_OWNER || "stuchapin909";
  const repo = process.env.REPO_NAME || "Open-Eagle-Eye";
  const MAX_PUSH = 500;
  if (event !== "push" && event !== "pull_request") return console.log(`Nothing to do for ${event}.`);

  const postPRComment = async (body) => {
    if (!token || !prNum) return;
    try {
      await fetch(`https://api.github.com/repos/${owner}/${repo}/issues/${prNum}/comments`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "User-Agent": "registry-bot", "Content-Type": "application/json" },
        body: JSON.stringify({ body }),
      });
    } catch (e) { console.log(`Failed to post comment: ${e.message.substring(0, 100)}`); }
  };

  const allCameras = readJson("cameras.json", []);
  const log = readJson(".registry-state.json", {});
  let changed;
  try {
    const r = await fetch(`https://raw.githubusercontent.com/${owner}/${repo}/master/cameras.json`, {
      headers: { "User-Agent": "registry-bot" }, signal: AbortSignal.timeout(45000),
    });
    const upList = await r.json();
    const upMap = new Map(Array.isArray(upList) ? upList.map((c) => [c.id, c]) : []);
    changed = [];
    for (const c of allCameras) {
      const up = upMap.get(c.id);
      if (!up) changed.push({ entry: c, newUrl: true });
      else if (up.url !== c.url || up.timezone !== c.timezone || up.city !== c.city) changed.push({ entry: c, newUrl: up.url !== c.url });
    }
  } catch (e) {
    console.log(`Failed to fetch upstream baseline: ${e.message}`);
    changed = allCameras.map((entry) => ({ entry, newUrl: false }));
  }

  const capped = changed.length > MAX_PUSH;
  if (capped) {
    console.log(`REJECT: ${changed.length} changed cameras exceeds limit of ${MAX_PUSH}`);
    if (event === "pull_request") {
      await postPRComment(`## Registry Validation\n\n**REJECTED:** ${changed.length} changed cameras exceeds the maximum of ${MAX_PUSH} per PR.\n\nPlease split your submission.`);
      process.exit(1);
    }
  }

  const results = [];
  const rejected = new Set();
  for (let i = 0; i < Math.min(changed.length, MAX_PUSH); i++) {
    const { entry, newUrl } = changed[i];
    const id = entry.id || `entry-${i}`;
    const errs = validateSchema(entry);
    if (errs.length) {
      const details = `Schema: ${errs.join("; ")}`;
      results.push({ id, name: entry.name, status: "reject", details });
      log[id] = { status: "offline", last_checked: new Date().toISOString(), consecutive_failures: 2, last_failure_reason: details };
      rejected.add(entry);
      continue;
    }
    const r = await checkCamera(entry);
    if (r.status === "fail" && !newUrl) {
      results.push({ id, name: entry.name, status: "pass", details: `metadata change accepted; image check failed (${r.reason}) — left to nightly` });
    } else if (r.status === "fail") {
      results.push({ id, name: entry.name, status: "reject", details: r.reason });
      log[id] = { status: "offline", last_checked: r.checked_at, consecutive_failures: 2, last_failure_reason: r.reason };
      rejected.add(entry);
    } else {
      const warn = schemaWarnings(entry);
      results.push({ id, name: entry.name, status: "pass", details: `OK (${r.size} bytes)${warn.length ? `; warning: ${warn.join("; ")}` : ""}` });
      log[id] = { status: "active", last_checked: r.checked_at, consecutive_failures: 0 };
    }
  }

  let removedCount = 0;
  if (event === "push" && !capped && rejected.size > 0) {
    for (let i = allCameras.length - 1; i >= 0; i--) {
      if (rejected.has(allCameras[i])) { allCameras.splice(i, 1); removedCount++; }
    }
    writeJson("cameras.json", allCameras);
  }
  if (results.length) writeJson(".registry-state.json", compactState(log));

  const passed = results.filter((r) => r.status === "pass");
  const failed = results.filter((r) => r.status === "reject");
  const report = [
    "## Registry Validation", "",
    `- **Mode:** ${event}`, `- **Checked:** ${results.length}`, `- **Passed:** ${passed.length}`, `- **Failed:** ${failed.length}`,
    ...(removedCount ? [`- **Removed:** ${removedCount}`] : []), "",
    ...(failed.length ? ["### Failed", "", ...failed.map((r) => `- **${r.name}** (\`${r.id}\`): ${r.details}`), ""] : []),
    ...(passed.length ? ["### Passed", "", ...passed.map((r) => `- **${r.name}** (\`${r.id}\`): ${r.details}`)] : []),
  ].join("\n");
  console.log(`\n${report}`);

  if (event === "pull_request" && results.length) {
    await postPRComment(report);
    if (failed.length) process.exit(1);
  }
}

function cmdCounts() {
  const SOURCES = {
    US: "State DOTs, 511 feeds, and municipal traffic cameras", CA: "Ontario MTO, Alberta 511",
    HK: "Hong Kong Transport Department", ZA: "i-traffic (South Africa)", FI: "Digitraffic weather cameras (Fintraffic)",
    GB: "London TfL JamCams and other UK feeds", NZ: "NZTA nationwide highways", AU: "Queensland DOT and other AU feeds",
    BR: "CET São Paulo urban traffic", JP: "NEXCO East expressways", SG: "Singapore LTA", IE: "TII motorway cams (M50 Dublin)",
  };
  const cameras = readJson("cameras.json", []);
  const byCountry = {}, byCategory = {};
  for (const c of cameras) {
    byCountry[c.country || "??"] = (byCountry[c.country || "??"] || 0) + 1;
    byCategory[c.category || "other"] = (byCategory[c.category || "other"] || 0) + 1;
  }
  const sorted = Object.entries(byCountry).sort((a, b) => b[1] - a[1]);
  const major = sorted.filter(([cc, n]) => n >= 40 && cc !== "??");
  const minor = sorted.filter(([cc, n]) => n < 40 || cc === "??");
  const minorTotal = minor.reduce((s, [, n]) => s + n, 0);
  const rows = [
    "| Country | Count | Sources |", "|---|---|---|",
    ...major.map(([cc, n]) => `| ${cc} | ${n.toLocaleString("en-US")} | ${SOURCES[cc] || "Public / community sources"} |`),
    ...(minorTotal ? [`| other | ${minorTotal.toLocaleString("en-US")} | Smaller sources and incomplete country codes (${minor.map(([c]) => c).slice(0, 20).join(", ")}${minor.length > 20 ? ", …" : ""}) |`] : []),
  ].join("\n");

  writeJson("stats.json", {
    total: cameras.length, countries: sorted.length, categories: Object.keys(byCategory).length,
    by_country: Object.fromEntries(sorted),
    by_category: Object.fromEntries(Object.entries(byCategory).sort((a, b) => b[1] - a[1])),
    generated_at: new Date().toISOString(),
  }, true);

  let readme = fs.readFileSync(p("README.md"), "utf8");
  const totalLine = `~${Math.round(cameras.length / 1000)}k cameras across ${sorted.length} country codes (${cameras.length.toLocaleString("en-US")} in registry at last sync — counts refresh with the nightly validator):`;
  readme = readme.replace(/<!-- TOTAL_LINE_START -->[\s\S]*?<!-- TOTAL_LINE_END -->/, `<!-- TOTAL_LINE_START -->\n${totalLine}\n<!-- TOTAL_LINE_END -->`);
  if (!readme.includes("<!-- COUNTRY_TABLE_START -->")) { console.error("ERROR: COUNTRY_TABLE markers missing in README.md"); process.exit(1); }
  readme = readme.replace(/<!-- COUNTRY_TABLE_START -->[\s\S]*?<!-- COUNTRY_TABLE_END -->/, `<!-- COUNTRY_TABLE_START -->\n${rows}\n<!-- COUNTRY_TABLE_END -->`);
  fs.writeFileSync(p("README.md"), readme);
  console.log(`Updated stats.json & README.md (${cameras.length.toLocaleString("en-US")} cameras, ${sorted.length} countries).`);
}

function cmdManifest() {
  const raw = fs.readFileSync(p("cameras.json"));
  const sha256 = crypto.createHash("sha256").update(raw).digest("hex");
  const cameras = JSON.parse(raw.toString("utf8"));
  if (!Array.isArray(cameras)) { console.error("cameras.json is not an array"); process.exit(1); }
  const repo = process.env.GITHUB_REPOSITORY || "stuchapin909/Open-Eagle-Eye";
  const branch = process.env.GITHUB_REF_NAME || "master";
  const download_url = `https://raw.githubusercontent.com/${repo}/${branch}/cameras.json`;
  const prev = readJson("registry-manifest.json");
  if (prev?.content_sha256 === sha256 && prev?.download_url === download_url) {
    return console.log(`registry-manifest.json already current (sha256=${sha256.slice(0, 12)}…)`);
  }
  writeJson("registry-manifest.json", {
    schema_version: 1, artifact: "cameras.json", content_sha256: sha256, byte_size: raw.length,
    camera_count: cameras.length, generated_at: new Date().toISOString(), download_url,
    download_url_fallback: `https://media.githubusercontent.com/media/${repo}/${branch}/cameras.json`,
  }, true);
  console.log(`Wrote registry-manifest.json: ${cameras.length} cameras, sha256=${sha256.slice(0, 12)}…, ${raw.length} bytes`);
}

const COMMANDS = { shard: cmdShard, merge: cmdMerge, recheck: cmdRecheck, "validate-upload": cmdValidateUpload, counts: cmdCounts, manifest: cmdManifest };

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cmd = COMMANDS[process.argv[2]];
  if (!cmd) { console.error(`Usage: node scripts/registry-ops.mjs <${Object.keys(COMMANDS).join("|")}>`); process.exit(2); }
  Promise.resolve(cmd()).catch((e) => { console.error("Fatal:", e); process.exit(1); });
}
