#!/usr/bin/env node
// Runs src/*.test.js with node:test. Lists files explicitly because glob arguments to
// `node --test` need Node 21+, and directory arguments behave differently on 18/20 vs 22+.
import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
const files = readdirSync(srcDir)
  .filter((f) => f.endsWith(".test.js"))
  .sort()
  .map((f) => path.join(srcDir, f));

if (files.length === 0) {
  console.error(`No test files found in ${srcDir}`);
  process.exit(1);
}

const { status } = spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit" });
process.exit(status ?? 1);
