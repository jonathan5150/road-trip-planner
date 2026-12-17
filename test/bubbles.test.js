const test = require("node:test");
const assert = require("node:assert/strict");
const { core, stop } = require("./helpers");

const overlap = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
test("an east-west trip puts stops above and drives below; north-south: left and right", () => {
  const w = (s) => core.toWorld(s.lat, s.lng);
  assert.deepEqual(core.bubbleSides([w(stop("chicago")), w(stop("denver")), w(stop("seattle"))]), { stop: "up", drive: "down" });
  assert.deepEqual(core.bubbleSides([w(stop("seattle")), w(stop("portland")), w({ lat: 34.05, lng: -118.24 })]), { stop: "left", drive: "right" });
  assert.deepEqual(core.bubbleSides([w(stop("chicago"))]), { stop: "up", drive: "down" });
});

// A road as screen points every few px through the given corners.
function roadPts(...corners) {
  const out = [];
  for (let k = 1; k < corners.length; k++) {
    const [ax, ay] = corners[k - 1], [bx, by] = corners[k];
    const n = Math.ceil(Math.hypot(bx - ax, by - ay) / 5);
    for (let t = 0; t <= n; t++) out.push([ax + (bx - ax) * t / n, ay + (by - ay) * t / n]);
  }
  return out;
}
const stopItem = (x, y, order, side) => ({ x, y, w: 226, h: 50, base: 14, kind: "stop", order, visible: true, dirs: core.stopDirCosts(side || "up") });
const driveItem = (x, y, order, road, between, side) => ({ x, y, w: 96, h: 22, base: 12, kind: "drive", order, visible: true, between, dirs: core.driveDirCosts(road, side || "down") });
function checkClean(items, out) {
  const boxes = out.map((L) => L && L.box);
  items.forEach((it, a) => {
    if (!boxes[a]) return;
    items.forEach((jt, b) => {
      if (a === b || !boxes[b]) return;
      if (a < b) assert.ok(!overlap(boxes[a], boxes[b]), `bubbles ${a} and ${b} overlap`);
      // No pointer line crosses another bubble.
      assert.ok(!core.segHitsRect(it.x, it.y, boxes[a].ax, boxes[a].ay, boxes[b], 0), `line of ${a} crosses bubble ${b}`);
    });
  });
}
const side = (L, it, nx, ny) => ((L.box.left + L.box.right) / 2 - it.x) * nx + ((L.box.top + L.box.bottom) / 2 - it.y) * ny;

test("a drive up a north-south road goes beside it, and no line crosses a bubble", () => {
  // Like Breese -> Stockton -> Badlands: A, a road north to B, then west to C.
  const A = [900, 600], B = [905, 380], Cc = [430, 330];
  const items = [stopItem(...A, 0), stopItem(...B, 1), stopItem(...Cc, 2),
    driveItem(902, 490, 1, [0, -1], [0, 1]), driveItem(667, 355, 2, [-1, -0.1], [1, 2])];
  const out = core.layoutBubbles(items, { route: roadPts(A, B, Cc), bounds: { left: 0, top: 0, right: 1400, bottom: 900 } });
  checkClean(items, out);
  // A -> B runs north: its drive bubble sits beside the road (east or west), not on it.
  const L = out[3];
  assert.ok(Math.abs(side(L, items[3], 1, 0)) > 40, "beside the road");
  assert.ok(L.box.top < A[1] && L.box.bottom > B[1], "level with the road between A and B");
});

test("a drive sits between its two stops' bubbles", () => {
  // C -> D runs north-west; both stop bubbles go up: the drive goes on the
  // north-east side of the road, between them.
  const Cc = [1200, 630], D = [1000, 430];
  const items = [stopItem(...Cc, 0), stopItem(...D, 1), driveItem(1100, 530, 1, [-1, -1], [0, 1])];
  const out = core.layoutBubbles(items, { route: roadPts(Cc, D), bounds: { left: 0, top: 0, right: 1600, bottom: 900 } });
  checkClean(items, out);
  assert.equal(out[0].dir, "up");
  assert.ok(side(out[2], items[2], 1, -1) > 0, `drive went ${out[2].dir}`);
});

test("crowded bubbles never overlap or cross lines; hidden ones are left out", () => {
  const pts = [[300, 300], [340, 290], [360, 280], [200, 200], [205, 215], [420, 330]];
  const items = pts.map(([x, y], k) => stopItem(x, y, k, k < 3 ? "up" : "left"));
  items.push(driveItem(320, 295, 6, [1, -0.3], [0, 1]), driveItem(350, 285, 7, [1, -0.5], [1, 2]),
    driveItem(203, 207, 8, [0.3, 1], [3, 4]));
  items.push(Object.assign(stopItem(310, 300, 9), { visible: false }));
  const out = core.layoutBubbles(items, { route: roadPts(...pts) });
  checkClean(items, out);
  assert.equal(out[9], null);
});

test("stops keep their trip-wide side when there's room", () => {
  const items = [stopItem(200, 400, 0, "up"), stopItem(700, 420, 1, "up"), stopItem(1200, 380, 2, "up")];
  const out = core.layoutBubbles(items, { route: roadPts([200, 400], [700, 420], [1200, 380]), bounds: { left: 0, top: 0, right: 1400, bottom: 900 } });
  assert.deepEqual(out.map((L) => L.dir), ["up", "up", "up"]);
  assert.deepEqual(out.map((L) => L.dist), [14, 14, 14]);
});

test("stop bubbles show a town instead of a street address, but keep named places", () => {
  const n = core.shortPlaceName;
  assert.equal(n("775 N 1st St, Breese, IL 62230, USA"), "Breese");
  assert.equal(n("13795 E Chelsea Rd, Stockton, IL 61085"), "Stockton");
  assert.equal(n("123 Main St, Suite 4, Springfield, IL 62701"), "Springfield");
  assert.equal(n("Big Badlands Overlook, Interior, SD 57750"), "Big Badlands Overlook");
  assert.equal(n("Glacier National Park"), "Glacier National Park");
  assert.equal(n("Jordan, Montana"), "Jordan");
  assert.equal(n("9G8F+6X Breese, Illinois"), "Breese");
  assert.equal(n("41.8781, -87.6298"), "41.8781, -87.6298");
});

test("screenToWorld undoes worldToScreen", () => {
  const cam = core.cameraFromView({ lat: 44, lng: -110, zoom: 6.3 });
  const w = core.toWorld(45.5, -122.7);
  const p = core.worldToScreen(cam, w, 600, 400);
  const back = core.screenToWorld(cam, p[0], p[1], 600, 400);
  assert.ok(Math.abs(back[0] - w[0]) < 1e-12 && Math.abs(back[1] - w[1]) < 1e-12);
});

test("Google's route colors count as route; water, roads and Google blue don't", () => {
  assert.ok(core.isRouteColor(0x40, 0x08, 0xf8));  // line
  assert.ok(core.isRouteColor(0x20, 0x00, 0x88));  // its dark edge
  assert.ok(!core.isRouteColor(0x1a, 0x73, 0xe8)); // Google blue (buttons, icons)
  assert.ok(!core.isRouteColor(0x90, 0xda, 0xee)); // water
  assert.ok(!core.isRouteColor(0xff, 0xff, 0xff));
  assert.ok(!core.isRouteColor(0xa1, 0x42, 0xf4)); // purple place icons
});

// A route drawn as a 5 px line through the given points.
function drawRoute(w, h, pts, gaps) {
  const m = new Uint8Array(w * h);
  for (let k = 1; k < pts.length; k++) {
    const [x0, y0] = pts[k - 1], [x1, y1] = pts[k];
    const n = Math.ceil(Math.hypot(x1 - x0, y1 - y0));
    for (let s = 0; s <= n; s++) {
      const x = x0 + ((x1 - x0) * s) / n, y = y0 + ((y1 - y0) * s) / n;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        const X = Math.round(x + dx), Y = Math.round(y + dy);
        if (X >= 0 && Y >= 0 && X < w && Y < h) m[Y * w + X] = 1;
      }
    }
  }
  for (const [gx, gy, r] of gaps || []) {
    for (let y = gy - r; y <= gy + r; y++) for (let x = gx - r; x <= gx + r; x++) m[y * w + x] = 0;
  }
  return m;
}

test("the drive point is halfway along the road, on the road, not on the straight line", () => {
  const W = 400, H = 300;
  // An L-shaped road from A (20, 20) down to (20, 220), then right to B (220, 220): 400 px long.
  const mask = drawRoute(W, H, [[20, 20], [20, 220], [220, 220]], [[20, 20, 6], [220, 220, 6]]);
  const [mid] = core.traceLegMidpoints(mask, W, H, [[20, 20, 220, 220]]);
  assert.ok(mid, "found");
  assert.ok(mask[mid[1] * W + mid[0]], "on the road");
  // Halfway along the road is the corner (20, 220); the straight-line middle (120, 120) is far off it.
  assert.ok(Math.hypot(mid[0] - 20, mid[1] - 220) < 12, `got ${mid}`);
});

test("small gaps in the drawn route (icons, pins) are bridged; far-off stops give null", () => {
  const W = 300, H = 120;
  const mask = drawRoute(W, H, [[10, 60], [290, 60]], [[150, 60, 7]]); // a 15 px icon on the line
  const [mid, none] = core.traceLegMidpoints(mask, W, H, [[10, 60, 290, 60], [10, 60, 900, 60]]);
  assert.ok(mid && Math.abs(mid[0] - 150) < 16 && Math.abs(mid[1] - 60) <= 2, `got ${mid}`);
  assert.equal(none, null);
});

test("legs that share a stop each get their own midpoint", () => {
  const W = 400, H = 200;
  const mask = drawRoute(W, H, [[20, 100], [200, 100], [380, 40]]);
  const [a, b] = core.traceLegMidpoints(mask, W, H, [[20, 100, 200, 100], [200, 100, 380, 40]]);
  assert.ok(Math.abs(a[0] - 110) < 8 && Math.abs(a[1] - 100) <= 2, `got ${a}`);
  assert.ok(Math.abs(b[0] - 290) < 10 && Math.abs(b[1] - 70) < 6, `got ${b}`);
});

test("notes stay with their stop when the route changes, and travel in exports", () => {
  const t = core.newTrip("t1");
  core.applyStops(t, [stop("seattle"), stop("portland"), stop("boise")]);
  const portland = t.order[1];
  t.stops[portland].note = "Hotel downtown";
  t.driveNotes[t.order[0] + ">" + portland] = "Lunch in Olympia";
  // Boise removed, Denver added, order changed: Portland keeps its note.
  core.applyStops(t, [stop("portland"), stop("seattle"), stop("denver")]);
  assert.equal(t.stops[t.order[0]].note, "Hotel downtown");
  t.url = "https://www.google.com/maps/dir/Portland/Seattle/Denver/";
  t.saved = true;
  const back = core.readImport(JSON.stringify(core.exportBundle([], [t])));
  assert.equal(back.trips[0].stops[portland].note, "Hotel downtown");
  assert.equal(Object.values(back.trips[0].driveNotes)[0], "Lunch in Olympia");
});

test("bubble names get the state's abbreviation", () => {
  const L = core.placeLabel;
  assert.equal(L("Breese, Illinois 62230"), "Breese, IL");
  assert.equal(L("100 S Main St, Stockton, IL 61085"), "Stockton, IL");
  assert.equal(L("Big Badlands Overlook, Interior, SD 57750"), "Big Badlands Overlook, SD");
  assert.equal(L("Glacier National Park, Montana"), "Glacier National Park, MT");
  assert.equal(L("Olympia, Washington"), "Olympia, WA");
  assert.equal(L("Washington, District of Columbia"), "Washington, DC");
  assert.equal(L("Banff, AB T1L, Canada"), "Banff, AB");
  assert.equal(L("Glacier National Park"), "Glacier National Park");
  assert.equal(L("Montana"), "Montana");
  assert.equal(L("Paris, France"), "Paris");
  assert.equal(L("47.6, -122.3"), "47.6, -122.3");
});
