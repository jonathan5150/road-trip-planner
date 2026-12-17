const test = require("node:test");
const assert = require("node:assert/strict");
const { core, stop } = require("./helpers");

// Sets nights on the trip for the stops currently in the route, by name.
function setNights(trip, byName) {
  for (const id of trip.order) {
    const r = trip.stops[id];
    if (r.name in byName) r.nights = byName[r.name];
  }
}
const nightsOf = (trip) => trip.order.map((id) => trip.stops[id].nights);

function tripFor(stops) {
  const t = core.newTrip("t1", { now: 1 });
  core.applyStops(t, stops);
  return t;
}

test("adding a stop in the middle keeps everyone's nights; the new stop starts at 0", () => {
  const t = tripFor([stop("seattle"), stop("denver"), stop("newyork")]);
  setNights(t, { "Denver, Colorado": 2, "New York": 4 });
  core.applyStops(t, [stop("seattle"), stop("denver"), stop("chicago"), stop("newyork")]);
  assert.deepEqual(nightsOf(t), [0, 2, 0, 4]);
});

test("removing a stop keeps the rest; re-adding it restores its nights", () => {
  const t = tripFor([stop("seattle"), stop("denver"), stop("chicago"), stop("newyork")]);
  setNights(t, { "Denver, Colorado": 2, "Chicago, Illinois": 1, "New York": 4 });
  core.applyStops(t, [stop("seattle"), stop("denver"), stop("newyork")]);
  assert.deepEqual(nightsOf(t), [0, 2, 4]);
  core.applyStops(t, [stop("seattle"), stop("denver"), stop("chicago"), stop("newyork")]);
  assert.deepEqual(nightsOf(t), [0, 2, 1, 4]);
});

test("reordering stops keeps each stop's own settings", () => {
  const t = tripFor([stop("seattle"), stop("denver"), stop("chicago"), stop("newyork")]);
  setNights(t, { "Denver, Colorado": 2, "Chicago, Illinois": 1, "New York": 4 });
  t.stops[t.order[2]].leave = "09:30"; // Chicago leaves later
  core.applyStops(t, [stop("seattle"), stop("chicago"), stop("denver"), stop("newyork")]);
  assert.deepEqual(nightsOf(t), [0, 1, 2, 4]);
  assert.equal(t.stops[t.order[1]].leave, "09:30");
});

test("Google renaming a stop (Austin, TX -> Austin, Texas) keeps its settings", () => {
  const austin = { placeId: "0x8644b599a0cc032f:0x5d9b464bd469d57a", lat: 30.267153, lng: -97.7430608 };
  const t = tripFor([stop("denver"), Object.assign({ name: "Austin, TX" }, austin)]);
  t.stops[t.order[1]].nights = 3;
  core.applyStops(t, [stop("denver"), Object.assign({ name: "Austin, Texas" }, austin)]);
  assert.deepEqual(nightsOf(t), [0, 3]);
  assert.equal(t.stops[t.order[1]].name, "Austin, Texas");
});

test("a text-only stop that later resolves (new name, now with a place ID) keeps its settings", () => {
  const t = tripFor([stop("denver"), { name: "Austin, TX", placeId: "", lat: null, lng: null }]);
  t.stops[t.order[1]].nights = 3;
  core.applyStops(t, [stop("denver"), { name: "Austin, Texas", placeId: "0xabc:0xdef", lat: 30.27, lng: -97.74 }]);
  assert.deepEqual(nightsOf(t), [0, 3]);
  // ...and even if the head of the name changes too, the same slot is kept.
  const t2 = tripFor([stop("denver"), { name: "my aunt's place", placeId: "", lat: null, lng: null }]);
  t2.stops[t2.order[1]].nights = 5;
  core.applyStops(t2, [stop("denver"), { name: "123 Main St, Austin, TX", placeId: "0x1:0x2", lat: 30.2, lng: -97.7 }]);
  assert.deepEqual(nightsOf(t2), [0, 5]);
});

test("same place twice (round trip from home) keeps separate settings for each visit", () => {
  const t = tripFor([stop("seattle"), stop("denver"), stop("seattle")]);
  t.stops[t.order[2]].nights = 0;
  t.stops[t.order[0]].leave = "06:00";
  t.stops[t.order[1]].nights = 2;
  assert.notEqual(t.order[0], t.order[2]);
  // Add a stop in the middle: both "home" visits keep their own records.
  core.applyStops(t, [stop("seattle"), stop("denver"), stop("chicago"), stop("seattle")]);
  assert.equal(t.stops[t.order[0]].leave, "06:00");
  assert.equal(t.stops[t.order[3]].leave, "");
  assert.deepEqual(nightsOf(t), [0, 2, 0, 0]);
});

test("a stop whose coordinates shift slightly (no place ID) is still the same stop", () => {
  const t = tripFor([stop("seattle"), { name: "Dropped pin", lat: 44.0001, lng: -110.0001 }]);
  t.stops[t.order[1]].nights = 2;
  core.applyStops(t, [stop("seattle"), { name: "44.0004,-110.0003", lat: 44.0004, lng: -110.0003 }]);
  assert.deepEqual(nightsOf(t), [0, 2]);
});

test("different places with the same name are not merged", () => {
  const t = tripFor([stop("denver"), { name: "Springfield, IL", placeId: "0x1:0x1", lat: 39.78, lng: -89.65 }]);
  t.stops[t.order[1]].nights = 2;
  core.applyStops(t, [stop("denver"), { name: "Springfield, MO", placeId: "0x2:0x2", lat: 37.2, lng: -93.29 }, { name: "Springfield, IL", placeId: "0x1:0x1", lat: 39.78, lng: -89.65 }]);
  assert.deepEqual(nightsOf(t), [0, 0, 2]);
});

test("pickTrip: keeps the current trip while it shares a stop; unrelated route -> fresh; going back -> previous", () => {
  const a = tripFor([stop("seattle"), stop("denver"), stop("chicago")]);
  a.updatedAt = 10;
  const edit = [stop("seattle"), stop("denver"), stop("boise")];
  assert.equal(core.pickTrip([a], edit, a, null), a);

  const unrelated = [stop("miami"), stop("atlanta")];
  assert.equal(core.pickTrip([a], unrelated, a, null), null);

  const b = tripFor(unrelated);
  b.id = "t2";
  // Back to the first route from the unrelated one.
  assert.equal(core.pickTrip([a, b], [stop("seattle"), stop("denver"), stop("chicago")], b, null), a);
});

test("pickTrip: Back to another leg of the same saved trip picks that leg", () => {
  const l1 = tripFor([stop("seattle"), stop("boise"), stop("denver")]);
  const l2 = tripFor([stop("denver"), stop("phoenix")]);
  Object.assign(l1, { id: "l1", group: "g" });
  Object.assign(l2, { id: "l2", group: "g" });
  // On leg 2, Google goes back to leg 1's route (Denver is in both).
  assert.equal(core.pickTrip([l1, l2], [stop("seattle"), stop("boise"), stop("denver")], l2, l2), l1);
  // An edit of leg 2 that happens to share Denver stays leg 2.
  assert.equal(core.pickTrip([l1, l2], [stop("denver"), stop("phoenix"), stop("tucson")], l2, l2), l2);
  // Another trip's identical route doesn't steal it.
  const other = tripFor([stop("seattle"), stop("boise"), stop("denver")]);
  Object.assign(other, { id: "x", group: "h" });
  assert.equal(core.pickTrip([other, l2], [stop("seattle"), stop("boise"), stop("denver")], l2, l2), l2);
});

test("pickTrip: a single shared stop isn't enough to reuse an old trip", () => {
  const a = tripFor([stop("seattle"), stop("denver"), stop("chicago")]);
  assert.equal(core.pickTrip([a], [stop("seattle"), stop("portland")], null, null), null);
});

test("pickTrip: after a reload, this tab's trip wins", () => {
  const a = tripFor([stop("seattle"), stop("denver")]);
  const b = tripFor([stop("seattle"), stop("denver")]);
  b.id = "t2"; b.saved = true; b.updatedAt = 99;
  assert.equal(core.pickTrip([a, b], [stop("seattle"), stop("denver")], null, a), a);
  assert.equal(core.pickTrip([a, b], [stop("seattle"), stop("denver")], null, null), b); // saved preferred
});

test("swapping a stop for another keeps the nights it had", () => {
  const t = tripFor([stop("seattle"), stop("denver"), stop("chicago"), stop("newyork")]);
  setNights(t, { "Denver, Colorado": 2, "Chicago, Illinois": 1, "New York": 4 });
  t.stops[t.order[1]].leave = "10:00";
  // Denver -> Boise (same slot): 2 nights and its leave time carry over.
  core.applyStops(t, [stop("seattle"), stop("boise"), stop("chicago"), stop("newyork")]);
  assert.deepEqual(nightsOf(t), [0, 2, 1, 4]);
  assert.equal(t.stops[t.order[1]].leave, "10:00");
  // Last stop swapped too: New York's 4 nights go to Portland.
  core.applyStops(t, [stop("seattle"), stop("boise"), stop("chicago"), stop("portland")]);
  assert.deepEqual(nightsOf(t), [0, 2, 1, 4]);
  // Change Boise to 5, then put Denver back: Denver has its own 2 nights.
  t.stops[t.order[1]].nights = 5;
  core.applyStops(t, [stop("seattle"), stop("denver"), stop("chicago"), stop("portland")]);
  assert.deepEqual(nightsOf(t), [0, 2, 1, 4]);
});

test("a plain added stop still starts at 0, even after a removal elsewhere", () => {
  const t = tripFor([stop("seattle"), stop("denver"), stop("chicago"), stop("newyork")]);
  setNights(t, { "Denver, Colorado": 2, "Chicago, Illinois": 1, "New York": 4 });
  // Denver removed, Boise added after Chicago: not a swap.
  core.applyStops(t, [stop("seattle"), stop("chicago"), stop("boise"), stop("newyork")]);
  assert.deepEqual(nightsOf(t), [0, 1, 0, 4]);
});
