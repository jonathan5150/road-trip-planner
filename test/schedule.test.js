const test = require("node:test");
const assert = require("node:assert/strict");
const { core, tzlookup, P } = require("./helpers");

const H = 3600;
const sched = (stops, legHours, opts) =>
  core.computeSchedule(Object.assign({
    stops: stops.map((s) => Object.assign({ lat: s.lat, lng: s.lng, nights: 0, leave: "" }, s)),
    legs: legHours ? legHours.map((h) => ({ seconds: Math.round(h * H) })) : null,
    start: "2027-06-01",
    leave: "07:00",
    maxHours: 0,
    tzOf: tzlookup
  }, opts || {}));
const utc = (y, mo, d, h, mi) => Date.UTC(y, mo - 1, d, h, mi || 0);

test("time zones come from coordinates", () => {
  const s = sched([P.seattle, P.denver, P.chicago, P.newyork, P.phoenix], [20, 15, 12, 35]);
  assert.deepEqual(s.tz, ["America/Los_Angeles", "America/Denver", "America/Chicago", "America/New_York", "America/Phoenix"]);
});

test("simple leg: leave 7:00 AM PDT, 3 hr -> arrive 10:00 AM PDT", () => {
  const s = sched([P.seattle, P.portland], [3]);
  assert.equal(s.depart[0], utc(2027, 6, 1, 14));
  assert.equal(s.arrive[1], utc(2027, 6, 1, 17));
  assert.equal(core.fmtWhen(s.arrive[1], s.tz[1]), "Tue, Jun 1 · 10:00 AM PDT");
});

test("crossing a time zone, no daily limit: arrival lands on a later date, in the destination's time", () => {
  const s = sched([P.seattle, P.denver], [20]);
  assert.equal(s.arrive[1], utc(2027, 6, 2, 10));
  assert.equal(core.fmtWhen(s.arrive[1], s.tz[1]), "Wed, Jun 2 · 4:00 AM MDT");
  assert.deepEqual(s.roadNights, [0]);
});

test("max driving per day splits a long leg: drive 10 hr, sleep, continue at the leave time", () => {
  const s = sched([P.seattle, P.denver], [20], { maxHours: 10 });
  assert.deepEqual(s.roadNights, [1]);
  // Overnight near the leg's midpoint (Idaho, Mountain time): leave 7:00 AM MDT, +10 hr.
  assert.equal(tzlookup(43.67, -113.66), "America/Boise");
  assert.equal(s.arrive[1], utc(2027, 6, 2, 23));
  assert.equal(core.fmtWhen(s.arrive[1], s.tz[1]), "Wed, Jun 2 · 5:00 PM MDT");
});

test("a leg that is an exact multiple of the limit doesn't add an extra night", () => {
  const s = sched([P.seattle, P.chicago], [33], { maxHours: 11 });
  assert.deepEqual(s.roadNights, [2]);
});

test("a leg shorter than the limit is untouched", () => {
  const s = sched([P.seattle, P.portland], [3], { maxHours: 8 });
  assert.deepEqual(s.roadNights, [0]);
  assert.equal(s.arrive[1], utc(2027, 6, 1, 17));
});

test("daylight saving starts overnight: next morning's 7:00 AM is PDT, not PST", () => {
  const s = sched([P.seattle, { ...P.portland, nights: 1 }, P.seattle], [3, 3], { start: "2027-03-13" });
  assert.equal(s.depart[0], utc(2027, 3, 13, 15)); // 7:00 PST
  assert.equal(s.arrive[1], utc(2027, 3, 13, 18));
  assert.equal(s.depart[1], utc(2027, 3, 14, 14)); // 7:00 PDT
  assert.equal(core.fmtWhen(s.arrive[2], s.tz[2]), "Sun, Mar 14 · 10:00 AM PDT");
});

test("daylight saving ends: 7:00 AM PST on Nov 7, 2027", () => {
  const s = sched([P.seattle, { ...P.portland, nights: 1 }, P.seattle], [3, 3], { start: "2027-11-06" });
  assert.equal(s.depart[1], utc(2027, 11, 7, 15));
});

test("Arizona has no daylight saving", () => {
  const s = sched([P.denver, P.phoenix], [12]);
  assert.match(core.fmtTime(s.arrive[1], s.tz[1]), /MST$/);
  // 7:00 MDT = 13:00 UTC, +12 hr = 01:00 UTC = 6:00 PM MST
  assert.equal(core.fmtWhen(s.arrive[1], s.tz[1]), "Tue, Jun 1 · 6:00 PM MST");
});

test("0 nights: continue the same day, no invented rest", () => {
  const s = sched([P.seattle, P.portland, P.boise], [3, 7]);
  assert.equal(s.depart[1], s.arrive[1]);
  assert.equal(s.arrive[2], utc(2027, 6, 2, 0)); // 7 AM PDT + 10 hr = 5 PM PDT = 6 PM MDT
  assert.equal(core.fmtWhen(s.arrive[2], s.tz[2]), "Tue, Jun 1 · 6:00 PM MDT");
});

test("0 nights with its own leave time waits until then", () => {
  const s = sched([P.seattle, { ...P.portland, leave: "13:00" }, P.boise], [3, 7]);
  assert.equal(s.depart[1], utc(2027, 6, 1, 20)); // 1:00 PM PDT
});

test("departure after nights uses that stop's own leave time", () => {
  const s = sched([P.seattle, { ...P.denver, nights: 2, leave: "09:30" }, P.chicago], [20, 15]);
  assert.equal(s.depart[1], utc(2027, 6, 4, 15, 30)); // Jun 4, 9:30 MDT
});

test("driving before a 0-night stop counts toward that day's limit", () => {
  const s = sched([P.seattle, P.portland, P.boise], [3, 7], { maxHours: 8 });
  assert.deepEqual(s.roadNights, [0, 1]);
  // 3 hr + 5 hr on day one, overnight 5/7 of the way to Boise, then 7 AM local + 2 hr.
  const f = 5 / 7;
  const nightTz = tzlookup(P.portland.lat + (P.boise.lat - P.portland.lat) * f, P.portland.lng + (P.boise.lng - P.portland.lng) * f);
  assert.equal(nightTz, "America/Los_Angeles"); // eastern Oregon, still Pacific time
  assert.equal(s.arrive[2], core.zonedToUtc("2027-06-02", "07:00", nightTz) + 2 * H * 1000);
  assert.equal(core.fmtWhen(s.arrive[2], s.tz[2]), "Wed, Jun 2 · 10:00 AM MDT");
});

test("trip end date, days and nights", () => {
  const s = sched([P.seattle, { ...P.denver, nights: 2 }, P.chicago], [20, 15]);
  assert.equal(s.endDate, "2027-06-04"); // arrive Chicago 11 PM CDT Jun 4
  assert.equal(s.days, 4);
  assert.equal(s.totalNights, 2);
  const s2 = sched([P.seattle, { ...P.denver, nights: 2 }, { ...P.chicago, nights: 3 }], [20, 15], { maxHours: 10 });
  assert.equal(s2.totalNights, 2 + 3 + 1 + 1);
});

test("no start date: no dates, but nights on the road are still counted", () => {
  const s = sched([P.seattle, P.denver], [20], { start: "", maxHours: 10 });
  assert.equal(s.dated, false);
  assert.deepEqual(s.roadNights, [1]);
  assert.equal(s.endDate, "");
});

test("no leg times yet: nothing is scheduled", () => {
  const s = sched([P.seattle, P.denver], null);
  assert.deepEqual(s.arrive, [null, null]);
});

test("a stop without coordinates borrows the previous stop's time zone", () => {
  const s = sched([P.seattle, { name: "somewhere", lat: null, lng: null }], [2]);
  assert.equal(s.tz[1], "America/Los_Angeles");
});

test("zonedToUtc / dateIn round trip across zones", () => {
  const t = core.zonedToUtc("2027-07-04", "07:00", "America/New_York");
  assert.equal(t, utc(2027, 7, 4, 11));
  assert.equal(core.dateIn(t, "Pacific/Honolulu"), "2027-07-04");
  assert.equal(core.dateIn(utc(2027, 7, 5, 2), "America/Los_Angeles"), "2027-07-04");
});

test("formatting", () => {
  assert.equal(core.fmtDur(2 * H + 47 * 60), "2 hr 47 min");
  assert.equal(core.fmtDur(33 * H), "33 hr");
  assert.equal(core.fmtDur(50 * 60), "50 min");
  assert.equal(core.fmtDur(47 * H + 5 * 60), "47 hr 5 min");
  assert.equal(core.fmtMiles(3099 * 1609.344), "3,099 mi");
  assert.equal(core.fmtClock("07:00"), "7:00 AM");
  assert.equal(core.fmtClock("16:30"), "4:30 PM");
  assert.equal(core.fmtClock("00:15"), "12:15 AM");
  assert.equal(core.fmtDateStr("2027-06-08"), "Tue, Jun 8");
  assert.equal(core.fmtDateStr("2027-06-08", true), "Tue, Jun 8, 2027");
});

test("full days at a stop leave out the arrival and departure days", () => {
  const s = sched([P.seattle, P.portland, P.boise], [3, 7], { });
  assert.equal(core.fullDays(s, 1), 0);
  const s2 = sched([P.seattle, Object.assign({}, P.portland, { nights: 3 }), Object.assign({}, P.boise, { nights: 1 })], [3, 7]);
  assert.equal(core.fullDays(s2, 1), 2);
  assert.equal(core.fullDays(s2, 2), 0);
  assert.equal(core.fullDays(s2, 0), 0);
  // Without drive times yet: nights - 1.
  const s3 = sched([P.seattle, Object.assign({}, P.portland, { nights: 4 })], null);
  assert.equal(core.fullDays(s3, 1), 3);
});

const part = (stops, legHours, extra) => Object.assign({
  stops: stops.map((s) => Object.assign({ lat: s.lat, lng: s.lng, nights: 0, leave: "" }, s)),
  legs: legHours ? legHours.map((h) => ({ seconds: Math.round(h * H) })) : null,
  start: "", leave: "07:00", maxHours: 0
}, extra || {});

test("a following leg starts when the one before ends (after the last stop's nights)", () => {
  const out = core.chainSchedules([
    part([P.seattle, Object.assign({}, P.boise, { nights: 2 })], [7], { start: "2027-06-01" }),
    part([P.boise, P.seattle], [7], { follow: true })
  ], { tzOf: tzlookup });
  // Arrive Boise Jun 1 3:00 PM MDT, 2 nights, leave Jun 3 at 7:00 AM MDT.
  assert.equal(core.fmtWhen(out[1].depart[0], out[1].tz[0]), "Thu, Jun 3 · 7:00 AM MDT");
  assert.equal(out[1].startDate, "2027-06-03");
  assert.equal(core.fmtWhen(out[1].arrive[1], out[1].tz[1]), "Thu, Jun 3 · 1:00 PM PDT");
  assert.equal(out[1].endDate, "2027-06-03");
});

test("with 0 nights at the end of a leg the next leg carries on the same day, same driving cap", () => {
  const out = core.chainSchedules([
    part([P.seattle, P.portland], [3], { start: "2027-06-01", maxHours: 8 }),
    part([P.portland, P.boise], [7], { follow: true, maxHours: 8 })
  ], { tzOf: tzlookup });
  // 3 h driven already, so only 5 more today: one night on the road.
  assert.equal(out[1].depart[0], out[0].arrive[1]);
  assert.deepEqual(out[1].roadNights, [1]);
});

test("a following leg waits for the leg before to have dates; an unchained leg uses its own date", () => {
  const out = core.chainSchedules([
    part([P.seattle, P.portland], null, { start: "2027-06-01" }),
    part([P.portland, P.boise], [7], { follow: true }),
    part([P.denver, P.chicago], [15], { start: "2027-07-01" })
  ], { tzOf: tzlookup });
  assert.equal(out[1].blocked, true);
  assert.equal(out[1].dated, false);
  assert.equal(out[2].startDate, "2027-07-01");
});

test("driving spells: one per day of driving, split at the daily limit", () => {
  const s = sched([P.seattle, P.denver], [20], { maxHours: 10 });
  assert.equal(s.drives[0].length, 2);
  assert.equal(s.drives[0][0][0], s.depart[0]);
  assert.equal(s.drives[0][0][1] - s.drives[0][0][0], 10 * H * 1000);
  assert.equal(s.drives[0][1][1], s.arrive[1]);
});

test("week bars: noon Tuesday to noon Wednesday fills the top of Tue and the bottom of Wed", () => {
  const tz = "America/Denver";
  const a = core.zonedToUtc("2027-06-01", "12:00", tz), b = core.zonedToUtc("2027-06-02", "12:00", tz);
  const w = core.weekBars([[a, b]], tz);
  assert.equal(w.length, 1);
  assert.equal(w[0].week, "2027-05-30"); // the Sunday
  assert.deepEqual(w[0].days[2], { date: "2027-06-01", fills: [[0.5, 1]] });
  assert.deepEqual(w[0].days[3], { date: "2027-06-02", fills: [[0, 0.5]] });
  assert.deepEqual(w[0].days[4].fills, []);
});

test("week bars: a stay across Saturday night shows two weeks", () => {
  const tz = "America/Chicago";
  const w = core.weekBars([[core.zonedToUtc("2027-06-05", "18:00", tz), core.zonedToUtc("2027-06-07", "07:00", tz)]], tz);
  assert.deepEqual(w.map((x) => x.week), ["2027-05-30", "2027-06-06"]);
  assert.deepEqual(w[1].days[0].fills, [[0, 1]]); // all of Sunday
  assert.equal(core.weekBars([], tz).length, 0);
});
