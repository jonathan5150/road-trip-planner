const test = require("node:test");
const assert = require("node:assert/strict");
const { core, stop } = require("./helpers");

const close = (a, b, eps) => Math.abs(a - b) <= (eps || 1e-6);

test("the URL's view centre lands on the canvas centre", () => {
  const cam = core.cameraFromView({ lat: 35.38, lng: -140.09, zoom: 3 });
  const p = core.worldToScreen(cam, core.toWorld(35.38, -140.09), 512, 384);
  assert.ok(close(p[0], 512) && close(p[1], 384));
});

test("a stop 1 world-width/256 east is 2^zoom px right of centre", () => {
  const cam = core.cameraFromView({ lat: 0, lng: 0, zoom: 4 });
  const p = core.worldToScreen(cam, core.toWorld(0, 360 / 256), 500, 400);
  assert.ok(close(p[0], 500 + 16, 1e-6));
});

test("panBy moves stops by exactly the drag distance", () => {
  const cam = core.cameraFromView({ lat: 40, lng: -100, zoom: 6.5 });
  const w = core.toWorld(41, -98);
  const a = core.worldToScreen(cam, w, 400, 300);
  core.panBy(cam, -123, 45);
  const b = core.worldToScreen(cam, w, 400, 300);
  assert.ok(close(b[0] - a[0], -123, 1e-6) && close(b[1] - a[1], 45, 1e-6));
});

test("zoomAround keeps the point under the cursor fixed and scales the rest", () => {
  const cam = core.cameraFromView({ lat: 40, lng: -100, zoom: 5 });
  const under = [600, 200], cx = 400, cy = 300;
  const w = [cam.x + (under[0] - cx) / core.worldSize(5), cam.y + (under[1] - cy) / core.worldSize(5)];
  const other = core.toWorld(35, -90);
  const before = core.worldToScreen(cam, other, cx, cy);
  core.zoomAround(cam, 6, under[0], under[1], cx, cy);
  const p = core.worldToScreen(cam, w, cx, cy);
  assert.ok(close(p[0], 600, 1e-6) && close(p[1], 200, 1e-6));
  const after = core.worldToScreen(cam, other, cx, cy);
  assert.ok(close(after[0] - 600, (before[0] - 600) * 2, 1e-6));
});

test("matches the measured live zoom: one wheel notch at x=832 moved the URL centre 8.95° east", () => {
  // Live: @29.7607468,-126.5637814,3z -> @29.7607468,-117.614205,3.25z, cursor (832,384), canvas 1024x768.
  const cam = core.cameraFromView({ lat: 29.7607468, lng: -126.5637814, zoom: 3 });
  core.zoomAround(cam, 3 + core.wheelZoomDelta(-100, 0, false), 832, 384, 512, 384);
  const lng = cam.x * 360 - 180;
  assert.ok(close(lng, -117.614205, 0.01), "lng " + lng);
  assert.ok(close(cam.zoom, 3.25));
});

test("wheel zoom steps (measured on live Google Maps)", () => {
  assert.equal(core.wheelZoomDelta(-100, 0, false), 0.25);
  assert.ok(close(core.wheelZoomDelta(120, 0, false), -0.266, 0.01));
  assert.ok(close(core.wheelZoomDelta(-300, 0, false), 0.35, 0.03));
  assert.ok(close(core.wheelZoomDelta(400, 0, false), -0.375, 0.01));
  assert.equal(core.wheelZoomDelta(-50, 0, true), 0.5);
  assert.equal(core.wheelZoomDelta(0, 0, false), 0);
});

function savedTrip(id, updatedAt) {
  const t = core.newTrip(id, { now: 1 });
  core.applyStops(t, [stop("seattle"), stop("denver")]);
  return Object.assign(t, { saved: true, name: "Trip " + id, updatedAt,
    url: "https://www.google.com/maps/dir/Seattle/Denver/@40,-100,4z/data=!4m2!4m1!3e0" });
}

test("export -> import round trip keeps trips and their legs", () => {
  const a = savedTrip("a", 5), b = savedTrip("b", 6);
  a.name = ""; b.name = "Way back";
  const g = core.newGroup("g1", "Big loop", 1);
  g.legs = ["a", "b"]; a.group = b.group = "g1";
  const back = core.readImport(JSON.stringify(core.exportBundle([g], [a, b], 0)));
  assert.equal(back.trips.length, 2);
  assert.equal(back.groups.length, 1);
  assert.deepEqual(back.groups[0].legs, ["a", "b"]);
  assert.equal(back.groups[0].name, "Big loop");
  assert.equal(back.trips[1].name, "Way back");
  assert.deepEqual(back.trips[0].order, a.order);
  assert.equal(core.repairGroups(back.trips, back.groups).groups.length, 0); // already consistent
});

test("an old export (no legs) becomes one-leg trips named as before", () => {
  const a = savedTrip("a", 5);
  const back = core.readImport(JSON.stringify({ app: "road-trip-planner", version: 1, trips: [a] }));
  const fix = core.repairGroups(back.trips, back.groups);
  assert.equal(fix.groups.length, 1);
  assert.equal(fix.groups[0].name, "Trip a");
  assert.deepEqual(fix.groups[0].legs, ["a"]);
  assert.equal(back.trips[0].group, fix.groups[0].id);
  assert.equal(back.trips[0].name, ""); // the name moved to the trip
});

test("repairing groups: missing legs dropped, stray saved legs added, empty trips removed", () => {
  const a = savedTrip("a", 5), b = savedTrip("b", 5), c = savedTrip("c", 5);
  const g = core.newGroup("g1", "Loop", 1), e = core.newGroup("g2", "Empty", 1);
  g.legs = ["a", "gone", "a"]; e.legs = ["c"];
  a.group = "g1"; b.group = "g1"; c.group = ""; c.saved = false; // c was taken out of g2
  const fix = core.repairGroups([a, b, c], [g, e]);
  assert.deepEqual(g.legs, ["a", "b"]);
  assert.deepEqual(fix.removeGroups, ["g2"]);
  assert.deepEqual(fix.groups.map((x) => x.id), ["g1"]);
});

test("trip summary spans its legs", () => {
  const a = savedTrip("a", 5), b = savedTrip("b", 6);
  a.summary = { stops: ["Seattle", "Denver"], startDate: "2027-06-01", endDate: "2027-06-04", days: 4, nights: 3 };
  b.summary = { stops: ["Denver", "Seattle"], startDate: "2027-06-04", endDate: "2027-06-06", days: 3, nights: 2 };
  a.name = ""; b.name = "Home";
  const g = core.newGroup("g1", "Loop", 1);
  g.legs = ["a", "b"];
  const s = core.groupSummary(g, { a, b });
  assert.deepEqual([s.startDate, s.endDate, s.days, s.nights], ["2027-06-01", "2027-06-06", 6, 5]);
  assert.deepEqual(s.legs.map((l) => l.name), ["Leg 1", "Home"]);
});

test("import merges by id, newer wins, and rejects junk", () => {
  const mine = [savedTrip("a", 5), savedTrip("b", 9)];
  const incoming = [savedTrip("a", 7), savedTrip("b", 3), savedTrip("c", 1)];
  const r = core.mergeImport(mine, incoming);
  assert.deepEqual([r.added, r.updated, r.skipped], [1, 1, 1]);
  assert.throws(() => core.readImport("{\"hello\":1}"), /doesn't contain/);
  assert.throws(() => core.readImport(JSON.stringify({ trips: [{ id: "x", stops: {}, order: [], url: "https://evil.example/" }] })), /No valid/);
});

test("stops summary line", () => {
  assert.equal(core.stopsLine(["Seattle, Washington", "Denver, Colorado", "New York"]), "Seattle → Denver → New York");
  assert.equal(core.stopsLine(["A", "B", "C", "D", "E", "F", "G"]), "A → B → C → … → G");
});

// ---- Trip links (settings page "Link") ----
const legRec = (id, keys, extra) => {
  const r = core.newTrip(id);
  core.applyStops(r, keys.map((k) => stop(k)));
  return Object.assign(r, { saved: true, url: "" }, extra || {});
};

test("a link built for stops reads back as the same places", () => {
  const stops = [stop("seattle"), stop("boise"), stop("denver")];
  const url = core.dirUrlFor(stops);
  const back = core.parseRouteUrl(url);
  assert.deepEqual(back.stops.map((s) => s.placeId), stops.map((s) => s.placeId));
  assert.deepEqual(back.stops.map((s) => s.name), stops.map((s) => s.name));
  assert.ok(back.view && back.view.zoom >= 3 && back.view.zoom <= 12);
});

test("a trip's legs make one link when they fit Google's 10 places", () => {
  const a = legRec("a", ["seattle", "boise", "denver"]);
  const b = legRec("b", ["denver", "chicago", "newyork"], { follow: true });
  const links = core.tripLinks([a, b]);
  assert.equal(links.places, 5); // Denver once
  const back = core.parseRouteUrl(links.whole);
  assert.deepEqual(back.stops.map((s) => s.name.split(",")[0]), ["Seattle", "Boise", "Denver", "Chicago", "New York"]);
  assert.equal(links.legs.length, 2);
});

test("too many places for one Google route: one link per leg instead", () => {
  const a = legRec("a", ["seattle", "portland", "boise", "denver", "phoenix", "atlanta"]);
  const b = legRec("b", ["atlanta", "miami", "chicago", "newyork", "boise", "portland"], { follow: true });
  const links = core.tripLinks([a, b]);
  assert.equal(links.places, 11);
  assert.equal(links.whole, "");
  assert.equal(links.legs.length, 2);
  for (const l of links.legs) assert.ok(core.parseRouteUrl(l.url));
});

// ---- All legs on one map ----
test("polylines decode (Google's example)", () => {
  assert.deepEqual(core.decodePolyline("_p~iF~ps|U_ulLnnqC_mqNvxq`@"), [[38.5, -120.2], [40.7, -120.95], [43.252, -126.453]]);
});

test("whole days at a place: midnight to midnight only", () => {
  const tz = "America/Denver";
  const at = (d, t) => core.zonedToUtc(d, t, tz);
  assert.equal(core.fullDaysBetween(at("2027-06-04", "15:00"), at("2027-06-07", "09:00"), tz), 2); // Fri 3 PM -> Mon 9 AM
  assert.equal(core.fullDaysBetween(at("2027-06-04", "15:00"), at("2027-06-05", "09:00"), tz), 0); // one night
  assert.equal(core.fullDaysBetween(null, at("2027-06-05", "09:00"), tz), null);
});

test("legs meeting at a place draw it once", () => {
  const L = (keys, follow) => ({ stops: keys.map((k) => stop(k)), follow });
  const legs = [L(["seattle", "boise", "denver"], false), L(["denver", "phoenix"], true), L(["phoenix", "seattle"], true)];
  // Leg 2 on screen: leg 1's Denver is left out (leg 2's A shows the stay); leg 2 keeps Phoenix, leg 3's Phoenix goes.
  assert.deepEqual([...core.sharedStopSkips(legs, 1)].sort(), ["0:2", "2:0"]);
  // Leg 1 on screen: it keeps its Denver, so leg 2's goes; leg 2's Phoenix is left for leg 3's.
  assert.deepEqual([...core.sharedStopSkips(legs, 0)].sort(), ["1:0", "1:1"]);
  // A leg with its own start date doesn't join the one before.
  legs[1].follow = false;
  assert.deepEqual([...core.sharedStopSkips(legs, 0)].sort(), ["1:1"]);
});

test("polylines round-trip and thin out", () => {
  const pts = [[38.5, -120.2], [40.7, -120.95], [43.252, -126.453]];
  assert.equal(core.encodePolyline(pts), "_p~iF~ps|U_ulLnnqC_mqNvxq`@");
  const line = [];
  for (let k = 0; k <= 100; k++) line.push([40 + k * 0.01, -100 + (k % 2) * 0.00001]);
  const thin = core.simplifyLine(line, 0.0002);
  assert.equal(thin.length, 2);
  assert.deepEqual(core.decodePolyline(core.encodePolyline(thin)), [[40, -100], [41, -100]]);
});
