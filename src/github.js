/**
 * github.js — GitHub CLI wrappers for issue creation, auth, and duplicate checks.
 */
import fs from "fs";
import path from "path";
import os from "os";
import crypto from "crypto";
import { execSync } from "child_process";

const GITHUB_REPO = "stuchapin909/Open-Eagle-Eye";

const GH_ERRORS = [
  [(m) => m.includes("not found") && m.includes("gh"), "gh_not_installed", "gh CLI is not installed", "Install: https://cli.github.com/"],
  [(m) => /not authenticated|authentication|auth/.test(m), "not_authenticated", "gh CLI is not authenticated", "Run: gh auth login"],
  [(m) => (m.includes("not found") && m.includes("label")) || m.includes("could not add label"), "label_missing", "GitHub label not found on repo", "Create the label on GitHub first"],
  [(m) => /rate limit|rate-limit|secondary rate/.test(m), "rate_limited", "GitHub API rate limit hit", "Wait a few minutes and retry"],
  [(m) => /timed out|ETIMEDOUT|ECONNREFUSED/.test(m), "network_error", "Network error contacting GitHub", "Check your internet connection"],
  [(m) => /permission|403|Forbidden/.test(m), "permission_denied", "Permission denied — token may lack 'issues' scope", "Run: gh auth refresh -s repo,write:issues"],
];

export function ghIssueCreate(title, body, label) {
  const tmpFile = path.join(os.tmpdir(), `oee-${crypto.randomBytes(4).toString("hex")}.md`);
  fs.writeFileSync(tmpFile, body, "utf8");
  try {
    return execSync(
      `gh issue create --repo ${GITHUB_REPO} --title ${JSON.stringify(title)} --body-file ${JSON.stringify(tmpFile)} --label ${JSON.stringify(label)}`,
      { encoding: "utf8", timeout: 30000 }
    ).trim();
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
}

export function classifyGhError(err) {
  const msg = err.stderr?.toString() || err.message || "";
  const hit = GH_ERRORS.find(([match]) => match(msg));
  return hit ? { type: hit[1], message: hit[2], fix: hit[3] } : { type: "unknown", message: msg.substring(0, 300), fix: "Check gh CLI configuration" };
}

export function checkGhAuth() {
  try {
    execSync("gh auth status", { stdio: "pipe", timeout: 5000 });
    return { ok: true };
  } catch (e) {
    return { ok: false, ...classifyGhError(e) };
  }
}

export function checkDuplicateUrls(cameraUrls) {
  try {
    const out = execSync(
      `gh issue list --repo ${GITHUB_REPO} --label webcam-submission --state open --json number,body,title --limit 50`,
      { encoding: "utf8", timeout: 15000 }
    );
    const duplicates = [];
    for (const issue of JSON.parse(out)) {
      for (const url of cameraUrls) {
        if ((issue.body || "").includes(url)) {
          duplicates.push({ url, issue_number: issue.number, issue_title: issue.title });
        }
      }
    }
    return duplicates;
  } catch {
    return [];
  }
}
