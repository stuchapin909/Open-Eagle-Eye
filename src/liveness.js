/**
 * liveness.js — the single "is this camera live?" check used by the nightly
 * validator (validate-shard.js) and the weekly re-check of removed cameras
 * (recheck-removed.js), so both always apply the same rules.
 *
 * A camera passes when its URL returns a JPEG or PNG of at least 1 KB that is
 * not a known "no image" placeholder.
 */
import crypto from "crypto";
import { detectImageType, safeHttpGet } from "./security.js";

export const ALLOWED_CONTENT_TYPES = ["image/jpeg", "image/png"];
export const MIN_IMAGE_SIZE = 1024;
export const FETCH_TIMEOUT = 12000;

// Proven validator User-Agent for liveness checks (do not change without a dry run).
export const FETCH_HEADERS = {
  "User-Agent": "open-public-cam-validator",
  Accept: "image/jpeg,image/png,image/*;q=0.8,*/*;q=0.1",
  "Cache-Control": "no-cache",
};

/**
 * SHA-256 of images that platforms return instead of a camera frame.
 * Served with HTTP 200 + image/png, so size/type checks alone accept them.
 */
export const KNOWN_PLACEHOLDER_SHA256 = new Map([
  [
    "e608c39b77e5480ce13682b571638e4246ff519dd6c79402c393db5e273aab19",
    "511-platform 'no image' PNG (15,136 bytes; /map/Cctv/ sites such as fl511, 511pa, az511, drivenc)",
  ],
]);

export function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

/**
 * Classify a fetched response body. Pure function (no network) so it is unit-testable.
 * @returns {{ok: true, size: number} | {ok: false, reason: string}}
 */
export function classifyImage(contentType, data) {
  let ct = contentType || "";
  let isImage = ALLOWED_CONTENT_TYPES.some((t) => ct.includes(t));
  if (!isImage) {
    const detected = detectImageType(data);
    if (detected) {
      isImage = true;
      ct = detected;
    }
  }
  if (!isImage) return { ok: false, reason: `Rejected content-type: ${ct}` };
  if (data.length < MIN_IMAGE_SIZE) return { ok: false, reason: `Image too small (${data.length} bytes)` };
  const placeholder = KNOWN_PLACEHOLDER_SHA256.get(sha256Hex(data));
  if (placeholder) return { ok: false, reason: `Placeholder image: ${placeholder}` };
  return { ok: true, size: data.length };
}

/**
 * Fetch a camera URL and classify it. Never throws.
 * @returns {Promise<{id, status: "pass"|"fail", size?, reason?, checked_at}>}
 */
export async function checkCamera(cam, { timeout = FETCH_TIMEOUT, httpGet = safeHttpGet } = {}) {
  const checked_at = new Date().toISOString();
  try {
    const fetched = await httpGet(cam.url, {
      timeout,
      headers: FETCH_HEADERS,
      maxContentLength: 5 * 1024 * 1024,
      maxRedirects: 1,
    });
    if (!fetched.ok) {
      return { id: cam.id, status: "fail", reason: `Security/HTTP: ${fetched.error}`, checked_at };
    }
    const verdict = classifyImage(fetched.headers?.["content-type"], fetched.data);
    if (!verdict.ok) return { id: cam.id, status: "fail", reason: verdict.reason, checked_at };
    return { id: cam.id, status: "pass", size: verdict.size, checked_at };
  } catch (e) {
    return {
      id: cam.id,
      status: "fail",
      reason: `HTTP ${e.response?.status || 0} — ${String(e.message || e).substring(0, 80)}`,
      checked_at,
    };
  }
}

/** Run fn over items with at most `max` in flight; preserves order. */
export async function runWithConcurrency(items, fn, max) {
  const results = new Array(items.length);
  let index = 0;
  async function worker() {
    while (index < items.length) {
      const i = index++;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(max, items.length) }, () => worker()));
  return results;
}
