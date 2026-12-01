import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { parseWktPoint, ibi511Candidates, pairCandidates } from "../scripts/sync-providers.mjs";

const provider = { domain: "www.example511.org", id_prefix: "ex", country: "US", region: "Exampleland", source_id: "us-example" };

describe("parseWktPoint", () => {
  test("reads lng/lat order and rejects (0,0) and junk", () => {
    assert.deepEqual(parseWktPoint("POINT (-80.892882 26.17325)"), { lat: 26.17325, lng: -80.892882 });
    assert.equal(parseWktPoint("POINT (0 0)"), null);
    assert.equal(parseWktPoint(""), null);
    assert.equal(parseWktPoint(undefined), null);
  });
});

describe("ibi511Candidates", () => {
  test("one candidate per enabled image, absolute URL, skips disabled/blocked", () => {
    const rows = [
      {
        location: "I-1 at Main",
        roadway: "I-1",
        county: "Example",
        latLng: { geography: { wellKnownText: "POINT (-100 40)" } },
        images: [
          { id: 7, imageUrl: "/map/Cctv/7", description: "I-1 NB" },
          { id: 8, imageUrl: "/map/Cctv/8", disabled: true },
          { id: 9, imageUrl: "/map/Cctv/9", blocked: true },
        ],
      },
    ];
    const c = ibi511Candidates(provider, rows);
    assert.equal(c.length, 1);
    assert.equal(c[0].url, "https://www.example511.org/map/Cctv/7");
    assert.equal(c[0].id, "ex-7-i-1-nb");
    assert.deepEqual(c[0].coordinates, { lat: 40, lng: -100 });
    assert.equal(c[0].location, "I-1, Example, Exampleland, USA");
    assert.equal(c[0].source_id, "us-example");
  });
});

describe("pairCandidates", () => {
  const at = (lat, lng) => ({ lat, lng });
  test("exact URL wins, renumbered camera pairs by location, extra views stay new", () => {
    const known = [
      { id: "old-1", url: "https://x/map/Cctv/1", coordinates: at(40, -100) },
      { id: "old-2", url: "https://x/map/Cctv/2", coordinates: at(41, -101) },
    ];
    const cands = [
      { url: "https://x/map/Cctv/1", coordinates: at(40, -100) }, // same URL
      { url: "https://x/map/Cctv/2002", coordinates: at(41.0001, -101.0001) }, // renumbered, ~14 m away
      { url: "https://x/map/Cctv/2003", coordinates: at(41.0001, -101.0001) }, // second view at that site
      { url: "https://x/map/Cctv/3000", coordinates: at(45, -110) }, // genuinely new
    ];
    const { matchedByUrl, matchedByPlace, fresh } = pairCandidates(cands, known);
    assert.equal(matchedByUrl.get("https://x/map/Cctv/1").id, "old-1");
    assert.equal(matchedByPlace.get("https://x/map/Cctv/2002").id, "old-2");
    assert.deepEqual(fresh.map((c) => c.url).sort(), ["https://x/map/Cctv/2003", "https://x/map/Cctv/3000"]);
  });

  test("does not pair across more than 50 m", () => {
    const known = [{ id: "k", url: "https://x/a", coordinates: at(40, -100) }];
    const { fresh } = pairCandidates([{ url: "https://x/b", coordinates: at(40.001, -100) }], known); // ~111 m
    assert.equal(fresh.length, 1);
  });
});
