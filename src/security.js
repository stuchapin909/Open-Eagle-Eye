/**
 * security.js — SSRF/IP checks, DNS pinning, image detection, headers, and unified safe HTTP/MJPEG fetch.
 */
import dns from "dns/promises";
import http from "http";
import https from "https";
import zlib from "zlib";

const BLOCKED_HOSTNAMES = [
  "metadata.google.internal", "metadata.goog", "169.254.169.254",
  "metadata.amazonaws.com", "100.100.100.200", "fd00:ec2::254",
];

export const VALID_CATEGORIES = [
  "city", "park", "highway", "airport", "port", "weather", "nature", "landmark", "other",
  "beach", "volcano", "wildlife", "aurora", "ferry", "dam", "stadium", "construction", "ski_resort", "traffic",
];

const HUMAN_HEADERS = {
  "User-Agent": "Mozilla/5.0 (compatible; OpenEagleEye/8.2; +https://github.com/stuchapin909/Open-Eagle-Eye) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36",
  Accept: "image/jpeg,image/png,image/*;q=0.5,*/*;q=0.1",
  "Accept-Language": "en-US,en;q=0.9",
  "Cache-Control": "no-cache",
  Pragma: "no-cache",
  "Sec-Fetch-Dest": "image",
  "Sec-Fetch-Mode": "no-cors",
  "Sec-Fetch-Site": "cross-site",
};

const DOMAIN_HEADERS = {
  "webcams.transport.nsw.gov.au": { Referer: "https://www.livetraffic.com/traffic-cameras" },
};

export function isPrivateIP(ip) {
  if (!ip) return true;
  const clean = ip.replace(/^\[|\]$/g, "").toLowerCase();
  const v4 = clean.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [, a, b, , d] = v4.map(Number);
    return (
      a === 10 || a === 127 || a === 0 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 198 && b === 18) ||
      (a === 192 && b === 0 && d <= 2)
    );
  }
  if (clean === "::1" || clean === "::" || /^(fc|fd|fe80)/.test(clean)) return true;
  if (clean.startsWith("::ffff:")) {
    const mapped = clean.slice(7);
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(mapped)) return isPrivateIP(mapped);
    const hex = mapped.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (!hex) return true;
    const [hi, lo] = [parseInt(hex[1], 16), parseInt(hex[2], 16)];
    return isPrivateIP(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`);
  }
  return false;
}

export async function isSafeUrl(urlStr) {
  let url;
  try { url = new URL(urlStr); } catch { return { safe: false, reason: "Invalid URL" }; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { safe: false, reason: `Blocked protocol: ${url.protocol}` };
  const host = url.hostname.toLowerCase();
  if (host === "localhost" || host === "localhost.localdomain") return { safe: false, reason: "Blocked: localhost" };
  if (BLOCKED_HOSTNAMES.some((h) => host === h || host.endsWith("." + h))) return { safe: false, reason: "Blocked: cloud metadata endpoint" };
  try {
    const raw = host.replace(/^\[|\]$/g, "");
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(raw) || raw.includes(":")) {
      return isPrivateIP(raw) ? { safe: false, reason: `Blocked: private/reserved IP ${host}` } : { safe: true, resolvedIPs: [raw] };
    }
    const addrs = [...(await dns.resolve4(host).catch(() => [])), ...(await dns.resolve6(host).catch(() => []))];
    if (addrs.length === 0) return { safe: false, reason: `Cannot resolve: ${host}` };
    const bad = addrs.find(isPrivateIP);
    return bad ? { safe: false, reason: `Blocked: ${host} resolves to private IP ${bad}` } : { safe: true, resolvedIPs: addrs };
  } catch (e) {
    return { safe: false, reason: `DNS error: ${e.message.substring(0, 80)}` };
  }
}

export function buildPinnedLookup(resolvedIPs = []) {
  if (!resolvedIPs.length) return undefined;
  return (_hostname, opts, cb) => {
    if (typeof opts === "function") [opts, cb] = [{}, opts];
    const fam = opts?.family || 0;
    const list = fam === 4 ? resolvedIPs.filter((a) => !a.includes(":")) : fam === 6 ? resolvedIPs.filter((a) => a.includes(":")) : resolvedIPs;
    if (!list.length) return cb?.(new Error(`No pinned IP found for family ${fam}`));
    if (opts?.all) return cb(null, list.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })));
    cb(null, list[0], list[0].includes(":") ? 6 : 4);
  };
}

export function getHeadersForUrl(urlStr) {
  try { return { ...HUMAN_HEADERS, ...(DOMAIN_HEADERS[new URL(urlStr).hostname] || {}) }; } catch { return { ...HUMAN_HEADERS }; }
}

export function detectImageType(buf) {
  if (buf.length < 4) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  return null;
}

export function normalizeAuth(auth) {
  if (!auth || typeof auth !== "object") return false;
  const keyRequired = !!(auth.key_required || (auth.required === true && (auth.provider || auth.config_key || auth.key_names)));
  if (!keyRequired) return false;
  const out = { key_required: true, provider: auth.provider || null, signup_url: auth.signup_url || null };
  for (const k of ["key_type", "key_names", "config_key", "note"]) if (auth[k]) out[k] = auth[k];
  return out;
}

export function resolveRedirectUrl(currentUrl, locationHeader) {
  if (!locationHeader || typeof locationHeader !== "string") return null;
  try { return new URL(locationHeader, currentUrl).toString(); } catch { return null; }
}

export async function validateRedirectTarget(currentUrl, locationHeader, { allowInsecureHttp = true } = {}) {
  const next = resolveRedirectUrl(currentUrl, locationHeader);
  if (!next) return { safe: false, reason: "Invalid redirect Location", url: null };
  if (!allowInsecureHttp && new URL(next).protocol === "http:") return { safe: false, reason: "Blocked: plain HTTP disabled", url: next };
  const safety = await isSafeUrl(next);
  return safety.safe
    ? { safe: true, url: next, resolvedIPs: safety.resolvedIPs || [], lookup: buildPinnedLookup(safety.resolvedIPs || []) }
    : { safe: false, reason: safety.reason, url: next };
}

function readMjpegFrame(res, ct, onDone) {
  const boundary = (ct.match(/boundary=([^\s;]+)/) || [])[1];
  const boundaryBuf = boundary ? Buffer.from(`--${boundary}`) : null;
  const SOI = Buffer.from([0xff, 0xd8, 0xff]);
  const EOI = Buffer.from([0xff, 0xd9]);
  let buf = Buffer.alloc(0);
  let started = false;

  res.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    if (!started) {
      const start = buf.indexOf(SOI);
      if (start >= 0) { started = true; buf = buf.subarray(start); }
      else if (buf.length > 100000) return onDone(null);
      else return;
    }
    const end = buf.indexOf(EOI, 2);
    if (end >= 0) return onDone(buf.subarray(0, end + 2));
    if (boundaryBuf) {
      const bIdx = buf.indexOf(boundaryBuf, 10);
      if (bIdx > 0) return onDone(buf.subarray(0, bIdx));
    }
    if (buf.length > 2 * 1024 * 1024) onDone(null);
  });
  res.on("end", () => {
    const end = started ? buf.indexOf(EOI, 2) : -1;
    onDone(end >= 0 ? buf.subarray(0, end + 2) : null);
  });
  res.on("error", () => onDone(null));
}

function singleHopGet(urlStr, { headers, timeout, maxContentLength, lookup, allowMjpeg }) {
  return new Promise((resolve) => {
    const mod = urlStr.startsWith("https:") ? https : http;
    const agent = new mod.Agent({ ...(lookup && { lookup }), keepAlive: false });
    let settled = false;
    const done = (res, val) => {
      if (settled) return;
      settled = true;
      res?.destroy();
      agent.destroy();
      resolve(val);
    };
    const req = mod.get(urlStr, { headers: { ...headers, Connection: "close" }, timeout, agent }, (res) => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400) return done(res, { redirect: res.headers.location, status });
      if (status < 200 || status >= 300) return done(res, { ok: false, error: `HTTP ${status}`, status });

      const ct = res.headers["content-type"] || "";
      if (allowMjpeg && (ct.includes("multipart/x-mixed-replace") || ct.includes("multipart/mixed"))) {
        return readMjpegFrame(res, ct, (frame) =>
          done(res, frame
            ? { ok: true, status, headers: { ...res.headers, "content-type": "image/jpeg" }, data: frame, mjpeg: true }
            : { ok: false, error: "MJPEG stream: could not extract a valid frame", status })
        );
      }

      const len = parseInt(res.headers["content-length"] || "0", 10);
      if (len > maxContentLength) return done(res, { ok: false, error: `Response too large (${len} bytes)`, status });

      const enc = (res.headers["content-encoding"] || "").toLowerCase();
      const stream = enc === "gzip" ? res.pipe(zlib.createGunzip()) : enc === "deflate" ? res.pipe(zlib.createInflate()) : res;
      const chunks = [];
      let size = 0;
      stream.on("data", (chunk) => {
        size += chunk.length;
        if (size > maxContentLength) return done(res, { ok: false, error: `Response too large (> ${maxContentLength} bytes)`, status });
        chunks.push(chunk);
      });
      stream.on("end", () => done(null, { ok: true, status, headers: res.headers, data: Buffer.concat(chunks) }));
      stream.on("error", (e) => done(res, { ok: false, error: e.message.substring(0, 200), status }));
    });
    req.on("timeout", () => { req.destroy(); done(null, { ok: false, error: `timeout of ${timeout}ms exceeded`, status: 0 }); });
    req.on("error", (e) => done(null, { ok: false, error: e.message.substring(0, 200), status: 0 }));
  });
}

export async function safeHttpGet(urlStr, options = {}) {
  const {
    headers = getHeadersForUrl(urlStr),
    timeout = 10000,
    maxContentLength = 5 * 1024 * 1024,
    maxRedirects = 1,
    allowInsecureHttp = true,
    allowMjpeg = false,
  } = options;

  let currentUrl = urlStr;
  let hopHeaders = headers;
  const redirects = [];

  for (let hop = 0; hop <= maxRedirects; hop++) {
    try {
      if (!allowInsecureHttp && new URL(currentUrl).protocol === "http:") {
        return { ok: false, error: hop === 0 ? "Blocked: plain HTTP disabled" : "Redirect blocked: plain HTTP disabled", status: 0, redirects };
      }
    } catch {
      return { ok: false, error: "Invalid URL", status: 0, redirects };
    }
    const safety = await isSafeUrl(currentUrl);
    if (!safety.safe) {
      return { ok: false, error: hop === 0 ? safety.reason : `Redirect blocked: ${safety.reason}`, status: 0, redirects };
    }

    const r = await singleHopGet(currentUrl, {
      headers: hopHeaders,
      timeout,
      maxContentLength,
      lookup: buildPinnedLookup(safety.resolvedIPs || []),
      allowMjpeg,
    });
    if ("redirect" in r) {
      const next = resolveRedirectUrl(currentUrl, r.redirect);
      if (!next) return { ok: false, error: "Redirect without valid Location", status: r.status, redirects };
      if (hop >= maxRedirects) return { ok: false, error: `Too many redirects (max ${maxRedirects})`, status: r.status, redirects };
      if (new URL(next).origin !== new URL(currentUrl).origin) hopHeaders = getHeadersForUrl(next);
      redirects.push({ from: currentUrl, to: next, status: r.status });
      currentUrl = next;
      continue;
    }
    return r.ok ? { ...r, finalUrl: currentUrl, redirects, resolvedIPs: safety.resolvedIPs || [] } : { ...r, redirects };
  }
  return { ok: false, error: "Redirect loop limit exceeded", status: 0, redirects };
}
