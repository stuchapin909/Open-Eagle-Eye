#!/usr/bin/env node
import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
const files = readdirSync(srcDir).filter((f) => f.endsWith(".test.js")).sort().map((f) => path.join(srcDir, f));
if (!files.length) { console.error(`No test files found in ${srcDir}`); process.exit(1); }
process.exit(spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit" }).status ?? 1);
