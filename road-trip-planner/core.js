// Road Trip Planner — core logic.
// Everything in here is plain logic with no chrome.* calls and no page access
// (apart from collectDurationItems, which only reads a DOM tree it is given),
// so it can be unit-tested with Node. content.js and popup.js use it as the
// global `RTPCore`; Node tests load it with require().

(function (root) {
  "use strict";

  const isNum = (v) => typeof v === "number" && isFinite(v);
  const hasLL = (s) => !!s && isNum(s.lat) && isNum(s.lng);

  // =========================================================================
  // 1. Google Maps URL parsing
  // =========================================================================

  // "@47.61,-122.33,9.5z" -> { lat, lng, zoom }
  function parseView(seg) {
    const m = /^@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?),(\d+(?:\.\d+)?)z/.exec(seg || "");
    return m ? { lat: +m[1], lng: +m[2], zoom: +m[3] } : null;
  }

  function decodeName(seg) {
    try { return decodeURIComponent(seg.replace(/\+/g, " ")).trim(); } catch { return seg.trim(); }
  }

  // Google's data= blob is a flattened protobuf: "!<field><type><value>".
  // Type "m" means "the next N tokens are this message's children".
  // Returns a tree of { f: field number, t: type letter, v: raw value, c: children }.
  function parseDataBlob(str) {
    const toks = String(str || "").split("!").filter(Boolean);
    let i = 0;
    function take(n) {
      const out = [];
      while (n > 0 && i < toks.length) {
        const m = /^(\d+)([a-z])(.*)$/.exec(toks[i++]);
        n--;
        if (!m) continue;
        const node = { f: +m[1], t: m[2], v: m[3], c: [] };
        if (node.t === "m") {
          const before = i;
          node.c = take(+node.v);
          n -= i - before;
        }
        out.push(node);
      }
      return out;
    }
    return take(Infinity);
  }

  // A stop entry looks like  !1m5!1m1!1s<placeId>!2m2!1d<lng>!2d<lat>
  // (note: 1d is longitude, 2d is latitude). A stop typed as plain text is !1m0.
  const looksLikeStop = (x) =>
    x.t === "m" && (x.c.length === 0 || x.c.some((y) => y.t === "m" && (y.f === 1 || y.f === 2)));

  function stopFromEntry(w) {
    const out = { placeId: "", lat: null, lng: null };
    const idMsg = w.c.find((y) => y.f === 1 && y.t === "m");
    const idNode = idMsg && idMsg.c.find((z) => z.f === 1 && z.t === "s");
    if (idNode && idNode.v) out.placeId = decodeName(idNode.v);
    const g = w.c.find((y) => y.f === 2 && y.t === "m");
    if (g) {
      const lng = g.c.find((z) => z.f === 1 && z.t === "d");
      const lat = g.c.find((z) => z.f === 2 && z.t === "d");
      if (lat && lng && isFinite(+lat.v) && isFinite(+lng.v)) { out.lat = +lat.v; out.lng = +lng.v; }
    }
    return out;
  }

  // Finds the repeated message holding 2+ stop entries, wherever it sits.
  function findStopEntries(nodes) {
    for (const n of nodes) {
      if (n.t !== "m") continue;
      const entries = n.c.filter((x) => x.f === 1 && x.t === "m");
      if (entries.length >= 2 && entries.every(looksLikeStop)) return entries.map(stopFromEntry);
      const deeper = findStopEntries(n.c);
      if (deeper) return deeper;
    }
    return null;
  }

  // The part of data= that describes the route itself. The start of the blob
  // (!3m1!4b1 ...) describes the map view and changes as you pan, so skip it.
  function routeDataOf(data) {
    const i = String(data || "").indexOf("!4m");
    return i >= 0 ? data.slice(i) : "";
  }

  // Parses a /maps/dir/ URL. Returns null for anything else.
  // { stops: [{ name, placeId, lat, lng }], view, data, routeData, detailsOpen }
  function parseRouteUrl(href) {
    let u;
    try { u = new URL(href); } catch { return null; }
    const m = /\/maps\/dir\/(.*)$/.exec(u.pathname);
    if (!m) return null;
    const boxes = [];
    let view = null, data = "", detailsOpen = false;
    for (const seg of m[1].split("/")) {
      if (seg.startsWith("@")) { view = parseView(seg); continue; }
      if (seg.startsWith("data=")) { data = seg.slice(5); continue; }
      if (/^am=/.test(seg)) { detailsOpen = seg === "am=t"; continue; }
      boxes.push(decodeName(seg));
    }
    while (boxes.length && !boxes[boxes.length - 1]) boxes.pop(); // trailing empty boxes

    const filled = [];
    boxes.forEach((n, i) => { if (n) filled.push(i); });
    const entries = data ? findStopEntries(parseDataBlob(data)) : null;
    const stops = filled.map((bi, k) => {
      let e = null;
      if (entries && entries.length === boxes.length) e = entries[bi];
      else if (entries && entries.length === filled.length) e = entries[k];
      const s = { name: boxes[bi], placeId: (e && e.placeId) || "", lat: e ? e.lat : null, lng: e ? e.lng : null };
      // A stop typed as raw coordinates, e.g. "47.61,-122.33".
      const ll = /^\s*(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$/.exec(s.name);
      if (ll && !hasLL(s)) { s.lat = +ll[1]; s.lng = +ll[2]; }
      return s;
    });
    return { stops, view, data, routeData: routeDataOf(data), detailsOpen };
  }

  // =========================================================================
  // 2. Stop identity and per-stop settings that survive route edits
  // =========================================================================

  function normName(s) {
    return String(s || "")
      .normalize("NFD").replace(/[̀-ͯ]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9,]+/g, " ")
      .replace(/\s*,\s*/g, ",")
      .trim();
  }
  const nameHead = (s) => normName(s).split(",")[0].trim();

  // One stable key per stop: place ID, else coordinates (~100 m), else name.
  function identityKey(stop) {
    if (stop.placeId) return "pid:" + stop.placeId;
    if (hasLL(stop)) return "ll:" + stop.lat.toFixed(3) + "," + stop.lng.toFixed(3);
    return "name:" + normName(stop.name);
  }
  // Same, with an occurrence count so a round trip's two "Home"s differ.
  function identityKeys(stops) {
    const seen = Object.create(null);
    return stops.map((s) => {
      const k = identityKey(s);
      seen[k] = (seen[k] || 0) + 1;
      return k + "#" + seen[k];
    });
  }

  function degApart(a, b) {
    const dLat = a.lat - b.lat;
    const dLng = (a.lng - b.lng) * Math.cos(((a.lat + b.lat) / 2) * Math.PI / 180);
    return Math.sqrt(dLat * dLat + dLng * dLng);
  }
  const NEAR = 0.0015; // ~150 m: "the same place" when there's no place ID
  // Two stops that can't be the same place, whatever their names say.
  function conflicts(a, b) {
    if (a.placeId && b.placeId && a.placeId !== b.placeId) return true;
    if (hasLL(a) && hasLL(b) && degApart(a, b) > 0.05) return true; // > ~5 km
    return false;
  }

  // Matching passes, strongest first.
  const PASSES = [
    (n, r) => !!n.placeId && n.placeId === r.placeId,
    (n, r) => !(n.placeId && r.placeId) && hasLL(n) && hasLL(r) && degApart(n, r) < NEAR,
    (n, r) => !conflicts(n, r) && !!normName(n.name) && normName(n.name) === normName(r.name),
    // Google renames short names after loading ("Austin, TX" -> "Austin, Texas").
    (n, r) => !conflicts(n, r) && !!nameHead(n.name) && nameHead(n.name) === nameHead(r.name) &&
      (!hasLL(n) || !hasLL(r) || degApart(n, r) < 0.3)
  ];

  // Pairs each new stop with at most one record. `records` is in preference
  // order (the trip's current stops first, then stops removed earlier), so
  // duplicates like a round trip's start and end keep their own settings.
  // Returns, for each new stop, the matched record index or -1.
  function matchStops(records, stops, opts) {
    const used = new Array(records.length).fill(false);
    const out = new Array(stops.length).fill(-1);
    for (const pass of PASSES) {
      stops.forEach((n, i) => {
        if (out[i] >= 0) return;
        for (let j = 0; j < records.length; j++) {
          if (!used[j] && pass(n, records[j])) { used[j] = true; out[i] = j; return; }
        }
      });
    }
    // A stop typed as text has no place ID or coordinates, and Google often
    // renames it once it resolves. If the stop count didn't change and exactly
    // that slot is unmatched, treat it as the same stop.
    if (opts && opts.positional && opts.prevOrderLength === stops.length) {
      stops.forEach((n, i) => {
        if (out[i] >= 0) return;
        const j = i; // records start with the previous order, so index i is slot i
        if (j < opts.prevOrderLength && !used[j] && !records[j].placeId && !hasLL(records[j])) {
          used[j] = true; out[i] = j;
        }
      });
    }
    return out;
  }

  function newTrip(id, defaults) {
    const d = defaults || {};
    const now = d.now || Date.now();
    return {
      id: id,
      v: 1,
      saved: false,
      name: "",
      url: "",
      createdAt: now,
      updatedAt: now,
      start: d.start || "",
      leave: d.leave || "07:00",
      maxHours: +d.maxHours || 0,
      stops: {},     // stop id -> { placeId, lat, lng, name, nights, leave, seen }
      order: [],     // stop ids in the route's current order
      nextStop: 1,
      gen: 0,
      group: "",     // saved trip (rtp.group.<id>) this route is a leg of
      follow: false, // starts when the previous leg ends (instead of `start`)
      legs: null,    // last known [{ seconds, meters }] for legsSig
      legsSig: "",
      total: null,
      source: "",
      summary: null
    };
  }

  // Applies the route's current stops to a trip: every stop still in the
  // route keeps its settings, re-added stops get theirs back, new ones start
  // empty. Mutates the trip and returns the stop ids in route order.
  function applyStops(trip, stops) {
    trip.gen = (trip.gen || 0) + 1;
    const prev = trip.order.filter((id) => trip.stops[id]);
    const others = Object.keys(trip.stops)
      .filter((id) => !prev.includes(id))
      .sort((a, b) => (trip.stops[b].seen || 0) - (trip.stops[a].seen || 0));
    const ids = prev.concat(others);
    const recs = ids.map((id) => trip.stops[id]);
    const match = matchStops(recs, stops, { positional: true, prevOrderLength: prev.length });
    const order = stops.map((s, i) => {
      let id;
      if (match[i] >= 0) id = ids[match[i]];
      else {
        id = "s" + trip.nextStop++;
        trip.stops[id] = { nights: 0, leave: "" };
      }
      const r = trip.stops[id];
      if (s.placeId) r.placeId = s.placeId;
      else if (r.placeId && !hasLL(s)) { /* keep what we knew */ }
      if (hasLL(s)) { r.lat = s.lat; r.lng = s.lng; }
      if (s.name) r.name = s.name;
      r.seen = trip.gen;
      return id;
    });
    trip.order = order;
    // Keep removed stops so re-adding them restores their settings, but cap it.
    const extra = Object.keys(trip.stops).filter((id) => !order.includes(id))
      .sort((a, b) => (trip.stops[b].seen || 0) - (trip.stops[a].seen || 0));
    extra.slice(40).forEach((id) => delete trip.stops[id]);
    return order;
  }

  // How many of `stops` are in the trip's current route.
  function sharedCount(trip, stops) {
    const recs = trip.order.map((id) => trip.stops[id]).filter(Boolean);
    return matchStops(recs, stops).filter((j) => j >= 0).length;
  }

  // Chooses which trip a route belongs to.
  //  - The trip already showing (or this tab's trip after a reload) is kept
  //    while it shares at least one stop with the route.
  //  - Otherwise the best stored trip is reused if it clearly is that route
  //    (2+ shared stops covering at least half of both).
  //  - Otherwise null: start a fresh trip.
  function pickTrip(trips, stops, current, linked) {
    if (current && sharedCount(current, stops) >= 1) return current;
    if (linked && sharedCount(linked, stops) >= 1) return linked;
    let best = null, bestScore = 0;
    for (const t of trips) {
      if (!t || !t.order || !t.order.length) continue;
      const shared = sharedCount(t, stops);
      if (shared < 2) continue;
      const score = shared / Math.max(stops.length, t.order.length);
      if (score < 0.5) continue;
      const better = score > bestScore ||
        (score === bestScore && best && ((t.saved && !best.saved) ||
          (t.saved === best.saved && (t.updatedAt || 0) > (best.updatedAt || 0))));
      if (!best || better) { best = t; bestScore = score; }
    }
    return best;
  }

  // =========================================================================
  // 3. Time zones and dates
  // =========================================================================

  const dtfCache = Object.create(null);
  function dtf(tz) {
    if (!dtfCache[tz]) {
      dtfCache[tz] = new Intl.DateTimeFormat("en-US", {
        timeZone: tz, hourCycle: "h23",
        year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", second: "2-digit"
      });
    }
    return dtfCache[tz];
  }
  function partsAt(ms, tz) {
    const p = {};
    for (const x of dtf(tz).formatToParts(new Date(ms))) p[x.type] = +x.value;
    return p;
  }
  // tz's offset from UTC at instant ms (local minus UTC, in ms).
  function tzOffset(ms, tz) {
    const p = partsAt(ms, tz);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second);
    return asUtc - Math.floor(ms / 1000) * 1000;
  }
  // "2027-06-08" + "07:00" in tz -> UTC ms. Handles daylight saving.
  function zonedToUtc(dateStr, timeStr, tz) {
    const [y, mo, d] = dateStr.split("-").map(Number);
    const [h, mi] = (timeStr || "00:00").split(":").map(Number);
    const guess = Date.UTC(y, mo - 1, d, h, mi);
    const off1 = tzOffset(guess - tzOffset(guess, tz), tz);
    return guess - off1;
  }
  const pad = (n) => String(n).padStart(2, "0");
  // UTC ms -> "YYYY-MM-DD" as seen in tz.
  function dateIn(ms, tz) {
    const p = partsAt(ms, tz);
    return p.year + "-" + pad(p.month) + "-" + pad(p.day);
  }
  function addDays(dateStr, n) {
    const [y, m, d] = dateStr.split("-").map(Number);
    const t = new Date(Date.UTC(y, m - 1, d + n));
    return t.getUTCFullYear() + "-" + pad(t.getUTCMonth() + 1) + "-" + pad(t.getUTCDate());
  }
  function daysBetween(a, b) {
    const pa = a.split("-").map(Number), pb = b.split("-").map(Number);
    return Math.round((Date.UTC(pb[0], pb[1] - 1, pb[2]) - Date.UTC(pa[0], pa[1] - 1, pa[2])) / 86400000);
  }
  const validDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || "");
  const validTime = (s) => /^\d{2}:\d{2}$/.test(s || "");

  // First moment at local time `hhmm` in tz that is after `ms`.
  function nextAt(ms, hhmm, tz) {
    const d = dateIn(ms, tz);
    let t = zonedToUtc(d, hhmm, tz);
    if (t <= ms) t = zonedToUtc(addDays(d, 1), hhmm, tz);
    return t;
  }

  // Works out when you leave and arrive everywhere.
  //   stops:  [{ lat, lng, nights, leave }]  (leave = per-stop "HH:MM" or "")
  //   legs:   [{ seconds }] per leg, or null if not known yet
  //   start:  "YYYY-MM-DD" (trip start, at stop 0's leave time)
  //   leave:  default "HH:MM" you leave each stop
  //   maxHours: optional cap on driving per day (0 = none)
  //   tzOf(lat, lng) -> IANA zone; fallbackTz used when a stop has no coordinates
  //   startAt / drivenStart: instead of `start`, an exact start time (ms) and the
  //     driving already done that day (s), used when a leg follows the previous one
  // Driving left over from a 0-night stop counts toward the same day's cap.
  function computeSchedule(o) {
    const n = o.stops.length;
    const tzOf = o.tzOf;
    const fallbackTz = o.fallbackTz || "UTC";
    const tz = [];
    for (let i = 0; i < n; i++) {
      const s = o.stops[i];
      let z = null;
      if (hasLL(s) && tzOf) { try { z = tzOf(s.lat, s.lng); } catch { z = null; } }
      tz.push(z || (i ? tz[i - 1] : fallbackTz));
    }
    const nights = o.stops.map((s, i) => (i === 0 ? 0 : Math.max(0, Math.floor(+s.nights || 0))));
    const leaveOf = (i) => (validTime(o.stops[i].leave) ? o.stops[i].leave : validTime(o.leave) ? o.leave : "07:00");
    const cap = o.maxHours > 0 ? Math.round(o.maxHours * 3600) : 0;
    const chained = typeof o.startAt === "number" && isFinite(o.startAt);
    const res = {
      tz, nights,
      arrive: new Array(n).fill(null),
      depart: new Array(n).fill(null),
      roadNights: new Array(Math.max(0, n - 1)).fill(0),
      drives: Array.from({ length: Math.max(0, n - 1) }, () => []), // per leg: [[from, to] ms] spells of driving
      dated: chained || validDate(o.start),
      startDate: chained ? dateIn(o.startAt, tz[0]) : validDate(o.start) ? o.start : "",
      endDate: "",
      days: 0,
      stayNights: nights.reduce((a, b) => a + b, 0),
      totalNights: 0,
      drivenEnd: 0   // driving done on the last day, for a leg that follows on
    };
    if (!o.legs || o.legs.length !== n - 1 || n < 2) { res.totalNights = res.stayNights; return res; }

    // Without a start date, still work out nights on the road from a stand-in date.
    let cur = chained ? o.startAt : zonedToUtc(res.dated ? o.start : "2001-01-01", leaveOf(0), tz[0]);
    res.depart[0] = cur;
    let drivenToday = chained ? Math.max(0, +o.drivenStart || 0) : 0;
    for (let i = 1; i < n; i++) {
      const legSec = Math.max(0, Math.round(o.legs[i - 1].seconds || 0));
      let remaining = legSec;
      if (cap) {
        while (drivenToday + remaining > cap) {
          const can = Math.max(0, cap - drivenToday);
          if (can > 0) res.drives[i - 1].push([cur, cur + can * 1000]);
          cur += can * 1000;
          remaining -= can;
          // Overnight somewhere along the leg: estimate where, for its time zone.
          const frac = legSec ? 1 - remaining / legSec : 0;
          const a = o.stops[i - 1], b = o.stops[i];
          let nz = tz[i - 1];
          if (hasLL(a) && hasLL(b) && tzOf) {
            try { nz = tzOf(a.lat + (b.lat - a.lat) * frac, a.lng + (b.lng - a.lng) * frac) || nz; } catch { /* keep */ }
          }
          cur = nextAt(cur, leaveOf(i - 1), nz);
          res.roadNights[i - 1]++;
          drivenToday = 0;
        }
      }
      if (remaining > 0) res.drives[i - 1].push([cur, cur + remaining * 1000]);
      cur += remaining * 1000;
      drivenToday += remaining;
      res.arrive[i] = cur;
      if (nights[i] > 0) {
        cur = zonedToUtc(addDays(dateIn(cur, tz[i]), nights[i]), leaveOf(i), tz[i]);
        drivenToday = 0;
      } else if (validTime(o.stops[i].leave)) {
        // 0 nights with its own leave time: wait until then if it's later today.
        const t = zonedToUtc(dateIn(cur, tz[i]), o.stops[i].leave, tz[i]);
        if (t > cur) cur = t;
      }
      res.depart[i] = cur;
    }
    res.drivenEnd = drivenToday;
    res.totalNights = res.stayNights + res.roadNights.reduce((a, b) => a + b, 0);
    if (res.dated) {
      const last = n - 1;
      res.endDate = addDays(dateIn(res.arrive[last], tz[last]), nights[last]);
      res.days = daysBetween(res.startDate, res.endDate) + 1;
    }
    return res;
  }

  // Schedules for the legs of a trip, in order. A leg with `follow` set starts
  // when the leg before it ends: at the last stop's leave time after its nights,
  // or straight away (same day, same driving cap) if it has 0 nights there.
  //   parts: [{ stops, legs, start, leave, maxHours, follow }]
  function chainSchedules(parts, opts) {
    const out = [];
    parts.forEach((p, k) => {
      const o = Object.assign({}, p, { tzOf: opts && opts.tzOf, fallbackTz: opts && opts.fallbackTz, startAt: null });
      let blocked = false;
      if (k > 0 && p.follow) {
        const prev = out[k - 1], last = prev.depart.length - 1;
        o.start = "";
        if (prev.dated && last > 0 && prev.depart[last] != null) {
          o.startAt = prev.depart[last];
          o.drivenStart = prev.drivenEnd;
        } else blocked = true; // the leg before has no dates yet
      }
      const sch = computeSchedule(o);
      sch.follows = k > 0 && !!p.follow;
      sch.blocked = blocked;
      out.push(sch);
    });
    return out;
  }

  // Week charts for the bubbles: which parts of which days the spells cover, in
  // time zone tz. One row per calendar week (Sunday first) the spells touch.
  // Returns [{ week: "YYYY-MM-DD" (its Sunday), days: [{ date, fills: [[from, to]] }] }]
  // where from/to are fractions of the day, 0 = midnight at the bottom of the bar.
  const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const dowOf = (d) => { const [y, m, dd] = d.split("-").map(Number); return new Date(Date.UTC(y, m - 1, dd)).getUTCDay(); };
  function weekBars(spells, tz, maxWeeks) {
    const byDate = Object.create(null);
    for (const [a, b] of spells || []) {
      if (!(b > a)) continue;
      for (let d = dateIn(a, tz); ; d = addDays(d, 1)) {
        const d0 = zonedToUtc(d, "00:00", tz), d1 = zonedToUtc(addDays(d, 1), "00:00", tz);
        if (d0 >= b) break;
        const from = Math.max(a, d0), to = Math.min(b, d1);
        if (to > from) (byDate[d] = byDate[d] || []).push([(from - d0) / (d1 - d0), (to - d0) / (d1 - d0)]);
      }
    }
    const dates = Object.keys(byDate).sort();
    if (!dates.length) return [];
    const weeks = [];
    for (let w = addDays(dates[0], -dowOf(dates[0])); w <= dates[dates.length - 1]; w = addDays(w, 7)) {
      weeks.push({ week: w, days: DOW.map((_, k) => { const date = addDays(w, k); return { date, fills: byDate[date] || [] }; }) });
    }
    return maxWeeks && weeks.length > maxWeeks ? weeks.slice(0, maxWeeks) : weeks;
  }

  // Whole days spent at stop i: the days between arriving and leaving, not
  // counting either one (those are driving days). 2 nights -> 1 full day.
  function fullDays(sch, i) {
    if (i <= 0) return 0;
    if (sch.arrive[i] == null || sch.depart[i] == null) return Math.max(0, (sch.nights[i] || 0) - 1);
    const d = daysBetween(dateIn(sch.arrive[i], sch.tz[i]), dateIn(sch.depart[i], sch.tz[i]));
    return Math.max(0, d - 1);
  }

  // =========================================================================
  // 4. Formatting (US style)
  // =========================================================================

  function fmtDur(sec) {
    const mins = Math.round(sec / 60);
    const d = Math.floor(mins / 1440), h = Math.floor((mins % 1440) / 60), m = mins % 60;
    if (d) return `${d * 24 + h} hr${m ? ` ${m} min` : ""}`;
    if (!h) return `${m} min`;
    return m ? `${h} hr ${m} min` : `${h} hr`;
  }
  const fmtMiles = (meters) => `${Math.round(meters / 1609.344).toLocaleString("en-US")} mi`;

  const fmtCache = Object.create(null);
  function fmtWith(key, opts) {
    if (!fmtCache[key]) fmtCache[key] = new Intl.DateTimeFormat("en-US", opts);
    return fmtCache[key];
  }
  // "Tue, Jun 8"
  function fmtDay(ms, tz) {
    return fmtWith("d|" + tz, { timeZone: tz, weekday: "short", month: "short", day: "numeric" }).format(new Date(ms));
  }
  // "4:30 PM PDT"
  function fmtTime(ms, tz) {
    return fmtWith("t|" + tz, { timeZone: tz, hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(new Date(ms));
  }
  // "Tue, Jun 8 · 4:30 PM PDT"
  const fmtWhen = (ms, tz) => `${fmtDay(ms, tz)} · ${fmtTime(ms, tz)}`;
  // "2027-06-08" -> "Tue, Jun 8"
  function fmtDateStr(s, withYear) {
    if (!validDate(s)) return "";
    const [y, m, d] = s.split("-").map(Number);
    const opts = { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" };
    if (withYear) opts.year = "numeric";
    return fmtWith("ds|" + !!withYear, opts).format(new Date(Date.UTC(y, m - 1, d)));
  }
  // "07:00" -> "7:00 AM"
  function fmtClock(hhmm) {
    if (!validTime(hhmm)) return "";
    let [h, m] = hhmm.split(":").map(Number);
    const ap = h >= 12 ? "PM" : "AM";
    h = h % 12 || 12;
    return `${h}:${pad(m)} ${ap}`;
  }
  const letter = (i) => (i < 26 ? String.fromCharCode(65 + i) : String(i + 1));

  // =========================================================================
  // 5. Reading Google's numbers from the Details view
  // =========================================================================

  // "2 hr 47 min (193 mi)", "33 hr (2,140 miles)", "1 day 2 hr (1,900 mi)"
  const DUR_RE = /^\s*((?:\d+\s*(?:days?|d|hr|hrs|h|min|mins)\s*)+)\(\s*([\d.,]+)\s*(mi|miles|km|ft|m)\s*\)\s*$/i;

  function parseDurationText(text) {
    const m = DUR_RE.exec(text || "");
    if (!m) return null;
    let sec = 0;
    m[1].replace(/(\d+)\s*(days?|d|hr|hrs|h|min|mins)\b/gi, (_, n, u) => {
      u = u.toLowerCase();
      sec += +n * (u[0] === "d" ? 86400 : u[0] === "h" ? 3600 : 60);
      return "";
    });
    const v = +m[2].replace(/,/g, "");
    const unit = m[3].toLowerCase();
    const meters = unit.startsWith("mi") ? v * 1609.344 : unit === "km" ? v * 1000 : unit === "ft" ? v * 0.3048 : v;
    return { sec, meters, hourOnly: !/min/i.test(m[1]) };
  }

  // Every innermost visible "X hr Y min (Z mi)" element under root, in page
  // order. Google's class names are scrambled, so elements are grouped by
  // "own class + parent class" instead of by any fixed name.
  function collectDurationItems(root, isVisible, skipSelector) {
    const items = [];
    for (const el of root.querySelectorAll("div,span,h1,h2,h3")) {
      const t = el.textContent;
      if (t.length > 60) continue;
      const d = parseDurationText(t);
      if (!d) continue;
      if ([...el.children].some((c) => DUR_RE.test(c.textContent))) continue;
      if (isVisible && !isVisible(el)) continue;
      if (skipSelector && el.closest(skipSelector)) continue;
      items.push(Object.assign(d, {
        header: !!el.closest("h1"),
        sig: String(el.className) + "|" + (el.parentElement ? String(el.parentElement.className) : "")
      }));
    }
    return items;
  }

  // Picks the per-leg totals from the collected lines:
  //   the group with one entry per leg where each entry equals the sum of the
  //   step lines just before it (Google rounds long legs to the hour);
  //   fallback: a group of one-per-leg entries adding up to the <h1> total;
  //   with a single leg, the <h1> total itself.
  function pickLegTotals(items, nLegs) {
    const header = items.find((x) => x.header) || null;
    const total = header ? { seconds: header.sec, meters: header.meters } : null;
    if (nLegs < 1) return null;
    if (nLegs === 1) return header ? { legs: [total], total } : null;

    const body = items.filter((x) => !x.header);
    body.forEach((x, i) => (x.idx = i));
    const groups = new Map();
    for (const x of body) {
      if (!groups.has(x.sig)) groups.set(x.sig, []);
      groups.get(x.sig).push(x);
    }
    const slack = (x) => (x.hourOnly ? 1800 : 30);
    const asResult = (g) => ({ legs: g.map((x) => ({ seconds: x.sec, meters: x.meters })), total });

    for (const g of groups.values()) {
      if (g.length !== nLegs) continue;
      let prev = -1, ok = true, steps = 0;
      for (const leg of g) {
        const between = body.slice(prev + 1, leg.idx);
        prev = leg.idx;
        if (!between.length) continue;
        steps += between.length;
        const sum = between.reduce((a, x) => a + x.sec, 0);
        const tol = Math.max(180, leg.sec * 0.03) + between.reduce((a, x) => a + slack(x), 0) + slack(leg);
        if (Math.abs(sum - leg.sec) > tol) { ok = false; break; }
      }
      if (ok && steps) return asResult(g);
    }
    if (header) {
      for (const g of groups.values()) {
        if (g.length !== nLegs) continue;
        const sum = g.reduce((a, x) => a + x.sec, 0);
        if (Math.abs(sum - header.sec) <= Math.max(900, header.sec * 0.04)) return asResult(g);
      }
    }
    return null;
  }

  // =========================================================================
  // 6. Map math: Web Mercator and a live camera estimate
  // =========================================================================

  // lat/lng -> world coordinates in [0, 1).
  function toWorld(lat, lng) {
    const s = Math.min(Math.max(Math.sin(lat * Math.PI / 180), -0.9999), 0.9999);
    return [(lng + 180) / 360, 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)];
  }
  const worldSize = (zoom) => 256 * Math.pow(2, zoom); // CSS px

  // A camera { x, y, zoom } in world coordinates, centred on the map canvas.
  function cameraFromView(v) {
    const w = toWorld(v.lat, v.lng);
    return { x: w[0], y: w[1], zoom: v.zoom };
  }
  // Screen position of world point w, given the canvas centre (cx, cy).
  function worldToScreen(cam, w, cx, cy) {
    const W = worldSize(cam.zoom);
    let dx = w[0] - cam.x;
    if (dx > 0.5) dx -= 1; else if (dx < -0.5) dx += 1; // date-line wrap
    return [cx + dx * W, cy + (w[1] - cam.y) * W];
  }
  // Moves the map content by (dx, dy) screen px (what a drag does).
  function panBy(cam, dx, dy) {
    const W = worldSize(cam.zoom);
    cam.x -= dx / W;
    cam.y -= dy / W;
    cam.x -= Math.floor(cam.x);
  }
  // Zooms to newZoom keeping the point under screen (ax, ay) fixed.
  function zoomAround(cam, newZoom, ax, ay, cx, cy) {
    const W0 = worldSize(cam.zoom), W1 = worldSize(newZoom);
    const px = cam.x + (ax - cx) / W0, py = cam.y + (ay - cy) / W0;
    cam.x = px - (ax - cx) / W1;
    cam.y = py - (ay - cy) / W1;
    cam.zoom = newZoom;
  }
  // How far Google zooms for one wheel event (measured on live Google Maps,
  // Dec 2026): a 100 px notch = +/-0.25, bigger single deltas grow slowly;
  // pinch (ctrl+wheel) = 0.01 per px.
  function wheelZoomDelta(deltaY, deltaMode, ctrlKey) {
    const d = deltaY * (deltaMode === 1 ? 33 : deltaMode === 2 ? 800 : 1);
    if (!d) return 0;
    if (ctrlKey) return Math.max(-2, Math.min(2, -d * 0.01));
    const a = Math.abs(d);
    const z = a <= 100 ? a * 0.0025 : 0.25 + 0.0625 * Math.log2(a / 100);
    return -Math.sign(d) * Math.min(z, 1);
  }

  // =========================================================================
  // 7. Saved trips: summaries, export and import
  // =========================================================================

  function tripSummary(trip, sched) {
    const names = trip.order.map((id) => (trip.stops[id] && trip.stops[id].name) || "?");
    const s = { stops: names, startDate: "", endDate: "", days: 0, nights: 0 };
    if (sched) {
      s.startDate = sched.startDate || "";
      s.endDate = sched.endDate || "";
      s.days = sched.days || 0;
      s.nights = sched.totalNights || 0;
    }
    return s;
  }

  // "Seattle → Denver → … → New York" (shortened when long)
  function stopsLine(names, max) {
    const short = (names || []).map((n) => String(n).split(",")[0].trim());
    max = max || 5;
    if (short.length <= max) return short.join(" → ");
    return short.slice(0, max - 2).concat("…", short.slice(-1)).join(" → ");
  }

  // A saved trip is a group of legs. Each leg is one Google Maps route, stored
  // as its own record (rtp.trip.<id>) with record.group pointing back here, so
  // a trip can have more stops than Google allows on one route.
  function newGroup(id, name, now) {
    const t = now || Date.now();
    return { id, v: 1, name: String(name || "My trip").slice(0, 80), legs: [], active: "", createdAt: t, updatedAt: t };
  }
  const legLabel = (rec, k) => (rec && rec.name) || `Leg ${k + 1}`;

  // Keeps groups and their leg records consistent: drops legs whose record is
  // gone or was taken out, adds saved records missing from their group, and
  // turns a saved record with no group (saved before legs existed, or from an
  // old export) into a one-leg trip. Changes the objects it's given; returns
  // what needs writing: { groups, records, removeGroups }.
  function repairGroups(records, groups) {
    const rec = Object.create(null), grp = Object.create(null);
    for (const r of records) rec[r.id] = r;
    for (const g of groups) grp[g.id] = g;
    const outG = new Map(), outR = new Map();
    for (const g of groups) {
      const seen = new Set();
      const keep = (g.legs || []).filter((id) => rec[id] && rec[id].group === g.id && !seen.has(id) && seen.add(id));
      if (!Array.isArray(g.legs) || keep.length !== g.legs.length) { g.legs = keep; outG.set(g.id, g); }
    }
    for (const r of records) {
      if (!r.saved) continue;
      let g = r.group && grp[r.group];
      if (!g) {
        g = grp["g" + r.id] || newGroup("g" + r.id, r.name || "Saved trip", r.createdAt);
        grp[g.id] = g;
        r.group = g.id;
        if (r.name === g.name) r.name = ""; // it was the trip's name, not the leg's
        outR.set(r.id, r);
      }
      if (!g.legs.includes(r.id)) { g.legs.push(r.id); outG.set(g.id, g); }
    }
    const removeGroups = Object.keys(grp).filter((id) => !grp[id].legs.length);
    for (const id of removeGroups) outG.delete(id);
    return { groups: [...outG.values()], records: [...outR.values()], removeGroups };
  }

  // Popup line for a trip: its legs, and dates from the first leg's start to
  // the last leg's end.
  function groupSummary(group, recById) {
    const legs = group.legs.map((id) => recById[id]).filter(Boolean);
    const sums = legs.map((r) => r.summary || tripSummary(r, null));
    const out = {
      legs: legs.map((r, k) => ({ id: r.id, name: legLabel(r, k), stops: sums[k].stops })),
      startDate: "", endDate: "", days: 0, nights: 0
    };
    if (sums.length && sums[0].startDate && sums[sums.length - 1].endDate) {
      out.startDate = sums[0].startDate;
      out.endDate = sums[sums.length - 1].endDate;
      out.days = daysBetween(out.startDate, out.endDate) + 1;
    }
    out.nights = sums.reduce((a, s) => a + (s.nights || 0), 0);
    return out;
  }

  function exportBundle(groups, trips, now) {
    return { app: "road-trip-planner", version: 2, exportedAt: new Date(now || Date.now()).toISOString(), groups, trips };
  }

  // Checks an imported file and returns { groups, trips } (or throws). Files
  // from before legs existed have no groups: each trip becomes a one-leg trip
  // (see repairGroups).
  function readImport(json) {
    const data = typeof json === "string" ? JSON.parse(json) : json;
    const list = Array.isArray(data) ? data : data && Array.isArray(data.trips) ? data.trips : null;
    if (!list) throw new Error("This file doesn't contain any trips.");
    const trips = [];
    for (const t of list) {
      if (!t || typeof t !== "object" || typeof t.id !== "string" || !t.stops || !Array.isArray(t.order)) continue;
      if (typeof t.url !== "string" || !/^https:\/\/(www\.)?google\.[a-z.]+\/maps\/dir\//.test(t.url)) continue;
      const clean = Object.assign(newTrip(t.id), t, { saved: true });
      clean.name = String(t.name || "").slice(0, 80);
      clean.group = typeof t.group === "string" ? t.group : "";
      if (!clean.group && !clean.name) clean.name = "Imported trip";
      trips.push(clean);
    }
    if (!trips.length) throw new Error("No valid trips found in this file.");
    const groups = [];
    for (const g of (data && Array.isArray(data.groups) ? data.groups : [])) {
      if (!g || typeof g.id !== "string" || !Array.isArray(g.legs)) continue;
      const clean = Object.assign(newGroup(g.id, g.name, g.createdAt), g);
      clean.name = String(g.name || "Imported trip").slice(0, 80);
      clean.legs = g.legs.filter((id) => typeof id === "string");
      groups.push(clean);
    }
    return { groups, trips };
  }

  // Merges imported records into existing ones (by id; newer wins). Works for
  // trips and groups alike. Returns { put: [records to store], added, updated, skipped }.
  function mergeImport(existing, imported) {
    const byId = Object.create(null);
    for (const t of existing) byId[t.id] = t;
    const res = { put: [], added: 0, updated: 0, skipped: 0 };
    for (const t of imported) {
      const cur = byId[t.id];
      if (!cur) { res.put.push(t); res.added++; }
      else if ((t.updatedAt || 0) > (cur.updatedAt || 0)) { res.put.push(t); res.updated++; }
      else res.skipped++;
    }
    return res;
  }

  const RTPCore = {
    parseView, parseDataBlob, findStopEntries, parseRouteUrl, routeDataOf,
    normName, identityKey, identityKeys, matchStops, newTrip, applyStops, sharedCount, pickTrip,
    tzOffset, zonedToUtc, dateIn, addDays, daysBetween, nextAt, computeSchedule, chainSchedules, fullDays,
    weekBars, DOW,
    validDate, validTime,
    fmtDur, fmtMiles, fmtDay, fmtTime, fmtWhen, fmtDateStr, fmtClock, letter,
    DUR_RE, parseDurationText, collectDurationItems, pickLegTotals,
    toWorld, worldSize, cameraFromView, worldToScreen, panBy, zoomAround, wheelZoomDelta,
    tripSummary, stopsLine, newGroup, legLabel, repairGroups, groupSummary, exportBundle, readImport, mergeImport
  };
  if (typeof module !== "undefined" && module.exports) module.exports = RTPCore;
  else root.RTPCore = RTPCore;
})(typeof globalThis !== "undefined" ? globalThis : this);
