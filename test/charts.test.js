const test = require("node:test");
const assert = require("node:assert/strict");
const { core, stop } = require("./helpers");

const TZ = "America/Chicago";
const at = (d, t) => core.zonedToUtc(d, t, TZ);
// Start Thu 7:00 → B at 12:06, 1 night → leave Fri 7:00 → C at Sat 2:00 (drive over midnight).
const sch = {
  tz: [TZ, TZ, TZ],
  nights: [0, 1, 0],
  arrive: [null, at("2027-05-27", "12:06"), at("2027-05-29", "02:00")],
  depart: [at("2027-05-27", "07:00"), at("2027-05-28", "07:00"), null]
};

test("first stop: driving from leaving to arriving, no blue", () => {
  const it = core.stopChartItems(sch, 0, { hasLeave: true, tripStart: true });
  assert.deepEqual(it, [{ kind: "drive", a: sch.depart[0], b: sch.arrive[1] }]);
});

test("middle stop: driving in on the arrival day, blue stay, the drive on until it ends", () => {
  const it = core.stopChartItems(sch, 1, { hasLeave: true });
  assert.deepEqual(it.map((x) => x.kind), ["drive", "stay", "drive"]);
  assert.equal(it[0].a, sch.depart[0]);
  assert.equal(it[0].b, sch.arrive[1]);
  assert.equal(it[1].a, sch.arrive[1]);
  assert.equal(it[1].b, sch.depart[1]);
  assert.equal(it[2].a, sch.depart[1]);
  assert.equal(it[2].b, sch.arrive[2]); // past midnight, into the next day
});

test("last stop: driving from midnight to arriving", () => {
  const it = core.stopChartItems(sch, 2, { tripEnd: true });
  assert.deepEqual(it, [{ kind: "drive", a: at("2027-05-29", "00:00"), b: sch.arrive[2] }]);
});

test("round trips: same place by place ID, nearby coordinates or name", () => {
  assert.ok(core.samePlace(stop("seattle"), stop("seattle")));
  assert.ok(core.samePlace(stop("seattle"), { name: "Home", lat: 47.6065, lng: -122.3325 }));
  assert.ok(!core.samePlace(stop("seattle"), stop("portland")));
  assert.ok(core.samePlace({ name: "Breese, IL" }, { name: "breese,  il" }));
  assert.ok(!core.samePlace({ name: "Breese, IL" }, { name: "Olympia, WA" }));
});

test("round trips: a street address and its town count as the same place", () => {
  const home = { name: "775 N 1st St, Breese, IL 62230", lat: 38.6200, lng: -89.5280 };
  const town = { name: "Breese, Illinois 62230", placeId: "0xabc:0x1", lat: 38.6106, lng: -89.5270 };
  assert.ok(core.samePlace(home, town));
  // Same town name far away is not the same place.
  assert.ok(!core.samePlace({ name: "Springfield, IL", lat: 39.78, lng: -89.65 }, { name: "Springfield, MO", lat: 37.21, lng: -93.29 }));
});

test("a route's final destination shows its drive in even when another leg follows", () => {
  const it = core.stopChartItems(sch, 2, { hasLeave: true });
  assert.equal(it[0].kind, "drive");
  assert.ok(!("star" in it[0]));
});
