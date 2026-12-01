#!/usr/bin/env node
/**
 * validate-new-entries.js — Pre-merge offline audit for camera registry entries.
 * Usage: node scripts/validate-new-entries.js [--source "Name" --expected-count N] [--ids a,b]
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { validateSchema } from "./registry-ops.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const COUNTRY_BOUNDS = {
  US: [24.5, 49.4, -125, -66.9], CA: [41.7, 83.1, -141, -52.6], GB: [49.9, 60.9, -8.2, 2], UK: [49.9, 60.9, -8.2, 2],
  AU: [-44, -10, 113, 154], NZ: [-47.3, -34.3, 166.4, 178.6], JP: [30, 45.6, 129.3, 145.9], SG: [1.1, 1.5, 103.6, 104.1],
  HK: [22.1, 22.6, 113.8, 114.4], IE: [51.4, 55.4, -10.6, -5.9], FI: [59.7, 70.1, 19.1, 31.6], BR: [-33.8, 5.3, -73.7, -34.7],
  DE: [47.3, 55.1, 5.9, 15], FR: [42.3, 51.1, -5.2, 8.2], SE: [55.1, 69.1, 10.9, 24.2], DK: [54.5, 57.8, 7.8, 15.2],
  NO: [57.8, 71.2, 4.7, 31], AT: [46.4, 49, 9.5, 17.2], CH: [45.8, 47.8, 5.9, 10.5], NL: [50.7, 53.6, 3.3, 7.2],
  PL: [49, 54.9, 14.1, 24.1], CZ: [48.5, 51.1, 11.9, 18.9],
};

const errors = [], warnings = [];
const err = (msg, id) => errors.push({ id, msg });
const warn = (msg, id) => warnings.push({ id, msg });

function checkEntry(e, i) {
  const id = e.id || `entry-${i}`;
  for (const m of validateSchema(e)) err(m, id);
  for (const [k, t] of [["id", "string"], ["category", "string"], ["country", "string"], ["city", "string"], ["coordinates", "object"], ["verified", "boolean"]]) {
    if (!(k in e)) err(`Missing required field: ${k}`, id);
    else if (typeof e[k] !== t) err(`Field '${k}' should be ${t}, got ${typeof e[k]}`, id);
  }
  const a = e.auth;
  const validAuthObj = a && typeof a === "object" && !Array.isArray(a) && Object.keys(a).length > 0 && typeof a.key_required === "boolean" && !("required" in a);
  if (!("auth" in e)) err("Missing required field: auth", id);
  else if (typeof a !== "boolean" && !validAuthObj) err("Field 'auth' must be boolean or object with boolean key_required", id);

  if (e.url && !/^https?:\/\//.test(e.url)) err(`URL must use http or https: ${e.url}`, id);
  if (e.timezone && !e.timezone.includes("/")) warn(`Suspicious timezone format: ${e.timezone}`, id);
  if (e.country && !/^[A-Z]{2}$/.test(e.country)) err(`Invalid country code: ${e.country}`, id);

  if (e.coordinates?.lat && e.coordinates?.lng) {
    const b = COUNTRY_BOUNDS[e.country];
    if (!b) warn(`No coordinate bounds defined for country ${e.country}`, id);
    else if (e.coordinates.lat < b[0] || e.coordinates.lat > b[1] || e.coordinates.lng < b[2] || e.coordinates.lng > b[3]) {
      err(`Coordinates (${e.coordinates.lat}, ${e.coordinates.lng}) outside bounds for ${e.country}`, id);
    }
  }
}

function checkUrlPatterns(entries) {
  const byHost = new Map();
  for (const e of entries) {
    try {
      const u = new URL(e.url);
      const last = u.pathname.split("/").pop() || "";
      const ext = last.includes(".") ? last.split(".").pop().toLowerCase() : "none";
      (byHost.get(u.hostname) || byHost.set(u.hostname, []).get(u.hostname)).push({ id: e.id, ext, proto: u.protocol });
    } catch {}
  }
  for (const [host, group] of byHost) {
    if (group.length < 3) continue;
    const extCounts = {};
    for (const g of group) extCounts[g.ext] = (extCounts[g.ext] || 0) + 1;
    const exts = Object.keys(extCounts);
    if (exts.length > 1) {
      const dom = exts.reduce((a, b) => (extCounts[a] > extCounts[b] ? a : b));
      for (const g of group) if (g.ext !== dom) warn(`URL extension outlier on ${host}: dominant '.${dom}', got '.${g.ext}'`, g.id);
    }
    const protos = new Set(group.map((g) => g.proto));
    if (protos.has("https:") && protos.has("http:")) {
      for (const g of group) if (g.proto === "http:") warn(`HTTP on ${host} while other entries use HTTPS`, g.id);
    }
  }
}

const args = process.argv.slice(2);
const arg = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null);
const expected = arg("--expected-count") ? parseInt(arg("--expected-count"), 10) : null;
const subset = arg("--ids") ? new Set(arg("--ids").split(",")) : null;
const all = JSON.parse(fs.readFileSync(path.join(root, "cameras.json"), "utf8"));
const entries = subset ? all.filter((c) => subset.has(c.id)) : all;

entries.forEach(checkEntry);
checkUrlPatterns(entries);
const seen = new Map();
for (const e of entries) {
  const n = (seen.get(e.id) || 0) + 1;
  seen.set(e.id, n);
  if (n > 1) err(`Duplicate ID: ${e.id} (appears ${n} times)`, e.id);
}
if (expected && entries.length !== expected) {
  warn(`Source count mismatch: ${entries.length} committed vs ${expected} expected (${((Math.abs(entries.length - expected) / expected) * 100).toFixed(1)}%)`, "source");
}

console.log(`Checked: ${entries.length} | Errors: ${errors.length} | Warnings: ${warnings.length}`);
for (const x of errors.slice(0, 20)) console.log(`  ERR  [${x.id}] ${x.msg}`);
for (const x of warnings.slice(0, 20)) console.log(`  WARN [${x.id}] ${x.msg}`);
if (errors.length) process.exit(1);
