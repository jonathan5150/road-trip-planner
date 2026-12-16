const test = require("node:test");
const assert = require("node:assert/strict");
const { core, stop, dirUrl } = require("./helpers");

// Copied from live Google Maps (Dec 2026).
const LIVE =
  "https://www.google.com/maps/dir/Seattle,+Washington/Denver,+Colorado/Chicago,+Illinois/New+York/@35.3856404,-140.0989377,3z/data=!3m1!4b1!4m25!4m24!1m5!1m1!1s0x5490102c93e83355:0x102565466944d59a!2m2!1d-122.3328481!2d47.6061389!1m5!1m1!1s0x876b80aa231f17cf:0x118ef4f8278a36d6!2m2!1d-104.990251!2d39.7392358!1m5!1m1!1s0x880e2c3cd0f4cbed:0xafe0a6ad09c0c000!2m2!1d-87.6323879!2d41.88325!1m5!1m1!1s0x89c24fa5d33f083b:0xc80b8f06e177fe62!2m2!1d-74.0059728!2d40.7127753?entry=ttu";

test("parses stops, place IDs and coordinates from a live URL (1d = lng, 2d = lat)", () => {
  const r = core.parseRouteUrl(LIVE);
  assert.equal(r.stops.length, 4);
  assert.deepEqual(r.stops.map((s) => s.name), ["Seattle, Washington", "Denver, Colorado", "Chicago, Illinois", "New York"]);
  assert.equal(r.stops[0].placeId, "0x5490102c93e83355:0x102565466944d59a");
  assert.equal(r.stops[0].lat, 47.6061389);
  assert.equal(r.stops[0].lng, -122.3328481);
  assert.deepEqual(r.view, { lat: 35.3856404, lng: -140.0989377, zoom: 3 });
  assert.equal(r.detailsOpen, false);
});

test("fractional zoom in the @ view", () => {
  assert.deepEqual(core.parseView("@29.76,-117.61,9.5z"), { lat: 29.76, lng: -117.61, zoom: 9.5 });
  assert.deepEqual(core.parseView("@29.76,-117.61,3.25z"), { lat: 29.76, lng: -117.61, zoom: 3.25 });
});

test("a stop typed as text (!1m0) has no coordinates; the others keep theirs", () => {
  const url = dirUrl([stop("seattle"), { name: "Some Place I Typed" }, stop("chicago")]);
  const r = core.parseRouteUrl(url);
  assert.equal(r.stops.length, 3);
  assert.equal(r.stops[1].name, "Some Place I Typed");
  assert.equal(r.stops[1].lat, null);
  assert.equal(r.stops[1].placeId, "");
  assert.equal(r.stops[2].lat, 41.88325);
});

test("empty destination boxes and am=t are skipped", () => {
  const base = "https://www.google.com/maps/dir/Seattle,+WA//Denver,+CO/am=t/";
  const r = core.parseRouteUrl(base);
  assert.deepEqual(r.stops.map((s) => s.name), ["Seattle, WA", "Denver, CO"]);
  assert.equal(r.detailsOpen, true);
  const trailing = core.parseRouteUrl("https://www.google.com/maps/dir/Seattle,+WA/Denver,+CO//");
  assert.equal(trailing.stops.length, 2);
});

test("data entries line up with boxes when a box is empty", () => {
  // Google keeps an entry for the empty box too.
  const url = "https://www.google.com/maps/dir/Seattle//Chicago/@40,-100,4z/data=!4m10!4m9!1m3!2m2!1d-122.3!2d47.6!1m0!1m3!2m2!1d-87.6!2d41.9";
  const r = core.parseRouteUrl(url);
  assert.equal(r.stops.length, 2);
  assert.equal(r.stops[1].name, "Chicago");
  assert.equal(r.stops[1].lat, 41.9);
});

test("raw coordinates typed as a stop", () => {
  const r = core.parseRouteUrl("https://www.google.com/maps/dir/47.61,-122.33/Denver/");
  assert.equal(r.stops[0].lat, 47.61);
  assert.equal(r.stops[0].lng, -122.33);
});

test("view flags that come and go while panning don't change the route data", () => {
  const a = core.parseRouteUrl(dirUrl([stop("seattle"), stop("denver")], { viewFlags: "!3m1!4b1", view: "@40,-100,4z" }));
  const b = core.parseRouteUrl(dirUrl([stop("seattle"), stop("denver")], { viewFlags: "", view: "@41,-90,6z" }));
  assert.equal(a.routeData, b.routeData);
  assert.notEqual(a.data, b.data);
  // A route option (e.g. avoid tolls) does change it.
  const c = core.parseRouteUrl(dirUrl([stop("seattle"), stop("denver")], { options: "!2m3!1b1!2b1!3b1" }));
  assert.notEqual(a.routeData, c.routeData);
});

test("not a directions URL", () => {
  assert.equal(core.parseRouteUrl("https://www.google.com/maps/place/Denver"), null);
  assert.equal(core.parseRouteUrl("not a url"), null);
});

test("generic blob parser finds the stops message even when nested deeper", () => {
  const tree = core.parseDataBlob("!3m1!4b1!4m10!4m9!1m3!2m2!1d1!2d2!1m3!2m2!1d3!2d4!3e0");
  const stops = core.findStopEntries(tree);
  assert.deepEqual(stops, [{ placeId: "", lat: 2, lng: 1 }, { placeId: "", lat: 4, lng: 3 }]);
});

test("identity keys: place ID, else rounded coordinates, else name; duplicates counted", () => {
  const keys = core.identityKeys([
    stop("seattle"), { name: "X", lat: 47.123456, lng: -122.987654 }, { name: "  Café   Rouge, WA " }, stop("seattle")
  ]);
  assert.deepEqual(keys, [
    "pid:0x5490102c93e83355:0x102565466944d59a#1",
    "ll:47.123,-122.988#1",
    "name:cafe rouge,wa#1",
    "pid:0x5490102c93e83355:0x102565466944d59a#2"
  ]);
});
