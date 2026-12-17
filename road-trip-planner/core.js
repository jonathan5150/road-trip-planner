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
      stops: {},     // stop id -> { placeId, lat, lng, name, nights, leave, seen, note }
      driveNotes: {}, // "<from stop id>><to stop id>" -> your notes about that drive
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
    const fresh = new Set();
    const order = stops.map((s, i) => {
      let id;
      if (match[i] >= 0) id = ids[match[i]];
      else {
        id = "s" + trip.nextStop++;
        trip.stops[id] = { nights: 0, leave: "" };
        fresh.add(id);
      }
      const r = trip.stops[id];
      if (s.placeId) r.placeId = s.placeId;
      else if (r.placeId && !hasLL(s)) { /* keep what we knew */ }
      if (hasLL(s)) { r.lat = s.lat; r.lng = s.lng; }
      if (s.name) r.name = s.name;
      r.seen = trip.gen;
      return id;
    });
    inheritReplaced(trip, prev, order, fresh);
    trip.order = order;
    // Keep removed stops so re-adding them restores their settings, but cap it.
    const extra = Object.keys(trip.stops).filter((id) => !order.includes(id))
      .sort((a, b) => (trip.stops[b].seen || 0) - (trip.stops[a].seen || 0));
    extra.slice(40).forEach((id) => delete trip.stops[id]);
    return order;
  }

  // A new stop that takes the place of one you removed (same spot in the
  // route: between the same two stops that stayed) keeps the removed stop's
  // nights and leave time. Several swapped in one gap pair up in order.
  function inheritReplaced(trip, prev, order, fresh) {
    if (!fresh.size || !prev.length) return;
    const kept = new Set(order.filter((id) => !fresh.has(id) && prev.includes(id)));
    let i = 0;
    while (i < order.length) {
      if (!fresh.has(order[i])) { i++; continue; }
      let j = i;
      while (j < order.length && fresh.has(order[j])) j++;
      const left = i > 0 ? order[i - 1] : null, right = j < order.length ? order[j] : null;
      const pl = left == null ? -1 : kept.has(left) ? prev.indexOf(left) : NaN;
      const pr = right == null ? prev.length : kept.has(right) ? prev.indexOf(right) : NaN;
      if (pl < pr) {
        const gone = prev.slice(pl + 1, pr).filter((id) => !order.includes(id));
        order.slice(i, j).forEach((id, k) => {
          const old = gone[k] && trip.stops[gone[k]];
          if (!old) return;
          trip.stops[id].nights = old.nights || 0;
          trip.stops[id].leave = old.leave || "";
        });
      }
      i = j;
    }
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
  //  But first: a saved leg of that trip that is exactly this route is that
  //  leg (Back after switching legs, or a leg's own link).
  function pickTrip(trips, stops, current, linked) {
    const home = current || linked;
    const exact = (t) => t && t.order && t.order.length === stops.length && sharedCount(t, stops) === stops.length;
    if (home && home.group && !exact(home)) {
      const leg = trips.find((t) => t && t !== home && t.id !== home.id && t.group === home.group && exact(t));
      if (leg) return leg;
    }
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

  // What stop i's week chart shows (times in ms):
  //   { kind: "stay" }  blue: from arriving to leaving
  //   { kind: "drive" } driving in, on the arrival day, and driving on,
  //                     until it ends (a late drive adds the next day)
  // o: { prevArrive (a following leg's first stop), hasLeave, tripStart, tripEnd }
  function stopChartItems(sch, i, o) {
    o = o || {};
    const tz = sch.tz[i], last = sch.arrive.length - 1, out = [];
    const dayOf = (t) => { const d = dateIn(t, tz); return [zonedToUtc(d, "00:00", tz), zonedToUtc(addDays(d, 1), "00:00", tz)]; };
    const arr = i === 0 ? o.prevArrive : sch.arrive[i];
    const dep = o.hasLeave ? sch.depart[i] : null;
    if (i > 0 && arr != null && sch.depart[i - 1] != null) {
      const a = Math.max(dayOf(arr)[0], sch.depart[i - 1]);
      if (arr > a) out.push({ kind: "drive", a, b: arr });
    }
    if (!o.tripStart && arr != null) {
      const b = dep != null ? dep : arr;
      if (b > arr) out.push({ kind: "stay", a: arr, b });
      else if (!o.tripEnd && !out.length) out.push({ kind: "stay", a: arr, b: arr + 30 * 60e3 });
    }
    if (dep != null && i < last && sch.arrive[i + 1] != null) {
      const b = sch.arrive[i + 1]; // the whole drive on, past midnight too
      if (b > dep) out.push({ kind: "drive", a: dep, b });
    }
    return out;
  }

  // HTML pieces shared by the map bubbles (content.js) and the picture export
  // (options.js), so both look the same.
  const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  // A week chart: 7 bars (S M T W T F S), midnight at the bottom; blue = the
  // time spent there, gray (or the style picked in settings) = driving in on
  // the arrival day and driving on until that drive ends. A stay or drive that
  // goes past Saturday midnight shows the full first week, a thin line, then
  // just the days after it (Sunday on, at most a week of them). Days with
  // nothing on them are faded.
  //   items: stopChartItems ({ kind: "stay" | "drive", a, b })
  function weekChartHtml(items, tz) {
    const weeks = new Map(); // week start date -> per weekday [{ a, b, drive }]
    for (const it of items) {
      for (const w of weekBars([[it.a, it.b]], tz)) {
        if (!weeks.has(w.week)) weeks.set(w.week, DOW.map(() => []));
        w.days.forEach((d, k) => { for (const [x, y] of d.fills) weeks.get(w.week)[k].push({ a: x, b: y, drive: it.kind === "drive" }); });
      }
    }
    if (!weeks.size) return "";
    const order = [...weeks.keys()].sort();
    // Every day from the first week's Sunday on, in order (missing weeks empty).
    const slots = [];
    for (let w = order[0]; w <= order[order.length - 1]; w = addDays(w, 7)) {
      const wk = weeks.get(w) || DOW.map(() => []);
      wk.forEach((f) => slots.push(f));
    }
    let lastUsed = 0;
    slots.forEach((f, n) => { if (f.length) lastUsed = n; });
    const end = Math.min(lastUsed, 13); // the first week, then at most 7 more days
    const day = (f, n) => {
      let bars = "";
      for (const x of f) {
        const cls = x.drive ? ` class="rtp-wk-drive"` : "";
        bars += `<i${cls} style="bottom:${(x.a * 100).toFixed(1)}%;height:${((x.b - x.a) * 100).toFixed(1)}%"></i>`;
      }
      return `<div class="rtp-wk-day${bars ? "" : " rtp-wk-off"}"><div class="rtp-wk-bar">${bars}</div><span>${DOW[n % 7][0]}</span></div>`;
    };
    let days = "";
    for (let n = 0; n <= Math.max(6, end); n++) {
      if (n === 7) days += `<i class="rtp-wk-split" title="Next week"></i>`;
      days += day(slots[n], n);
    }
    const title = order.slice(0, end >= 7 ? 2 : 1).map((w) => "Week of " + fmtDateStr(w)).join(", then ");
    return `<div class="rtp-wk-wrap" title="${escHtml(title)}">${days}</div>`;
  }

  // "Arrive / Tue / Jun 1 / 9:46 AM PDT": one row, each part in its own column;
  // the zone sits small on the time's baseline.
  function whenRowHtml(label, t, tz, cls) {
    const [day, date] = fmtDay(t, tz).split(", ");
    const tm = fmtTime(t, tz), m = /^(.*\d\s*[AP]M)\s+(.+)$/i.exec(tm);
    const time = m ? `${escHtml(m[1])}<small class="rtp-b-tz">${escHtml(m[2])}</small>` : escHtml(tm);
    return `<span class="${cls}">${label}</span><span class="${cls}">${escHtml(day)}</span>` +
      `<span class="${cls}">${escHtml(date || "")}</span><span class="${cls} rtp-b-t">${time}</span>`;
  }

  // A Google Maps directions link for these stops ({ name, placeId, lat, lng }),
  // the way Google writes them: names in the path, place IDs and coordinates in
  // data= so each stop is the exact place, and a view that fits them all.
  const GOOGLE_MAX_PLACES = 10; // Google Maps takes a start and up to 9 more places
  function dirUrlFor(stops) {
    const names = stops.map((s) => encodeURIComponent(String(s.name || (hasLL(s) ? `${s.lat},${s.lng}` : ""))).replace(/%20/g, "+").replace(/%2C/g, ","));
    const entries = stops.map((s) => {
      if (!s.placeId && !hasLL(s)) return "!1m0";
      let inner = "", count = 0;
      if (s.placeId) { inner += "!1m1!1s" + s.placeId; count += 2; }
      if (hasLL(s)) { inner += "!2m2!1d" + s.lng + "!2d" + s.lat; count += 3; }
      return "!1m" + count + inner;
    });
    const body = entries.join("");
    const nTok = body.split("!").filter(Boolean).length;
    const ll = stops.filter(hasLL);
    let view = "";
    if (ll.length) {
      const lats = ll.map((s) => s.lat), lngs = ll.map((s) => s.lng);
      const span = Math.max(Math.max(...lats) - Math.min(...lats), (Math.max(...lngs) - Math.min(...lngs)) * 0.7, 0.01);
      const zoom = Math.max(3, Math.min(12, Math.floor(Math.log2(300 / span))));
      const c = [(Math.max(...lats) + Math.min(...lats)) / 2, (Math.max(...lngs) + Math.min(...lngs)) / 2];
      view = `@${c[0].toFixed(6)},${c[1].toFixed(6)},${zoom}z/`;
    }
    return "https://www.google.com/maps/dir/" + names.join("/") + "/" + view + "data=!4m" + (nTok + 1) + "!4m" + nTok + body + "?entry=ttu";
  }

  // Links for a saved trip (its leg records, in order): one link for the whole
  // trip when all its places fit in one Google route, else one per leg.
  //   { whole: url | "", legs: [{ id, name, url, places }], places }
  function tripLinks(recs) {
    const all = [];
    const legs = recs.map((r, k) => {
      const stops = r.order.map((id) => r.stops[id]).filter(Boolean);
      stops.forEach((s, i) => {
        // A leg that carries on from the one before starts where it ended.
        if (i === 0 && all.length && samePlace(all[all.length - 1], s)) return;
        all.push(s);
      });
      return { id: r.id, name: legLabel(r, k), url: r.url || dirUrlFor(stops), places: stops.length };
    });
    return { whole: all.length <= GOOGLE_MAX_PLACES ? (recs.length === 1 && recs[0].url ? recs[0].url : dirUrlFor(all)) : "", legs, places: all.length };
  }

  // The same place (a round trip's start and end): same Google place, within
  // ~200 m, or the same town as the bubbles show it ("775 N 1st St, Breese, IL"
  // and "Breese, Illinois" are both "Breese") when within ~15 km.
  function samePlace(a, b) {
    if (!a || !b) return false;
    if (a.placeId && b.placeId && a.placeId === b.placeId) return true;
    const ll = hasLL(a) && hasLL(b);
    if (ll && Math.abs(a.lat - b.lat) < 0.002 && Math.abs(a.lng - b.lng) < 0.002) return true;
    const n = (x) => shortPlaceName(String(x.name || "")).trim().toLowerCase().replace(/\s+/g, " ");
    if (!n(a) || n(a) !== n(b)) return false;
    return !ll || (Math.abs(a.lat - b.lat) < 0.14 && Math.abs(a.lng - b.lng) < 0.18);
  }

  // Whole days (midnight to midnight) spent at a place between arriving and
  // leaving, in its time zone; null when either is unknown (e.g. the trip's
  // start or end). Arrive Fri 3 PM, leave Mon 9 AM -> 2 (Sat, Sun).
  function fullDaysBetween(arrive, depart, tz) {
    if (arrive == null || depart == null) return null;
    return Math.max(0, daysBetween(dateIn(arrive, tz), dateIn(depart, tz)) - 1);
  }

  // A saved trip's legs drawn on one map: where two legs meet at the same
  // place, draw that place once. The leg after shows the whole stay there
  // (it knows when you leave), unless the leg before is the one on screen
  // (its pins are Google's, so it keeps all of its stops).
  //   legs: [{ stops: [{ name, placeId, lat, lng }], follow }], k: the leg on screen
  //   -> Set of "leg:stop" to leave out
  function sharedStopSkips(legs, k) {
    const skip = new Set();
    for (let j = 0; j + 1 < legs.length; j++) {
      const a = legs[j].stops, b = legs[j + 1].stops;
      if (!legs[j + 1].follow || !a.length || !b.length || !samePlace(a[a.length - 1], b[0])) continue;
      if (j === k) skip.add(`${j + 1}:0`); else skip.add(`${j}:${a.length - 1}`);
    }
    return skip;
  }

  // Google/OSRM encoded polyline -> [[lat, lng], ...]
  function decodePolyline(str, precision) {
    const f = Math.pow(10, precision || 5), out = [];
    let i = 0, lat = 0, lng = 0;
    const next = () => {
      let r = 0, s = 0, b;
      do { b = str.charCodeAt(i++) - 63; r |= (b & 0x1f) << s; s += 5; } while (b >= 0x20 && i < str.length + 1);
      return r & 1 ? ~(r >> 1) : r >> 1;
    };
    while (i < (str || "").length) {
      lat += next();
      lng += next();
      out.push([lat / f, lng / f]);
    }
    return out;
  }
  function encodePolyline(pts, precision) {
    const f = Math.pow(10, precision || 5);
    let out = "", plat = 0, plng = 0;
    const put = (v) => {
      v = v < 0 ? ~(v << 1) : v << 1;
      while (v >= 0x20) { out += String.fromCharCode((0x20 | (v & 0x1f)) + 63); v >>= 5; }
      out += String.fromCharCode(v + 63);
    };
    for (const [la, ln] of pts) {
      const a = Math.round(la * f), b = Math.round(ln * f);
      put(a - plat); put(b - plng);
      plat = a; plng = b;
    }
    return out;
  }
  // Douglas-Peucker: drops points closer than tol (degrees) to the line kept.
  function simplifyLine(pts, tol) {
    if (pts.length < 3) return pts.slice();
    const keep = new Uint8Array(pts.length);
    keep[0] = keep[pts.length - 1] = 1;
    const stack = [[0, pts.length - 1]];
    while (stack.length) {
      const [a, b] = stack.pop();
      const [ay, ax] = pts[a], [by, bx] = pts[b];
      const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
      let far = -1, worst = tol * tol;
      for (let k = a + 1; k < b; k++) {
        const [py, px] = pts[k];
        let t = L ? ((px - ax) * dx + (py - ay) * dy) / L : 0;
        t = Math.max(0, Math.min(1, t));
        const ex = ax + t * dx - px, ey = ay + t * dy - py, d = ex * ex + ey * ey;
        if (d > worst) { worst = d; far = k; }
      }
      if (far > 0) { keep[far] = 1; stack.push([a, far], [far, b]); }
    }
    return pts.filter((_, k) => keep[k]);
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
  // A short name for a stop's bubble: a street address becomes its town
  // ("775 N 1st St, Breese, IL 62230, USA" -> "Breese"); a named place keeps
  // its own name ("Glacier National Park", "Big Badlands Overlook, Interior,
  // SD" -> "Big Badlands Overlook"); coordinates stay as they are.
  const PLUS_CODE = /^[23456789CFGHJMPQRVWX]{4,8}\+[23456789CFGHJMPQRVWX]{0,3}\s*/i;
  function shortPlaceName(name) {
    const s = String(name || "").trim();
    if (/^-?\d+(\.\d+)?\s*,\s*-?\d+(\.\d+)?$/.test(s)) return s;
    const parts = s.split(",").map((p) => p.trim()).filter(Boolean);
    if (!parts.length) return s;
    const first = parts[0];
    if (PLUS_CODE.test(first)) {
      const rest = first.replace(PLUS_CODE, "").trim();
      return rest || parts[1] || first;
    }
    const street = /^\d+[a-z]?(-\d+)?\s+\S/i.test(first) || /^[NSEW]\d+\s+\S/i.test(first) ||
      /^(P\.?\s?O\.?\s+Box|Rural Route|R\.?R\.?\s*\d|HC\s*\d)/i.test(first);
    if (!street) return first;
    for (let k = 1; k < parts.length; k++) {
      const p = parts[k];
      if (/^(apt|apartment|suite|ste|unit|bldg|building|floor|fl|room|rm|lot|#)\b\.?|^#/i.test(p)) continue;
      if (/^\d/.test(p)) continue;                       // a ZIP or a second number
      if (/^[A-Z]{2}(\s+[\dA-Z -]{3,10})?$/.test(p)) continue; // "IL 62230", "IL"
      return p;
    }
    return first;
  }

  // US states (and DC) and Canadian provinces: name -> abbreviation.
  const STATES = {
    alabama: "AL", alaska: "AK", arizona: "AZ", arkansas: "AR", california: "CA", colorado: "CO",
    connecticut: "CT", delaware: "DE", "district of columbia": "DC", florida: "FL", georgia: "GA",
    hawaii: "HI", idaho: "ID", illinois: "IL", indiana: "IN", iowa: "IA", kansas: "KS", kentucky: "KY",
    louisiana: "LA", maine: "ME", maryland: "MD", massachusetts: "MA", michigan: "MI", minnesota: "MN",
    mississippi: "MS", missouri: "MO", montana: "MT", nebraska: "NE", nevada: "NV", "new hampshire": "NH",
    "new jersey": "NJ", "new mexico": "NM", "new york": "NY", "north carolina": "NC", "north dakota": "ND",
    ohio: "OH", oklahoma: "OK", oregon: "OR", pennsylvania: "PA", "rhode island": "RI",
    "south carolina": "SC", "south dakota": "SD", tennessee: "TN", texas: "TX", utah: "UT", vermont: "VT",
    virginia: "VA", washington: "WA", "west virginia": "WV", wisconsin: "WI", wyoming: "WY",
    "puerto rico": "PR", alberta: "AB", "british columbia": "BC", manitoba: "MB", "new brunswick": "NB",
    "newfoundland and labrador": "NL", "nova scotia": "NS", ontario: "ON", "prince edward island": "PE",
    quebec: "QC", "québec": "QC", saskatchewan: "SK", yukon: "YT", "northwest territories": "NT", nunavut: "NU"
  };
  const STATE_CODES = new Set(Object.values(STATES));

  // The state or province in a Google place name, as its abbreviation:
  // "Breese, Illinois 62230" -> "IL", "…, Interior, SD 57750" -> "SD". "" if none.
  function stateOf(name) {
    const parts = String(name || "").split(",").map((p) => p.trim()).filter(Boolean);
    for (let k = parts.length - 1; k >= 1; k--) {
      const p = parts[k].replace(/\s+[A-Z]\d[A-Z](\s?\d[A-Z]\d)?$/i, "").replace(/\s+\d{5}(-\d{4})?$/, "").trim();
      if (/^[A-Z]{2}$/.test(p) && STATE_CODES.has(p)) return p;
      const full = STATES[p.toLowerCase()];
      if (full) return full;
    }
    return "";
  }

  // A bubble's name: the short name plus its state ("Breese, IL",
  // "Glacier National Park, MT"); just the short name when there's no state.
  function placeLabel(name) {
    const short = shortPlaceName(name);
    const st = stateOf(name);
    if (!st || short === st || STATES[short.toLowerCase()] === st) return short;
    return short + ", " + st;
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
  // Inverse of worldToScreen.
  function screenToWorld(cam, sx, sy, cx, cy) {
    const W = worldSize(cam.zoom);
    const x = cam.x + (sx - cx) / W;
    return [x - Math.floor(x), cam.y + (sy - cy) / W];
  }

  // =========================================================================
  // 6b. Bubble layout: which side of the route, and no overlaps
  // =========================================================================

  // Stop bubbles go on one side of the route and drive bubbles on the other:
  // above / below when the stops spread out more east-west than north-south,
  // left / right otherwise. points: world (or screen) [x, y] of the stops.
  function bubbleSides(points) {
    const ps = (points || []).filter(Boolean);
    if (ps.length < 2) return { stop: "up", drive: "down" };
    // Unwrap across the date line so a Pacific crossing isn't "wide".
    const x0 = ps[0][0];
    const xs = ps.map((p) => { let d = p[0] - x0; if (d > 0.5) d -= 1; else if (d < -0.5) d += 1; return x0 + d; });
    const w = Math.max(...xs) - Math.min(...xs);
    const h = Math.max(...ps.map((p) => p[1])) - Math.min(...ps.map((p) => p[1]));
    return w >= h ? { stop: "up", drive: "down" } : { stop: "left", drive: "right" };
  }

  // ---- Placing bubbles -------------------------------------------------------
  // A bubble's card sits `dist` px from its point in one of 8 directions, with a
  // pointer line from the point to the card. The card touches the line at its
  // edge or corner facing the point (DIR_ATTACH: that spot as a fraction of the
  // card's width and height).
  const S2 = Math.SQRT1_2;
  const DIR_V = {
    up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0],
    "up-right": [S2, -S2], "up-left": [-S2, -S2], "down-right": [S2, S2], "down-left": [-S2, S2]
  };
  const DIR_ATTACH = {
    up: [0.5, 1], down: [0.5, 0], left: [1, 0.5], right: [0, 0.5],
    "up-right": [0, 1], "up-left": [1, 1], "down-right": [0, 0], "down-left": [1, 0]
  };
  const DIRS = Object.keys(DIR_V);
  function bubbleBox(it, dir, dist) {
    const [ux, uy] = DIR_V[dir], [fx, fy] = DIR_ATTACH[dir];
    const ax = it.x + ux * dist, ay = it.y + uy * dist;
    const left = ax - fx * it.w, top = ay - fy * it.h;
    return { left, top, right: left + it.w, bottom: top + it.h, ax, ay };
  }
  const rectsOverlap = (a, b, pad) =>
    a.left < b.right + pad && a.right > b.left - pad && a.top < b.bottom + pad && a.bottom > b.top - pad;
  function rectGap(a, b) {
    const dx = Math.max(0, a.left - b.right, b.left - a.right), dy = Math.max(0, a.top - b.bottom, b.top - a.bottom);
    return Math.hypot(dx, dy);
  }
  // Does the line from (x1, y1) to (x2, y2) pass through rectangle r (grown by pad)?
  function segHitsRect(x1, y1, x2, y2, r, pad) {
    const L = r.left - pad, R = r.right + pad, T = r.top - pad, B = r.bottom + pad;
    let t0 = 0, t1 = 1;
    const dx = x2 - x1, dy = y2 - y1;
    for (const [p, q] of [[-dx, x1 - L], [dx, R - x1], [-dy, y1 - T], [dy, B - y1]]) {
      if (p === 0) { if (q < 0) return false; continue; }
      const t = q / p;
      if (p < 0) { if (t > t1) return false; if (t > t0) t0 = t; }
      else { if (t < t0) return false; if (t < t1) t1 = t; }
    }
    return t1 - t0 > 1e-6;
  }
  // How much each direction costs for a stop bubble: its trip-wide side is free,
  // the diagonals next to it cost a little, the rest a lot (only used to keep a
  // line off another bubble).
  function stopDirCosts(side) {
    const s = DIR_V[side] || DIR_V.up;
    return DIRS.map((d) => [d, Math.round(250 * (1 - (DIR_V[d][0] * s[0] + DIR_V[d][1] * s[1])))]);
  }
  // Drive bubbles go beside the road, across it: road = the road's direction
  // at the dot. Across the road is free, along it costs; `side` (the trip-wide
  // drive side) and then "right" break ties.
  function driveDirCosts(road, side) {
    const len = Math.hypot(road[0], road[1]) || 1;
    const nx = -road[1] / len, ny = road[0] / len;
    const s = DIR_V[side] || DIR_V.down;
    return DIRS.map((d) => {
      const [ux, uy] = DIR_V[d];
      const across = Math.abs(ux * nx + uy * ny);
      return [d, Math.round(90 * (1 - across) - 5 * (ux * s[0] + uy * s[1]) - 3 * ux)];
    });
  }

  // Places every bubble. Rules, strongest first: cards never overlap; no
  // pointer line runs across another card; cards don't cover pins, drive dots
  // or the route line; cards keep some room from each other (drive bubbles end
  // up in the free space between stop bubbles); then the cheapest direction and
  // the shortest line. Stops are placed first, then drives.
  //   items: [{ x, y, w, h, base, kind: "stop" | "drive", dirs: [[dir, cost]],
  //             visible, order, prev: { dir, dist } (last placement, to keep
  //             bubbles from hopping), between: [k1, k2] (a drive's two stops) }]
  //   opts: { obstacles: [{ left, top, right, bottom, owner }], route: [[x, y]],
  //           bounds: { left, top, right, bottom }, avoid: [rects] }
  // Returns per item null (hidden) or { dir, dist, ax, ay, fx, fy } with
  // (ax, ay) the card's touch point relative to the bubble's point.
  function layoutBubbles(items, opts) {
    const o = Object.assign({ gap: 4, step: 6, steps: 32, clear: 34 }, opts);
    const CELL = 24, grid = new Map();
    for (const p of o.route || []) {
      const key = Math.floor(p[0] / CELL) + "," + Math.floor(p[1] / CELL);
      if (!grid.has(key)) grid.set(key, []);
      grid.get(key).push(p);
    }
    const routeIn = (b) => {
      let n = 0;
      for (let cx = Math.floor(b.left / CELL); cx <= Math.floor(b.right / CELL); cx++) {
        for (let cy = Math.floor(b.top / CELL); cy <= Math.floor(b.bottom / CELL); cy++) {
          const a = grid.get(cx + "," + cy);
          if (a) for (const p of a) if (p[0] >= b.left && p[0] <= b.right && p[1] >= b.top && p[1] <= b.bottom) n++;
        }
      }
      return n;
    };
    const out = items.map(() => null);
    const order = items.map((_, k) => k).filter((k) => items[k].visible)
      .sort((a, b) => ((items[a].kind === "drive") - (items[b].kind === "drive")) || ((items[a].order || 0) - (items[b].order || 0)));
    // What it costs to put item k's card at (dir, dist), with the cards in
    // `others` where they are.
    const costOf = (k, dir, dc, dist, others) => {
      const it = items[k];
      const b = bubbleBox(it, dir, dist);
      let cost = dc + (dist - it.base) * (it.kind === "drive" ? 1 : 1.4);
      for (const j of others) {
        const p = out[j], q = items[j];
        if (rectsOverlap(b, p.box, o.gap)) cost += 10000;
        else {
          const d = rectGap(b, p.box);
          if (d < o.clear) cost += (o.clear - d) * (q.kind !== it.kind ? 2.5 : 1.5);
        }
        if (segHitsRect(it.x, it.y, b.ax, b.ay, p.box, 1)) cost += 4000;
        if (segHitsRect(q.x, q.y, p.box.ax, p.box.ay, b, 1)) cost += 4000;
      }
      for (const ob of o.obstacles || []) if (rectsOverlap(b, ob, 1)) cost += 3000;
      cost += routeIn(b) * (it.kind === "drive" ? 5 : 3);
      if (o.bounds) {
        const B = o.bounds;
        cost += 12 * (Math.max(0, B.left - b.left) + Math.max(0, b.right - B.right) + Math.max(0, B.top - b.top) + Math.max(0, b.bottom - B.bottom));
      }
      for (const av of o.avoid || []) if (rectsOverlap(b, av, 0)) cost += 600;
      // A drive bubble looks best between its two stops' bubbles.
      if (it.between) {
        const A = out[it.between[0]], Bq = out[it.between[1]];
        if (A && Bq) {
          const mx = (A.box.left + A.box.right + Bq.box.left + Bq.box.right) / 4;
          const my = (A.box.top + A.box.bottom + Bq.box.top + Bq.box.bottom) / 4;
          cost += 0.35 * Math.hypot((b.left + b.right) / 2 - mx, (b.top + b.bottom) / 2 - my);
        }
      }
      if (it.prev && it.prev.dir === dir) cost -= Math.abs(it.prev.dist - dist) < 0.5 ? 30 : 20;
      return { cost, b };
    };
    const place = (k, others) => {
      const it = items[k];
      let best = null;
      for (const [dir, dc] of it.dirs) {
        for (let s = 0; s <= o.steps; s++) {
          const dist = it.base + s * o.step;
          // Only gets dearer from here.
          if (best && dc + (dist - it.base) * (it.kind === "drive" ? 1 : 1.4) - 30 >= best.cost) break;
          const c = costOf(k, dir, dc, dist, others);
          if (!best || c.cost < best.cost) best = { cost: c.cost, dir, dist, b: c.b };
        }
      }
      const [fx, fy] = DIR_ATTACH[best.dir];
      out[k] = { dir: best.dir, dist: best.dist, ax: best.b.ax - it.x, ay: best.b.ay - it.y, fx, fy, box: best.b, cost: best.cost };
    };
    // One at a time first (stops, then drives), then a few rounds where each
    // card moves to its best spot given where all the others ended up.
    order.forEach((k, n) => place(k, order.slice(0, n)));
    for (let round = 0; round < (o.rounds == null ? 3 : o.rounds); round++) {
      let moved = false;
      for (const k of order) {
        const was = out[k];
        place(k, order.filter((j) => j !== k));
        if (out[k].dir !== was.dir || out[k].dist !== was.dist) moved = true;
      }
      if (!moved) break;
    }
    return out;
  }

  // =========================================================================
  // 6c. Finding the road on Google's map (for the drive bubbles)
  // =========================================================================
  // Google doesn't share the route's shape, but it draws the chosen route as a
  // violet-blue line (#4008f8 with a dark #200088 edge, Dec 2026) on its map
  // canvas. We read that picture (locally; nothing is sent anywhere), follow
  // the line from one stop to the next, and put the drive bubble halfway along.

  function isRouteColor(r, g, b) {
    return b >= 110 && g <= 70 && r <= 120 && b > r * 1.7 && b - g > 90;
  }
  // RGBA pixels -> 1 where the route is drawn.
  function routeMask(rgba, w, h) {
    const m = new Uint8Array(w * h);
    for (let i = 0, p = 0; i < m.length; i++, p += 4) {
      if (rgba[p + 3] > 128 && isRouteColor(rgba[p], rgba[p + 1], rgba[p + 2])) m[i] = 1;
    }
    return m;
  }

  // Distance (in px, x10) from every pixel to the nearest route pixel.
  function distanceToMask(mask, w, h) {
    const INF = 65535;
    const d = new Uint16Array(w * h);
    for (let i = 0; i < d.length; i++) d[i] = mask[i] ? 0 : INF;
    const relax = (i, j, c) => { const v = d[j] + c; if (v < d[i]) d[i] = v; };
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (x > 0) relax(i, i - 1, 10);
      if (y > 0) { relax(i, i - w, 10); if (x > 0) relax(i, i - w - 1, 14); if (x < w - 1) relax(i, i - w + 1, 14); }
    }
    for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) {
      const i = y * w + x;
      if (x < w - 1) relax(i, i + 1, 10);
      if (y < h - 1) { relax(i, i + w, 10); if (x < w - 1) relax(i, i + w + 1, 14); if (x > 0) relax(i, i + w - 1, 14); }
    }
    return d;
  }

  // For each leg [ax, ay, bx, by] (pixels in the mask), follows the drawn route
  // from near a to near b. Returns per leg { mid: the point halfway along it, on
  // the line; path: points along the line every ~5 px, from a to b; at: mid's
  // index in path }, or null where the line can't be followed. Small gaps (icons drawn on the
  // route, the stop markers) are bridged.
  function traceLegs(mask, w, h, legs, opts) {
    const o = Object.assign({ band: 12, endRadius: 18, snap: 14 }, opts);
    const dist = distanceToMask(mask, w, h);
    const band = o.band * 10;
    const N = w * h;
    const parent = new Int32Array(N);
    const queue = new Int32Array(N);
    const cost = new Int32Array(N);
    const NB = 14 + band + 2; // more buckets than the dearest single step
    const inside = (x, y) => x >= 0 && y >= 0 && x < w && y < h;
    const nearest = (x, y, r) => {
      let best = null, bd = Infinity;
      for (let yy = Math.max(0, y - r); yy <= Math.min(h - 1, y + r); yy++) {
        for (let xx = Math.max(0, x - r); xx <= Math.min(w - 1, x + r); xx++) {
          if (!mask[yy * w + xx]) continue;
          const dd = (xx - x) * (xx - x) + (yy - y) * (yy - y);
          if (dd < bd) { bd = dd; best = [xx, yy]; }
        }
      }
      return best;
    };
    return legs.map(([ax, ay, bx, by]) => {
      ax = Math.round(ax); ay = Math.round(ay); bx = Math.round(bx); by = Math.round(by);
      if (!inside(ax, ay) || !inside(bx, by)) return null;
      parent.fill(-1);
      let qh = 0, qt = 0;
      const R = o.endRadius, R2 = R * R;
      for (let y = Math.max(0, ay - R); y <= Math.min(h - 1, ay + R); y++) {
        for (let x = Math.max(0, ax - R); x <= Math.min(w - 1, ax + R); x++) {
          const i = y * w + x;
          if ((x - ax) * (x - ax) + (y - ay) * (y - ay) <= R2 && mask[i]) { parent[i] = -2; queue[qt++] = i; }
        }
      }
      if (!qt) return null;
      // Cheapest path (Dial's algorithm): a step costs its length (10 or 14)
      // plus how far it is off the drawn line, so the path keeps to the line
      // and only leaves it to cross a gap.
      cost.fill(0x7fffffff);
      const buckets = Array.from({ length: NB }, () => []);
      for (let k = 0; k < qt; k++) { cost[queue[k]] = 0; buckets[0].push(queue[k]); }
      let found = -1, pending = qt, c = 0;
      while (pending > 0 && found < 0) {
        const bucket = buckets[c % NB];
        while (bucket.length) {
          const i = bucket.pop();
          pending--;
          if (cost[i] !== c) continue; // a cheaper way here was found already
          const x = i % w, y = (i - x) / w;
          if ((x - bx) * (x - bx) + (y - by) * (y - by) <= R2 && mask[i] &&
              (x - ax) * (x - ax) + (y - ay) * (y - ay) > R2) { found = i; break; }
          for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            const nx = x + dx, ny = y + dy;
            if (!inside(nx, ny)) continue;
            const j = ny * w + nx;
            if (dist[j] > band) continue;
            const nc = c + (dx && dy ? 14 : 10) + dist[j];
            if (nc < cost[j]) { cost[j] = nc; parent[j] = i; buckets[nc % NB].push(j); pending++; }
          }
        }
        c++;
      }
      if (found < 0) return null;
      const path = [];
      for (let i = found; i >= 0; i = parent[i]) path.push(i);
      let total = 0;
      const seg = [0];
      for (let k = 1; k < path.length; k++) {
        const a = path[k - 1], b = path[k];
        total += Math.hypot((a % w) - (b % w), Math.floor(a / w) - Math.floor(b / w));
        seg.push(total);
      }
      let k = 0;
      while (k < seg.length - 1 && seg[k] < total / 2) k++;
      const mx = path[k] % w, my = Math.floor(path[k] / w);
      const pts = [];
      for (let q = 0; q < path.length; q += 5) pts.push([path[q] % w, Math.floor(path[q] / w)]);
      return { mid: nearest(mx, my, o.snap) || [mx, my], path: pts.reverse(), at: Math.round((path.length - 1 - k) / 5) };
    });
  }
  // Just the halfway points (see traceLegs).
  const traceLegMidpoints = (mask, w, h, legs, opts) => traceLegs(mask, w, h, legs, opts).map((r) => r && r.mid);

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
    weekBars, DOW, stopChartItems, samePlace, stateOf, placeLabel,
    escHtml, weekChartHtml, whenRowHtml, GOOGLE_MAX_PLACES, dirUrlFor, tripLinks,
    fullDaysBetween, sharedStopSkips, decodePolyline, encodePolyline, simplifyLine,
    validDate, validTime,
    fmtDur, fmtMiles, fmtDay, fmtTime, fmtWhen, fmtDateStr, fmtClock, letter, shortPlaceName,
    DUR_RE, parseDurationText, collectDurationItems, pickLegTotals,
    toWorld, worldSize, cameraFromView, worldToScreen, screenToWorld, panBy, zoomAround, wheelZoomDelta,
    bubbleSides, layoutBubbles, bubbleBox, segHitsRect, stopDirCosts, driveDirCosts, DIR_V, isRouteColor, routeMask, distanceToMask, traceLegs, traceLegMidpoints,
    tripSummary, stopsLine, newGroup, legLabel, repairGroups, groupSummary, exportBundle, readImport, mergeImport
  };
  if (typeof module !== "undefined" && module.exports) module.exports = RTPCore;
  else root.RTPCore = RTPCore;
})(typeof globalThis !== "undefined" ? globalThis : this);
