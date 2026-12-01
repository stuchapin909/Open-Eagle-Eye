import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  applyNightlyResults,
  addToGraveyard,
  pruneGraveyard,
  applyRecheckResults,
  emptyGraveyard,
  providerKey,
} from "./registry-maintenance.js";
import { classifyImage, KNOWN_PLACEHOLDER_SHA256, sha256Hex } from "./liveness.js";

function cams(prefix, n, host = `${prefix}.example.org`) {
  return Array.from({ length: n }, (_, i) => ({ id: `${prefix}-${i}`, url: `https://${host}/cam/${i}.jpg` }));
}
const fail = (id) => ({ id, status: "fail", reason: "HTTP 403", checked_at: "2026-12-01T03:00:00Z" });
const pass = (id) => ({ id, status: "pass", checked_at: "2026-12-01T03:00:00Z" });
const failedOnce = (list) => Object.fromEntries(list.map((c) => [c.id, { consecutive_failures: 1 }]));

describe("providerKey", () => {
  test("prefers source_id, then host, and splits shared CARS host by agency", () => {
    assert.equal(providerKey({ source_id: "us-oregon-odot", url: "https://x.org/a" }), "us-oregon-odot");
    assert.equal(providerKey({ url: "https://TripCheck.com/a.jpg" }), "tripcheck.com");
    assert.equal(providerKey({ url: "https://public.carsprogram.org/cameras/MN/C1" }), "public.carsprogram.org/MN");
    assert.equal(providerKey({ url: "not a url" }), "unknown");
  });
});

describe("applyNightlyResults — normal removals", () => {
  test("removes a few cameras after 2 consecutive failures; first failure is only suspect", () => {
    const registry = [...cams("a", 100), ...cams("b", 100)];
    const log = failedOnce([registry[0], registry[1]]);
    const results = [fail("a-0"), fail("a-1"), fail("a-2"), pass("a-3")];
    const out = applyNightlyResults({ cameras: registry, log, results });
    assert.deepEqual(out.removed.map((r) => r.camera.id).sort(), ["a-0", "a-1"]);
    assert.equal(out.cameras.length, 198);
    assert.equal(out.log["a-2"].status, "suspect");
    assert.equal(out.log["a-3"].status, "active");
    assert.equal(out.log["a-3"].consecutive_failures, 0);
    assert.equal(out.held.length, 0);
    assert.equal(out.globalBrake, false);
  });

  test("does not mutate inputs", () => {
    const registry = cams("a", 10);
    const log = failedOnce([registry[0]]);
    const snapshot = JSON.stringify({ registry, log });
    applyNightlyResults({ cameras: registry, log, results: [fail("a-0")] });
    assert.equal(JSON.stringify({ registry, log }), snapshot);
  });
});

describe("applyNightlyResults — safety brake", () => {
  test("provider-wide failure is held, not removed (the July 'all of Oregon' case)", () => {
    const oregon = cams("or", 1120);
    const others = cams("x", 5000);
    const registry = [...oregon, ...others];
    const out = applyNightlyResults({ cameras: registry, log: failedOnce(oregon), results: oregon.map((c) => fail(c.id)) });
    assert.equal(out.removed.length, 0);
    assert.equal(out.held.length, 1120);
    assert.equal(out.cameras.length, registry.length);
    assert.equal(out.massProviders[0].provider, "or.example.org");
    assert.equal(out.log["or-5"].status, "held");
  });

  test("held cameras are removed after 7 consecutive failed nights", () => {
    const oregon = cams("or", 200);
    const registry = [...oregon, ...cams("x", 5000)];
    const log = Object.fromEntries(oregon.map((c) => [c.id, { consecutive_failures: 6 }]));
    const out = applyNightlyResults({ cameras: registry, log, results: oregon.map((c) => fail(c.id)) });
    assert.equal(out.removed.length, 200);
    assert.equal(out.held.length, 0);
  });

  test("a single shared host is split by agency, so one state's outage doesn't brake another", () => {
    const mn = cams("mn", 1000, "public.carsprogram.org/cameras/MN");
    const ny = cams("ny", 100, "public.carsprogram.org/cameras/NYSDOT");
    const registry = [...mn, ...ny, ...cams("x", 30000)];
    const failing = mn.slice(0, 400);
    const out = applyNightlyResults({
      cameras: registry,
      log: { ...failedOnce(failing), ...failedOnce([ny[0]]) },
      results: [...failing.map((c) => fail(c.id)), fail("ny-0")],
    });
    assert.equal(out.held.length, 400);
    assert.deepEqual(out.removed.map((r) => r.camera.id), ["ny-0"]);
  });

  test("small scattered failures under the threshold still remove normally", () => {
    const registry = cams("a", 1000);
    const failing = registry.slice(0, 25); // not more than max(25, 10%)
    const out = applyNightlyResults({ cameras: registry, log: failedOnce(failing), results: failing.map((c) => fail(c.id)) });
    assert.equal(out.removed.length, 25);
    assert.equal(out.held.length, 0);
  });

  test("global brake when more than 3% of the whole registry is due at once", () => {
    // 40 providers × 30 cameras; 20 fail in each (below each provider's own threshold of 25) = 800/1200 due
    const registry = [];
    const failing = [];
    for (let p = 0; p < 40; p++) {
      const list = cams(`p${p}`, 30);
      registry.push(...list);
      failing.push(...list.slice(0, 20));
    }
    const out = applyNightlyResults({ cameras: registry, log: failedOnce(failing), results: failing.map((c) => fail(c.id)) });
    assert.equal(out.globalBrake, true);
    assert.equal(out.removed.length, 0);
    assert.equal(out.held.length, 800);
  });
});

describe("graveyard", () => {
  const now = new Date("2026-12-01T00:00:00Z");

  test("removed cameras are kept with metadata, newest entry wins", () => {
    let g = addToGraveyard(emptyGraveyard(), [{ camera: { id: "a", url: "https://h/a" }, reason: "403" }], now);
    g = addToGraveyard(g, [{ camera: { id: "a", url: "https://h/a2" }, reason: "404" }], now);
    assert.equal(g.entries.length, 1);
    assert.equal(g.entries[0].camera.url, "https://h/a2");
    assert.equal(g.entries[0].reason, "404");
    assert.equal(g.entries[0].recheck_failures, 0);
  });

  test("prune drops entries back in the registry (by id or url) and entries older than a year", () => {
    const g = {
      schema_version: 1,
      entries: [
        { id: "back-by-id", removed_at: "2026-11-01T00:00:00Z", camera: { url: "https://h/1" } },
        { id: "back-by-url", removed_at: "2026-11-01T00:00:00Z", camera: { url: "https://h/live" } },
        { id: "ancient", removed_at: "2025-06-01T00:00:00Z", camera: { url: "https://h/3" } },
        { id: "keep", removed_at: "2026-11-01T00:00:00Z", camera: { url: "https://h/4" } },
      ],
    };
    const registry = [{ id: "back-by-id", url: "https://h/other" }, { id: "z", url: "https://h/live" }];
    const { graveyard, dropped } = pruneGraveyard(g, registry, now);
    assert.deepEqual(graveyard.entries.map((e) => e.id), ["keep"]);
    assert.equal(dropped, 3);
  });

  test("re-check restores passing cameras with a clean state and counts failures for the rest", () => {
    const g = addToGraveyard(
      emptyGraveyard(),
      [
        { camera: { id: "ok", url: "https://h/ok" }, reason: "403" },
        { camera: { id: "dead", url: "https://h/dead" }, reason: "404" },
        { camera: { id: "unchecked", url: "https://h/u" }, reason: "404" },
      ],
      now
    );
    const out = applyRecheckResults({
      cameras: [{ id: "live", url: "https://h/live" }],
      log: {},
      graveyard: g,
      results: [pass("ok"), fail("dead")],
      now,
    });
    assert.deepEqual(out.cameras.map((c) => c.id), ["live", "ok"]);
    assert.equal(out.log.ok.status, "active");
    assert.equal(out.log.ok.consecutive_failures, 0);
    assert.deepEqual(out.restored.map((e) => e.id), ["ok"]);
    const dead = out.graveyard.entries.find((e) => e.id === "dead");
    assert.equal(dead.recheck_failures, 1);
    assert.equal(dead.last_reason, "HTTP 403");
    assert.ok(out.graveyard.entries.find((e) => e.id === "unchecked"));
  });

  test("re-check never creates a duplicate URL", () => {
    const g = addToGraveyard(emptyGraveyard(), [{ camera: { id: "old-id", url: "https://h/same" }, reason: "x" }], now);
    const out = applyRecheckResults({
      cameras: [{ id: "new-id", url: "https://h/same" }],
      log: {},
      graveyard: g,
      results: [pass("old-id")],
      now,
    });
    assert.equal(out.cameras.length, 1);
    assert.equal(out.restored.length, 0);
  });
});

describe("liveness.classifyImage", () => {
  const jpeg = (n) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(n)]);

  test("accepts a real-size JPEG", () => {
    assert.deepEqual(classifyImage("image/jpeg", jpeg(5000)), { ok: true, size: 5004 });
  });

  test("rejects HTML, tiny images, and known placeholders", () => {
    assert.equal(classifyImage("text/html", Buffer.from("<html>")).ok, false);
    assert.match(classifyImage("image/jpeg", jpeg(100)).reason, /too small/);
    const fake = jpeg(3000);
    KNOWN_PLACEHOLDER_SHA256.set(sha256Hex(fake), "test placeholder");
    try {
      assert.match(classifyImage("image/jpeg", fake).reason, /Placeholder image: test placeholder/);
    } finally {
      KNOWN_PLACEHOLDER_SHA256.delete(sha256Hex(fake));
    }
  });

  test("ships the 511-platform placeholder fingerprint", () => {
    assert.ok(KNOWN_PLACEHOLDER_SHA256.has("e608c39b77e5480ce13682b571638e4246ff519dd6c79402c393db5e273aab19"));
  });
});

import { compactState } from "./registry-maintenance.js";
describe("compactState", () => {
  test("drops healthy cameras and timestamps, keeps failures, sorted by id", () => {
    const out = compactState({
      b: { status: "suspect", consecutive_failures: 1, last_failure_reason: "HTTP 403", last_checked: "2026-12-01T03:00:00Z" },
      a: { status: "active", consecutive_failures: 0, last_checked: "2026-12-01T03:00:00Z", restored_at: "x" },
      c: { status: "held", consecutive_failures: 3, last_checked: "t" },
    });
    assert.deepEqual(Object.keys(out), ["b", "c"]);
    assert.deepEqual(out.b, { status: "suspect", consecutive_failures: 1, last_failure_reason: "HTTP 403" });
    assert.deepEqual(out.c, { status: "held", consecutive_failures: 3 });
  });

  test("same health on two nights gives byte-identical output", () => {
    const night1 = { x: { status: "suspect", consecutive_failures: 1, last_failure_reason: "r", last_checked: "1" } };
    const night2 = { x: { status: "suspect", consecutive_failures: 1, last_failure_reason: "r", last_checked: "2" } };
    assert.equal(JSON.stringify(compactState(night1)), JSON.stringify(compactState(night2)));
  });
});
