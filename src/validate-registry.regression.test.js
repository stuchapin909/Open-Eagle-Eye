/**
 * Regression guards for the registry validators.
 * Run: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { detectImageType } from "./security.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");

describe("one set of liveness rules (#51, #55)", () => {
  it("upload-time, nightly, and weekly checks all use src/liveness.js checkCamera", () => {
    for (const f of ["validate-registry.js", "validate-shard.js", "recheck-removed.js"]) {
      assert.match(read(f), /import \{[^}]*checkCamera[^}]*\} from "\.\/src\/liveness\.js"/, f);
    }
  });

  it("liveness uses safeHttpGet so redirect hops are re-validated (#55)", () => {
    const src = read("src/liveness.js");
    assert.match(src, /safeHttpGet/);
    assert.doesNotMatch(src, /axios\.get\(/);
  });

  it("liveness declares content-type with let so the magic-byte fallback can reassign it (#51)", () => {
    const src = read("src/liveness.js");
    assert.match(src, /let ct = /);
    assert.doesNotMatch(src, /const ct = [\s\S]{0,300}ct = detected/);
  });

  it("no validator still calls the retired GitHub Models vision endpoint", () => {
    for (const f of ["validate-registry.js", "validate-shard.js"]) {
      assert.doesNotMatch(read(f), /models\.inference\.ai\.azure\.com/, f);
    }
  });

  it("push-mode removal is by identity, never by diff-list index", () => {
    const src = read("validate-registry.js");
    assert.match(src, /rejected\.has\(allCameras\[i\]\)/);
    assert.doesNotMatch(src, /allCameras\.splice\(i, 1\); i--/);
  });

  it("detectImageType recognizes JPEG when CDN content-type would lie", () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    assert.equal(detectImageType(jpeg), "image/jpeg");
  });
});

import { validateSchema, schemaWarnings } from "../validate-registry.js";
describe("upload-time schema", () => {
  const base = { name: "n", url: "https://x.org/a.jpg", location: "l", timezone: "America/Anchorage", coordinates: { lat: 61, lng: -150 } };
  it("a missing city is a warning, never a rejection (remote cameras have none)", () => {
    assert.deepEqual(validateSchema({ ...base, city: "" }), []);
    assert.deepEqual(schemaWarnings({ ...base, city: "" }), ["Missing 'city'"]);
  });
  it("a missing timezone or URL is still a rejection", () => {
    assert.ok(validateSchema({ ...base, timezone: "" }).length > 0);
    assert.ok(validateSchema({ ...base, url: "" }).length > 0);
  });
});
