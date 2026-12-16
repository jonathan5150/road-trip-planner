const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { JSDOM } = require("jsdom");
const { core } = require("./helpers");

const H = 3600, MI = 1609.344;
const doc = (html) => new JSDOM(`<!doctype html><body>${html}</body>`).window.document;
const read = (html, nLegs) =>
  core.pickLegTotals(core.collectDurationItems(doc(html).body, () => true, ".rtp-panel, .rtp-bubbles"), nLegs);

// Builds a Details view: legs = [{ total, steps: [...] }] as Google's text.
function details(header, legs, opts) {
  const o = opts || {};
  let html = `<div role="main"><h1 class="h"><span class="hs">${header}</span></h1>`;
  for (const leg of legs) {
    html += `<div class="leg">`;
    for (const s of leg.steps || []) html += `<div class="stp"><span class="sl">${s}</span></div>`;
    html += `<div class="lh"><div class="lt">${leg.total}</div></div></div>`;
  }
  if (o.extra) html += o.extra;
  return html + `</div>`;
}

test("parses Google's duration lines", () => {
  assert.deepEqual(core.parseDurationText("2 hr 47 min (193 mi)"), { sec: 2 * H + 47 * 60, meters: 193 * MI, hourOnly: false });
  assert.deepEqual(core.parseDurationText("83 hr (5,540 miles)"), { sec: 83 * H, meters: 5540 * MI, hourOnly: true });
  assert.equal(core.parseDurationText("1 day 2 hr (1,900 mi)").sec, 26 * H);
  assert.equal(core.parseDurationText("12 min (800 ft)").meters, 800 * 0.3048);
  assert.equal(core.parseDurationText("via I-80 E"), null);
});

test("fixture: 4 stops, picks the leg totals that match their step lines and ignores decoys", () => {
  const html = fs.readFileSync(path.join(__dirname, "fixtures", "details-4stops.html"), "utf8");
  const r = read(html, 3);
  assert.ok(r);
  assert.deepEqual(r.legs.map((l) => l.seconds), [19 * H + 37 * 60, 14 * H + 25 * 60, 12 * H + 30 * 60]);
  assert.deepEqual(r.legs.map((l) => Math.round(l.meters / MI)), [1316, 1003, 790]);
  // The trip total is Google's header, a bit more than the legs add up to.
  assert.equal(r.total.seconds, 47 * H);
  assert.equal(Math.round(r.total.meters / MI), 3099);
});

test("long legs rounded to whole hours still match their steps", () => {
  const html = details("83 hr (5,540 miles)", [
    { total: "2 hr 59 min (196 mi)", steps: ["2 hr 47 min (193 mi)", "12 min (3 mi)"] },
    { total: "33 hr (2,140 miles)", steps: ["12 hr 20 min (800 mi)", "20 hr 27 min (1,340 mi)"] },
    { total: "47 hr (3,204 miles)", steps: ["23 hr 40 min (1,600 mi)", "23 hr 35 min (1,604 mi)"] }
  ]);
  const r = read(html, 3);
  assert.deepEqual(r.legs.map((l) => l.seconds), [2 * H + 59 * 60, 33 * H, 47 * H]);
});

test("fallback: no step lines, but the leg totals add up to the header", () => {
  const html = details("20 hr (1,300 miles)", [
    { total: "8 hr 10 min (520 mi)" },
    { total: "11 hr 45 min (780 mi)" }
  ]);
  const r = read(html, 2);
  assert.deepEqual(r.legs.map((l) => l.seconds), [8 * H + 10 * 60, 11 * H + 45 * 60]);
});

test("one leg: the header is the leg", () => {
  const r = read(details("3 hr 5 min (174 mi)", [{ total: "3 hr 5 min (174 mi)", steps: ["3 hr 5 min (174 mi)"] }]), 1);
  assert.deepEqual(r.legs, [{ seconds: 3 * H + 5 * 60, meters: 174 * MI }]);
});

test("wrong number of legs (route still loading) -> null, so we retry", () => {
  const html = details("20 hr (1,300 miles)", [
    { total: "8 hr 10 min (520 mi)", steps: ["8 hr 10 min (520 mi)"] },
    { total: "11 hr 45 min (780 mi)", steps: ["11 hr 45 min (780 mi)"] }
  ]);
  assert.equal(read(html, 3), null);
});

test("a group whose entries don't match the step sums is rejected", () => {
  const html = details("20 hr (1,300 miles)", [
    { total: "5 hr (300 mi)", steps: ["4 hr 10 min (220 mi)", "4 hr (300 mi)"] },
    { total: "5 hr (300 mi)", steps: ["6 hr 45 min (380 mi)", "5 hr (400 mi)"] }
  ]);
  assert.equal(read(html, 2), null);
});
