#!/usr/bin/env node
/**
 * Open Eagle Eye — Bootstrap: syncs cameras.json (sha256-verified via manifest) and starts MCP server.
 */
import fs from "fs";
import path from "path";
import os from "os";
import crypto from "crypto";
import { fileURLToPath } from "url";
import { startServer } from "./server.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8")).version;
const CACHE_DIR = path.join(os.homedir(), ".openeagleeye");
const GITHUB_RAW = process.env.OPENEAGLEEYE_RAW_BASE || "https://raw.githubusercontent.com/stuchapin909/Open-Eagle-Eye/master";
const UA = `openeagleeye-bootstrap/${VERSION} (+https://github.com/stuchapin909/Open-Eagle-Eye)`;

fs.mkdirSync(CACHE_DIR, { recursive: true });
const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

async function fetchBuf(url, timeout = 30000) {
  const r = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(timeout) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}

async function loadManifest() {
  try {
    return JSON.parse((await fetchBuf(`${GITHUB_RAW}/registry-manifest.json`, 15000)).toString("utf8"));
  } catch (netErr) {
    for (const p of [path.join(CACHE_DIR, "registry-manifest.json"), path.join(__dirname, "registry-manifest.json")]) {
      if (fs.existsSync(p)) try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch {}
    }
    throw netErr;
  }
}

async function syncCameras(localPath) {
  let manifest;
  try { manifest = await loadManifest(); } catch (e) { return { status: "manifest_failed", error: e.message }; }

  if (fs.existsSync(localPath)) {
    try {
      const existing = fs.readFileSync(localPath);
      if (sha256(existing) === manifest.content_sha256) {
        return { status: "cache_hit", manifest, data: JSON.parse(existing.toString("utf8")) };
      }
    } catch {}
  }

  const errors = [];
  for (const url of [manifest.download_url, manifest.download_url_fallback].filter(Boolean)) {
    try {
      const buf = await fetchBuf(url, 60000);
      const hash = sha256(buf);
      if (hash !== manifest.content_sha256) {
        errors.push(`sha256 mismatch for ${url}: got ${hash.slice(0, 12)}… want ${manifest.content_sha256.slice(0, 12)}…`);
        continue;
      }
      const data = JSON.parse(buf.toString("utf8"));
      if (!Array.isArray(data) || data.length === 0) {
        errors.push(`${url}: downloaded cameras.json empty or not an array`);
        continue;
      }
      fs.writeFileSync(`${localPath}.tmp`, buf);
      fs.renameSync(`${localPath}.tmp`, localPath);
      fs.writeFileSync(path.join(CACHE_DIR, "registry-manifest.json"), JSON.stringify(manifest, null, 2));
      return { status: "updated", manifest, data };
    } catch (e) {
      errors.push(`${url}: ${e.message}`);
    }
  }
  return { status: "fetch_failed", error: errors.join("; ") || "no download URLs in manifest", manifest };
}

async function bootstrap() {
  console.error("[bootstrap] Syncing camera registry (manifest + checksum)...");
  const camerasCache = path.join(CACHE_DIR, "cameras.json");
  const result = await syncCameras(camerasCache);
  let cameras = result.data;

  if (result.status === "cache_hit") {
    console.error(`  [=] cameras.json — cache valid (sha256 ${result.manifest.content_sha256.slice(0, 12)}…)`);
  } else if (result.status === "updated") {
    console.error(`  [+] cameras.json — updated (${cameras.length.toLocaleString()} cameras, verified sha256)`);
  } else {
    if (!fs.existsSync(camerasCache)) {
      console.error(`  [!] Registry sync failed: ${result.error || result.status}\n  [!] Cannot start: no camera data available.`);
      process.exit(1);
    }
    console.error(`  [=] cameras.json — using cached (sync failed: ${result.error || result.status})`);
  }

  try {
    if (!cameras) cameras = JSON.parse(fs.readFileSync(camerasCache, "utf8"));
    if (!Array.isArray(cameras) || cameras.length === 0) throw new Error("empty");
    console.error(`  [i] ${cameras.length.toLocaleString()} cameras available`);
  } catch {
    console.error(`  [!] cameras.json is empty or corrupt. Delete ${camerasCache} and restart to re-fetch.`);
    process.exit(1);
  }

  try {
    fs.writeFileSync(path.join(CACHE_DIR, ".registry-state.json"), await fetchBuf(`${GITHUB_RAW}/.registry-state.json`, 15000));
    console.error("  [+] .registry-state.json — updated");
  } catch {
    console.error("  [-] .registry-state.json — skipped");
  }

  console.error("[bootstrap] Starting server...");
  await startServer(cameras);
}

await bootstrap();
