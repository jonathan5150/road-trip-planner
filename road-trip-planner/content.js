// Road Trip Planner for Google Maps — content script.
// Watches the Google Maps URL for a directions route (/maps/dir/...), reads the
// drive time for each leg from Google's own "Details" view, floats a bubble
// above each stop on the map, and shows a panel where you plan dates and nights.
// The page-independent logic lives in core.js (global RTPCore).

(() => {
  if (window.__roadTripPlanner) return;
  window.__roadTripPlanner = true;

  const C = globalThis.RTPCore;
  const tzOf = globalThis.tzlookup;
  const LOCAL_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const PAGE = Math.random().toString(36).slice(2); // tells our own storage writes apart

  // ---- Extension plumbing ----------------------------------------------------
  // After the extension is reloaded, this old copy of the script loses access
  // to chrome.*; stop quietly instead of throwing errors at Google's page.
  const alive = () => { try { return !!chrome.runtime.id; } catch { return false; } };
  const store = {
    get: (k) => (alive() ? chrome.storage.local.get(k) : Promise.resolve({})),
    set: (o) => (alive() ? chrome.storage.local.set(o) : Promise.resolve()),
    remove: (k) => (alive() ? chrome.storage.local.remove(k) : Promise.resolve())
  };
  async function ask(msg) {
    if (!alive()) throw new Error("Extension was reloaded; refresh this page.");
    const r = await chrome.runtime.sendMessage(msg);
    if (!r || !r.ok) throw new Error((r && r.error) || "No response from the extension");
    return r.result;
  }
  const TRIP = "rtp.trip.";            // + id -> one route's record (see core.newTrip)
  const GROUP = "rtp.group.";          // + id -> saved trip: name and its legs (core.newGroup)
  const UI = "rtp.ui";                 // { pos, collapsed, bubblesOff, placed }
  const DEFAULTS = "rtp.defaults";     // last used { start, leave, maxHours }

  async function loadAll() {
    const all = await store.get(null);
    const pick = (pre, ok) => Object.keys(all).filter((k) => k.startsWith(pre)).map((k) => all[k]).filter(ok);
    return {
      trips: pick(TRIP, (t) => t && t.id && t.order),
      groups: pick(GROUP, (g) => g && g.id && Array.isArray(g.legs))
    };
  }
  const loadTrips = async () => (await loadAll()).trips;

  // ---- State -------------------------------------------------------------------
  let lastHref = "";
  let route = null;       // parsed URL (core.parseRouteUrl)
  let stopsKey = "";      // what the stop list looked like last time
  let routeSig = "";      // stops + Google's route data (options, dragged shape)
  let trip = null;        // the record for the route being shown (one leg)
  let group = null;       // the saved trip it's a leg of, or null
  let sibs = {};          // id -> the trip's other legs
  let linkedId = null;    // this tab's trip after a reload (from the background)
  let legs = null, total = null, source = ""; // drive times for the current route
  let status = "";
  let geo = {};           // stop id -> guessed coordinates for text-only stops
  let loadToken = 0;
  let autoReading = false;

  // ---- Saving ------------------------------------------------------------------
  let saveTimer = null;
  function persist(now) {
    if (!trip) return;
    clearTimeout(saveTimer);
    const write = () => {
      if (!trip) return;
      trip.updatedAt = Date.now();
      trip.rev = (trip.rev || 0) + 1;
      trip.writer = PAGE;
      const S = schedules();
      trip.summary = C.tripSummary(trip, S.cur.dated ? S.cur : null);
      const out = { [TRIP + trip.id]: trip };
      // Later legs start when this one ends, so their dates may have moved too.
      if (S.all) S.ids.forEach((id, k) => {
        const r = sibs[id];
        if (!r || id === trip.id) return;
        const sum = C.tripSummary(r, S.all[k].dated ? S.all[k] : null);
        if (JSON.stringify(sum) !== JSON.stringify(r.summary)) { r.summary = sum; r.writer = PAGE; out[TRIP + id] = r; }
      });
      store.set(out);
    };
    if (now) write(); else saveTimer = setTimeout(write, 200);
  }
  window.addEventListener("pagehide", () => { if (saveTimer) persist(true); });

  function rememberDefaults() {
    if (!trip) return;
    store.set({ [DEFAULTS]: { start: trip.start, leave: trip.leave, maxHours: trip.maxHours } });
  }

  // Leave time and max driving are for the whole trip: copy them to its other legs.
  function shareWithLegs(fields) {
    if (!group) return;
    const out = {};
    for (const id of group.legs) {
      const r = sibs[id];
      if (!r || id === trip.id) continue;
      Object.assign(r, fields, { writer: PAGE, updatedAt: Date.now() });
      out[TRIP + id] = r;
    }
    if (Object.keys(out).length) store.set(out);
  }

  // Reads the saved trip this leg belongs to, and its other legs.
  async function loadGroup() {
    if (!trip || !trip.group) { group = null; sibs = {}; return; }
    const { trips, groups } = await loadAll();
    group = groups.find((g) => g.id === trip.group) || null;
    sibs = {};
    if (group) for (const t of trips) if (group.legs.includes(t.id) && t.id !== trip.id) sibs[t.id] = t;
  }

  // Google's URL minus the Details flag and tracking query.
  function cleanUrl(href) {
    const u = new URL(href);
    return u.origin + u.pathname.replace(/\/am=t(?=\/|$)/, "");
  }

  // Another tab or the toolbar popup changed (or deleted) this trip.
  let listTimer = null;
  if (alive()) chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (Object.keys(changes).some((k) => k.startsWith(TRIP) || k.startsWith(GROUP))) {
      clearTimeout(listTimer);
      listTimer = setTimeout(fillMyTrips, 300);
    }
    if (!trip) return;
    // The saved trip itself (renamed, a leg added or removed elsewhere).
    if (group && changes[GROUP + group.id]) {
      const g = changes[GROUP + group.id].newValue;
      if (g) { group = g; loadGroup().then(refresh); }
    }
    // One of the trip's other legs changed (its dates feed into this one).
    let sibChanged = false;
    for (const k of Object.keys(changes)) {
      const id = k.slice(TRIP.length);
      if (!k.startsWith(TRIP) || id === trip.id || !group || !group.legs.includes(id)) continue;
      const v = changes[k].newValue;
      if (v && v.writer === PAGE) continue;
      if (v) sibs[id] = v; else delete sibs[id];
      sibChanged = true;
    }
    if (sibChanged) refresh();
    const ch = changes[TRIP + trip.id];
    if (!ch) return;
    if (!ch.newValue) {
      // Deleted from the popup: keep planning here, but as a new unsaved trip.
      const copy = JSON.parse(JSON.stringify(trip));
      Object.assign(copy, { id: newId(), saved: false, name: "", group: "", follow: false, rev: 0 });
      trip = copy;
      group = null; sibs = {};
      linkTab();
      persist();
      refresh();
      return;
    }
    if (ch.newValue.writer === PAGE) return;
    const groupWas = trip.group;
    trip = ch.newValue;
    if (route) C.applyStops(trip, route.stops);
    buildList();
    refresh();
    if (trip.group !== groupWas) loadGroup().then(refresh);
  });

  const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  function linkTab() { if (trip) ask({ type: "tab:set", tripId: trip.id }).catch(() => {}); }

  // ---- Choosing the trip for the route on screen -------------------------------
  // Runs one at a time so quick URL changes can't interleave.
  let chain = Promise.resolve();
  function onStopsChanged(stops) {
    chain = chain.then(() => selectTrip(stops)).catch((e) => console.warn("[Road trip planner]", e));
  }

  async function selectTrip(stops) {
    if (saveTimer) persist(true); // don't lose a pending change to the trip we may leave
    if (!trip && linkedId === null) {
      try { linkedId = (await ask({ type: "tab:get" })) || ""; } catch { linkedId = ""; }
    }
    // The trip on screen is newer in memory than in storage.
    const loaded = await loadAll();
    const all = loaded.trips.filter((t) => !trip || t.id !== trip.id).concat(trip ? [trip] : []);
    await repair(all, loaded.groups);
    // "New leg" in the panel: whatever route comes up next becomes that leg.
    let newLegOf = null;
    if (linkedId && linkedId.startsWith("newleg:")) {
      newLegOf = loaded.groups.find((g) => g.id === linkedId.slice(7)) || null;
      linkedId = "";
    }
    const current = trip;
    const linked = linkedId ? all.find((t) => t.id === linkedId) : null;
    let chosen = newLegOf ? null : C.pickTrip(all, stops, current, linked);
    let created = false;
    if (newLegOf) {
      const prev = all.find((t) => t.id === newLegOf.legs[newLegOf.legs.length - 1]);
      chosen = C.newTrip(newId(), prev || {});
      Object.assign(chosen, { saved: true, group: newLegOf.id, follow: newLegOf.legs.length > 0 });
      if (prev) chosen.start = "";
      newLegOf.legs.push(chosen.id);
      newLegOf.updatedAt = Date.now();
      store.set({ [GROUP + newLegOf.id]: newLegOf });
    } else if (!chosen) {
      const d = (await store.get(DEFAULTS))[DEFAULTS] || (await v1Defaults());
      chosen = C.newTrip(newId(), d);
      created = true;
    }
    const switched = !trip || chosen.id !== trip.id;
    C.applyStops(chosen, stops);
    if (created) await importV1(chosen, stops);
    trip = chosen;
    linkedId = trip.id;
    if (switched) {
      linkTab();
      geo = {};
      // Use the saved drive times for this exact route (Google's are kept as is;
      // an OpenStreetMap estimate is shown while Google is read).
      if (!legs && trip.legs && trip.legsSig === routeSig) {
        legs = trip.legs; total = trip.total; source = trip.source;
        if (source === "google") status = "";
      }
    }
    if (trip.saved || created || switched || newLegOf) trip.url = cleanUrl(location.href);
    if (created) pruneUnsaved(all);
    if (switched || newLegOf) await loadGroup();
    if (group && group.active !== trip.id) {
      group.active = trip.id; // "Open" in the popup returns to the leg you looked at last
      store.set({ [GROUP + group.id]: group });
    }
    persist(!!newLegOf);
    buildList();
    refresh();
  }

  // Keeps saved trips and their legs consistent (see core.repairGroups).
  async function repair(trips, groups) {
    const fix = C.repairGroups(trips, groups);
    const out = {};
    for (const g of fix.groups) out[GROUP + g.id] = g;
    for (const r of fix.records) if (!trip || r.id !== trip.id) out[TRIP + r.id] = r;
    if (Object.keys(out).length) await store.set(out);
    if (fix.removeGroups.length) await store.remove(fix.removeGroups.map((id) => GROUP + id));
  }

  // Keep the 30 most recent unsaved trips; saved trips are never pruned.
  function pruneUnsaved(all) {
    const unsaved = all.filter((t) => !t.saved).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    const drop = unsaved.slice(30).map((t) => TRIP + t.id);
    if (drop.length) store.remove(drop);
  }

  // Version 1 stored start date and nights per list of stop names.
  async function v1Defaults() {
    const o = await store.get(["rtp:lastStart", "rtp:maxHours"]);
    return { start: o["rtp:lastStart"] || "", leave: "07:00", maxHours: +o["rtp:maxHours"] || 0 };
  }
  async function importV1(t, stops) {
    const key = "rtp:trip:" + stops.map((s) => s.name.toLowerCase()).join(" | ");
    const old = (await store.get(key))[key];
    if (!old) return;
    if (old.start) t.start = old.start;
    (old.nights || []).forEach((n, i) => {
      const id = t.order[i];
      if (id && i > 0 && +n > 0) t.stops[id].nights = +n;
    });
  }

  // ---- Reading Google's numbers from the "Details" view -------------------------
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const visible = (el) => el.getClientRects().length > 0;
  const backBtn = () => [...document.querySelectorAll('button[jsaction*="tripHeaderBack"]')].find(visible);
  // The button's text can start with an icon-font character, so compare letters only.
  const detailsBtn = () =>
    [...document.querySelectorAll("button")].find(
      (b) => b.textContent.replace(/[^A-Za-z]/g, "") === "Details" && visible(b) && !b.closest(".rtp-panel")
    );
  const scrape = (nLegs) =>
    C.pickLegTotals(C.collectDurationItems(document, visible, ".rtp-panel, .rtp-bubbles"), nLegs);

  // Google focuses a text box on its own when a page loads, so "a box has
  // focus" isn't enough; only hold off if a key was pressed in the last few seconds.
  let lastKey = 0;
  window.addEventListener("keydown", () => { lastKey = Date.now(); }, true);
  const userTyping = () => {
    const a = document.activeElement;
    return a && /^(INPUT|TEXTAREA)$/.test(a.tagName) && !a.closest(".rtp-panel") && Date.now() - lastKey < 4000;
  };

  // Opens Google's Details view for the selected route, reads it, goes back.
  async function readGoogleLegs(nLegs, token) {
    if (backBtn()) {
      const r = scrape(nLegs);
      if (r) return r;
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      let deadline = Date.now() + 20000, btn = null;
      await sleep(700); // let Google finish redrawing after a route change
      while (Date.now() < deadline) {
        if (token !== loadToken) return null;
        if (userTyping()) { deadline = Math.max(deadline, Date.now() + 5000); await sleep(400); continue; }
        btn = detailsBtn();
        if (btn) break;
        await sleep(300);
      }
      if (!btn) return null;
      autoReading = true;
      let res = null;
      try {
        btn.click();
        const until = Date.now() + 6000;
        while (Date.now() < until && !res) {
          await sleep(200);
          if (backBtn()) res = scrape(nLegs);
        }
      } finally {
        const b = backBtn();
        if (b) b.click();
        autoReading = false;
      }
      if (res || token !== loadToken) return res;
    }
    return null;
  }

  // Google rewrites the URL a few times while a route loads, so wait until it
  // has settled before reading drive times.
  let legsTimer = null;
  // Google times saved with the trip for exactly this route: no need to open Details.
  const haveGoogleLegs = () => source === "google" && !!legs && !!trip && trip.legsSig === routeSig;
  function scheduleLegs() {
    clearTimeout(legsTimer);
    loadToken++;
    if (!legs) status = "Reading drive times from Google…";
    refresh();
    legsTimer = setTimeout(() => {
      if (!route) return;
      if (haveGoogleLegs()) { status = ""; refresh(); return; }
      loadLegs();
    }, 1500);
  }

  async function loadLegs(token = ++loadToken) {
    const sig = routeSig;
    status = "Reading drive times from Google…";
    refresh();
    const nLegs = route.stops.length - 1;
    const g = await readGoogleLegs(nLegs, token);
    if (token !== loadToken) return;
    if (g) { setLegs(g.legs, g.total, "google", sig); return; }
    // A re-read failed but Google's earlier times for this route are still good.
    if (haveGoogleLegs()) { status = ""; refresh(); return; }

    // Fallback: OpenStreetMap routing (clearly labelled; can be far off).
    status = "Couldn't read Google's times. Getting an OpenStreetMap estimate instead…";
    refresh();
    try {
      await geocodeMissing();
      if (token !== loadToken) return;
      const coords = trip.order.map((id) => coordOf(id));
      const bad = trip.order.filter((id, i) => !coords[i]).map((id) => trip.stops[id].name);
      if (bad.length) throw new Error(`Couldn't find: ${bad.join("; ")}. Try picking it from Google's suggestions.`);
      const r = await ask({ type: "route", coords });
      if (token !== loadToken || source === "google") return;
      setLegs(r, null, "osm", sig);
    } catch (e) {
      if (token !== loadToken || source === "google") return;
      status = String(e.message || e);
      refresh();
    }
  }

  function setLegs(l, t, src, sig) {
    legs = l; total = t; source = src; status = "";
    if (trip) {
      trip.legs = l; trip.total = t; trip.source = src; trip.legsSig = sig;
      persist();
    }
    refresh();
  }

  // If you open Details yourself (or traffic changes the numbers), pick them up.
  function passiveRead() {
    if (autoReading || !route || !backBtn()) return;
    const g = scrape(route.stops.length - 1);
    if (!g) return;
    const same = source === "google" && legs && legs.length === g.legs.length &&
      legs.every((l, i) => l.seconds === g.legs[i].seconds && Math.round(l.meters) === Math.round(g.legs[i].meters));
    if (!same) setLegs(g.legs, g.total, "google", routeSig);
  }

  // Only for the OpenStreetMap fallback: stops Google gave no coordinates for
  // are looked up by name. Otherwise nothing leaves the browser; a text-only
  // stop simply has no bubble until Google resolves it (usually within a second).
  let geocoding = null;
  function geocodeMissing() {
    if (!trip) return Promise.resolve();
    const ids = trip.order.filter((id) => !coordOf(id));
    if (!ids.length) return Promise.resolve();
    if (geocoding) return geocoding;
    const names = ids.map((id) => trip.stops[id].name);
    geocoding = ask({ type: "geocode", names })
      .then((found) => {
        found.forEach((c, i) => { if (c) geo[ids[i]] = c; });
        refresh();
      })
      .catch(() => {})
      .finally(() => { geocoding = null; });
    return geocoding;
  }
  function coordOf(id) {
    const r = trip && trip.stops[id];
    if (r && typeof r.lat === "number" && typeof r.lng === "number") return { lat: r.lat, lng: r.lng };
    return geo[id] || null;
  }

  // ---- Schedule ------------------------------------------------------------------
  // One leg's inputs for the schedule. The route on screen uses the live drive
  // times; the trip's other legs use the times saved with them.
  function partOf(rec) {
    const live = rec === trip;
    const stops = rec.order.map((id) => {
      const r = rec.stops[id] || {};
      const c = live ? coordOf(id) : typeof r.lat === "number" ? r : null;
      return { lat: c ? c.lat : null, lng: c ? c.lng : null, nights: r.nights, leave: r.leave };
    });
    const l = live ? legs : rec.legs;
    return {
      stops, legs: l && l.length === stops.length - 1 ? l : null,
      start: rec.start, leave: rec.leave, maxHours: rec.maxHours, follow: !!rec.follow
    };
  }
  // { cur: this leg's schedule, all: every leg's (or null), ids, k: this leg's index }
  function schedules() {
    const opts = { tzOf, fallbackTz: LOCAL_TZ };
    const k = group ? group.legs.indexOf(trip.id) : -1;
    if (k < 0) {
      const p = partOf(trip);
      p.follow = false;
      return { cur: C.chainSchedules([p], opts)[0], all: null, ids: [], k: -1 };
    }
    const ids = group.legs;
    const parts = ids.map((id) => (id === trip.id ? partOf(trip) : sibs[id] ? partOf(sibs[id]) : { stops: [], legs: null, follow: true }));
    const all = C.chainSchedules(parts, opts);
    return { cur: all[k], all, ids, k };
  }
  const schedule = () => schedules().cur;

  // ---- Panel -----------------------------------------------------------------------
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  let panel, layer, ui = {};
  const $ = (sel) => panel.querySelector(sel);

  function ensurePanel() {
    if (panel) return;
    panel = document.createElement("div");
    panel.className = "rtp-panel";
    panel.style.visibility = "hidden"; // until it has been placed
    panel.innerHTML = `
      <div class="rtp-head">
        <span class="rtp-title">Road trip planner</span>
        <button class="rtp-btn rtp-toggle" title="Show or hide the bubbles on the map">Bubbles: on</button>
        <button class="rtp-btn rtp-min" title="Minimize">–</button>
      </div>
      <div class="rtp-body">
        <div class="rtp-savebar">
          <span class="rtp-saved"></span>
          <button class="rtp-sbtn rtp-save">Save trip</button>
          <select class="rtp-addto" title="Add this route to one of your saved trips as its next leg"></select>
          <button class="rtp-sbtn rtp-saveas">Save as new trip</button>
          <select class="rtp-mytrips" title="Open one of your saved trips"></select>
        </div>
        <div class="rtp-legs" hidden>
          <div class="rtp-legtabs"></div>
          <div class="rtp-legtools">
            <span class="rtp-legname"></span>
            <button class="rtp-link rtp-legmove" data-d="-1" title="Move this leg earlier in the trip">←</button>
            <button class="rtp-link rtp-legmove" data-d="1" title="Move this leg later in the trip">→</button>
            <button class="rtp-link rtp-legrename">Rename</button>
            <button class="rtp-link rtp-legremove">Remove leg</button>
          </div>
        </div>
        <form class="rtp-nameform" hidden>
          <input class="rtp-name-in" maxlength="80" placeholder="Trip name" aria-label="Name">
          <button type="submit" class="rtp-sbtn rtp-primary">Save</button>
          <button type="button" class="rtp-sbtn rtp-cancel">Cancel</button>
        </form>
        <label class="rtp-follow" hidden><input type="checkbox" class="rtp-follow-in"> <span class="rtp-follow-txt"></span></label>
        <div class="rtp-row">
          <label>Start date <input type="date" class="rtp-start"></label>
          <label>Leave at <input type="time" class="rtp-leave" step="300"></label>
        </div>
        <div class="rtp-row">
          <label>Max driving per day
            <select class="rtp-max">
              <option value="0">No limit</option>
              ${[4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14].map((h) => `<option value="${h}">${h} hours</option>`).join("")}
            </select>
          </label>
        </div>
        <div class="rtp-status"></div>
        <div class="rtp-list"></div>
        <div class="rtp-total"></div>
        <div class="rtp-note"><span class="rtp-src"></span> <button class="rtp-link rtp-reload">Re-read from Google</button></div>
      </div>`;
    document.documentElement.appendChild(panel);

    layer = document.createElement("div");
    layer.className = "rtp-bubbles";
    document.documentElement.appendChild(layer);

    // Keep Google's keyboard shortcuts away from our inputs.
    for (const t of ["keydown", "keyup", "keypress"]) panel.addEventListener(t, (e) => e.stopPropagation());

    $(".rtp-start").addEventListener("input", (e) => {
      if (trip.follow && legIndex() > 0) return;
      trip.start = e.target.value; persist(); rememberDefaults(); refresh();
    });
    $(".rtp-follow-in").addEventListener("change", (e) => {
      // Turning it off keeps the date it was following, as a starting point.
      if (!e.target.checked && !C.validDate(trip.start)) trip.start = schedule().startDate || "";
      trip.follow = e.target.checked;
      persist(); refresh();
    });
    $(".rtp-leave").addEventListener("input", (e) => {
      if (!C.validTime(e.target.value)) return;
      trip.leave = e.target.value; shareWithLegs({ leave: trip.leave }); persist(); rememberDefaults(); refresh();
    });
    $(".rtp-max").addEventListener("change", (e) => {
      trip.maxHours = +e.target.value; shareWithLegs({ maxHours: trip.maxHours }); persist(); rememberDefaults(); refresh();
    });
    const list = $(".rtp-list");
    list.addEventListener("input", (e) => {
      const el = e.target, id = trip && trip.order[+el.dataset.i];
      if (!id) return;
      if (el.classList.contains("rtp-nights")) {
        trip.stops[id].nights = Math.max(0, Math.min(365, parseInt(el.value, 10) || 0));
      } else if (el.classList.contains("rtp-stopleave")) {
        trip.stops[id].leave = C.validTime(el.value) ? el.value : "";
      } else return;
      persist();
      refresh();
    });
    list.addEventListener("click", (e) => {
      const b = e.target.closest("button");
      if (!b || !trip) return;
      const i = +b.dataset.i, id = trip.order[i];
      if (b.classList.contains("rtp-leavebtn")) {
        const box = list.querySelector(`.rtp-leaveedit[data-i="${i}"]`);
        box.hidden = !box.hidden;
        if (!box.hidden) {
          const inp = box.querySelector("input");
          inp.value = trip.stops[id].leave || trip.leave || "07:00";
          inp.focus();
        }
      } else if (b.classList.contains("rtp-leavereset")) {
        trip.stops[id].leave = "";
        list.querySelector(`.rtp-leaveedit[data-i="${i}"]`).hidden = true;
        persist();
        refresh();
      }
    });
    $(".rtp-reload").addEventListener("click", () => { if (route) loadLegs(); });
    $(".rtp-min").addEventListener("click", () => {
      ui.collapsed = !panel.classList.contains("rtp-collapsed");
      applyUi();
      store.set({ [UI]: ui });
    });
    $(".rtp-toggle").addEventListener("click", () => {
      ui.bubblesOff = !ui.bubblesOff;
      applyUi();
      store.set({ [UI]: ui });
    });

    // Names are asked for inline, never in a browser dialog. The same box
    // names a new trip, a copy of the trip, or the leg on screen.
    let saveMode = "save";
    const form = $(".rtp-nameform"), nameIn = $(".rtp-name-in");
    const openForm = (mode) => {
      saveMode = mode;
      form.hidden = false;
      nameIn.placeholder = mode === "leg" ? "Leg name" : "Trip name";
      nameIn.value = mode === "save" ? defaultName() : mode === "leg" ? C.legLabel(trip, legIndex())
        : ((group && group.name) || defaultName()) + " (copy)";
      nameIn.focus();
      nameIn.select();
    };
    $(".rtp-save").addEventListener("click", () => openForm("save"));
    $(".rtp-saveas").addEventListener("click", () => openForm("saveas"));
    $(".rtp-legrename").addEventListener("click", () => openForm("leg"));
    $(".rtp-cancel").addEventListener("click", () => { form.hidden = true; });
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const typed = nameIn.value.trim().slice(0, 80);
      form.hidden = true;
      if (saveMode === "leg") {
        trip.name = typed && typed !== `Leg ${legIndex() + 1}` ? typed : "";
        persist(true);
      } else if (saveMode === "saveas" && group) copyTrip(typed || defaultName());
      else saveNewTrip(typed || defaultName());
      refresh();
      fillMyTrips();
    });
    $(".rtp-mytrips").addEventListener("change", async (e) => {
      const gid = e.target.value;
      e.target.value = "";
      if (!gid || (group && gid === group.id)) return;
      const g = (await store.get(GROUP + gid))[GROUP + gid];
      if (g) openLeg(g.legs.includes(g.active) ? g.active : g.legs[0]);
    });
    $(".rtp-addto").addEventListener("change", async (e) => {
      const gid = e.target.value;
      e.target.value = "";
      if (gid) addToTrip(gid);
    });
    panel.querySelectorAll(".rtp-legmove").forEach((b) => b.addEventListener("click", () => moveLeg(+b.dataset.d)));
    $(".rtp-legtabs").addEventListener("click", (e) => {
      const b = e.target.closest("button");
      if (!b) return;
      if (b.classList.contains("rtp-newleg")) newLeg();
      else if (b.dataset.id && b.dataset.id !== trip.id) openLeg(b.dataset.id);
    });
    // Two clicks to take a leg out of the trip (it stays on screen, unsaved).
    $(".rtp-legremove").addEventListener("click", (e) => {
      const b = e.target;
      if (!b.classList.contains("rtp-armed")) {
        b.classList.add("rtp-armed");
        b.textContent = "Click again to remove this leg";
        setTimeout(() => { b.classList.remove("rtp-armed"); b.textContent = "Remove leg"; }, 4000);
        return;
      }
      b.classList.remove("rtp-armed");
      b.textContent = "Remove leg";
      removeLeg();
    });

    makeDraggable(panel, $(".rtp-head"));
    store.get([UI, "rtp:pos", "rtp:collapsed", "rtp:bubblesOff"]).then((o) => {
      ui = o[UI] || {
        pos: o["rtp:pos"] && o["rtp:pos"].left != null ? o["rtp:pos"] : null,
        collapsed: !!o["rtp:collapsed"],
        bubblesOff: !!o["rtp:bubblesOff"]
      };
      applyUi();
      placePanelInitially();
    });
    fillMyTrips();
  }

  function applyUi() {
    panel.classList.toggle("rtp-collapsed", !!ui.collapsed);
    $(".rtp-min").textContent = ui.collapsed ? "+" : "–";
    $(".rtp-min").title = ui.collapsed ? "Expand" : "Minimize";
    layer.classList.toggle("rtp-off", !!ui.bubblesOff);
    $(".rtp-toggle").textContent = ui.bubblesOff ? "Bubbles: off" : "Bubbles: on";
  }

  function defaultName() {
    if (!trip) return "My trip";
    const n = trip.order.map((id) => (trip.stops[id].name || "").split(",")[0].trim());
    return n.length ? `${n[0]} → ${n[n.length - 1]}` : "My trip";
  }

  // ---- Saved trips and their legs ------------------------------------------------
  const legIndex = () => (group ? group.legs.indexOf(trip.id) : -1);
  const legRec = (id) => (id === trip.id ? trip : sibs[id]);

  function saveNewTrip(name) {
    const g = C.newGroup(newId(), name);
    g.legs = [trip.id];
    g.active = trip.id;
    Object.assign(trip, { saved: true, group: g.id, name: "", follow: false, url: cleanUrl(location.href) });
    group = g; sibs = {};
    store.set({ [GROUP + g.id]: g });
    persist(true);
  }

  // "Save as new trip": copies every leg; the copy is what you edit from now on.
  function copyTrip(name) {
    persist(true);
    const g = C.newGroup(newId(), name);
    const out = {}, newIds = {};
    for (const id of group.legs) newIds[id] = newId();
    const copies = {};
    for (const id of group.legs) {
      const r = legRec(id);
      if (!r) continue;
      const c = JSON.parse(JSON.stringify(r));
      Object.assign(c, { id: newIds[id], group: g.id, createdAt: Date.now(), rev: 0, writer: PAGE });
      copies[c.id] = c;
      g.legs.push(c.id);
      out[TRIP + c.id] = c;
    }
    g.active = newIds[trip.id];
    out[GROUP + g.id] = g;
    store.set(out);
    group = g;
    trip = copies[g.active];
    delete copies[g.active];
    sibs = copies;
    linkTab();
  }

  // Puts the route on screen at the end of a saved trip, starting when the
  // trip's last leg ends.
  async function addToTrip(gid) {
    const g = (await store.get(GROUP + gid))[GROUP + gid];
    if (!g) return;
    if (group && trip.group) { const k = group.legs.indexOf(trip.id); if (k >= 0) group.legs.splice(k, 1); }
    g.legs.push(trip.id);
    g.active = trip.id;
    g.updatedAt = Date.now();
    Object.assign(trip, { saved: true, group: g.id, name: "", follow: g.legs.length > 1, url: cleanUrl(location.href) });
    await store.set({ [GROUP + g.id]: g });
    await loadGroup();
    persist(true);
    refresh();
    fillMyTrips();
  }

  // A leg that becomes the trip's first one needs a start date of its own:
  // keep the date it had while it was following.
  function fixFirstLeg(id, S) {
    const r = legRec(id), k = S.ids.indexOf(id);
    if (!r || k < 0 || C.validDate(r.start)) return null;
    r.start = S.all[k].startDate || "";
    return r;
  }

  function removeLeg() {
    if (!group) return;
    const S = schedules();
    if (trip.follow && !C.validDate(trip.start)) trip.start = S.cur.startDate || "";
    if (S.k === 0 && S.ids[1]) {
      const next = fixFirstLeg(S.ids[1], S);
      if (next) store.set({ [TRIP + next.id]: Object.assign(next, { writer: PAGE }) });
    }
    const g = group;
    g.legs = g.legs.filter((id) => id !== trip.id);
    if (g.active === trip.id) g.active = g.legs[0] || "";
    Object.assign(trip, { saved: false, group: "", follow: false, name: "" });
    group = null; sibs = {};
    if (g.legs.length) store.set({ [GROUP + g.id]: g }); else store.remove(GROUP + g.id);
    persist(true);
    refresh();
    fillMyTrips();
  }

  function moveLeg(d) {
    if (!group) return;
    const S = schedules(), k = S.k, j = k + d;
    if (k < 0 || j < 0 || j >= group.legs.length) return;
    const out = {};
    // Whichever leg ends up first keeps the dates it had.
    if (j === 0 || k === 0) {
      const first = fixFirstLeg(j === 0 ? trip.id : group.legs[1], S);
      if (first && first !== trip) out[TRIP + first.id] = Object.assign(first, { writer: PAGE });
    }
    group.legs.splice(k, 1);
    group.legs.splice(j, 0, trip.id);
    group.updatedAt = Date.now();
    out[GROUP + group.id] = group;
    store.set(out);
    persist(true);
    refresh();
  }

  // Shows another leg: Google Maps loads its route and the panel follows.
  async function openLeg(id) {
    const r = id === trip.id ? trip : sibs[id] || (await store.get(TRIP + id))[TRIP + id];
    if (!r || !r.url) return;
    persist(true);
    await ask({ type: "tab:set", tripId: id }).catch(() => {});
    location.href = r.url;
  }

  // A new leg starts where the trip's last leg ends and, as a first guess,
  // heads back to where the trip began. Change the stops in Google as you like;
  // the next route that comes up becomes the new leg.
  async function newLeg() {
    if (!group) return;
    persist(true);
    const first = legRec(group.legs[0]), lastLeg = legRec(group.legs[group.legs.length - 1]);
    const nameAt = (r, i) => { const id = r && r.order[i < 0 ? r.order.length + i : i]; return (id && r.stops[id].name) || ""; };
    const from = nameAt(lastLeg, -1);
    let to = nameAt(first, 0);
    if (C.normName(to) === C.normName(from)) to = nameAt(first, 1);
    const part = (n) => encodeURIComponent(n).replace(/%20/g, "+").replace(/%2C/g, ",");
    await ask({ type: "tab:set", tripId: "newleg:" + group.id }).catch(() => {});
    location.href = location.origin + "/maps/dir/" + [from, to].filter(Boolean).map(part).join("/") + "/";
  }

  async function fillMyTrips() {
    if (!panel) return;
    const { groups } = await loadAll();
    groups.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    const sel = $(".rtp-mytrips"), add = $(".rtp-addto");
    const cur = group && group.id;
    sel.innerHTML = `<option value="">My trips (${groups.length})</option>` +
      groups.map((g) => `<option value="${esc(g.id)}"${g.id === cur ? " disabled" : ""}>${esc(g.name || "Untitled")}${g.id === cur ? " (open)" : ""}</option>`).join("");
    sel.value = "";
    add.innerHTML = `<option value="">Add to a trip as a leg…</option>` +
      groups.map((g) => `<option value="${esc(g.id)}">${esc(g.name || "Untitled")} (leg ${g.legs.length + 1})</option>`).join("");
    add.value = "";
    add.hidden = !!(trip && trip.saved) || !groups.length;
  }

  // First time the panel shows (and the user hasn't placed it): pick the
  // corner of the map that covers the least of the route.
  function placePanelInitially() {
    if (ui.pos) { setPanelPos(ui.pos.left, ui.pos.top); panel.style.visibility = ""; return; }
    const tryPlace = (attempt) => {
      const pts = bubblePoints();
      if ((!pts.length || !mapRect()) && attempt < 10) { setTimeout(() => tryPlace(attempt + 1), 300); return; }
      const best = bestCorner(pts);
      setPanelPos(best.pos[0], best.pos[1]);
      panel.style.visibility = "";
    };
    tryPlace(0);
  }

  // How much of the route (pins plus room for their bubbles) a panel at
  // `pos` would cover; a pin under the panel costs far more than area.
  function coverCost(pos, pts, w, h) {
    if (!pts.length) return 0;
    let box = null;
    for (const p of pts) {
      box = box ? [Math.min(box[0], p[0]), Math.min(box[1], p[1]), Math.max(box[2], p[0]), Math.max(box[3], p[1])] : [p[0], p[1], p[0], p[1]];
    }
    const bx0 = box[0] - 90, by0 = box[1] - 80, bx1 = box[2] + 90, by1 = box[3] + 20;
    const ox = Math.max(0, Math.min(pos[0] + w, bx1) - Math.max(pos[0], bx0));
    const oy = Math.max(0, Math.min(pos[1] + h, by1) - Math.max(pos[1], by0));
    let cost = ox * oy;
    for (const p of pts) if (p[0] > pos[0] - 60 && p[0] < pos[0] + w + 60 && p[1] > pos[1] && p[1] < pos[1] + h + 60) cost += 1e6;
    return cost;
  }
  function panelSize() {
    return [panel.offsetWidth || 330, Math.min(panel.offsetHeight || 420, window.innerHeight - 100)];
  }
  function bestCorner(pts) {
    const [w, h] = panelSize();
    const left0 = Math.max(sidebarRight(), 0) + 12, right0 = window.innerWidth - w - 16;
    const cands = [
      [right0, 76], [right0, window.innerHeight - h - 24], [left0, 76], [left0, window.innerHeight - h - 24]
    ];
    let best = { pos: cands[0], cost: Infinity };
    for (const c of cands) {
      const cost = coverCost(c, pts, w, h);
      if (cost < best.cost) best = { pos: c, cost };
    }
    return best;
  }

  // Google re-fits the map when the route changes (a stop added, the page
  // loading). If the panel was placed for you and now covers the route, move it.
  // Never while you're using it, and never once you've dragged it somewhere.
  function maybeMovePanel() {
    if (!panel || ui.pos || panel.style.visibility === "hidden" || ui.collapsed) return;
    if (panel.contains(document.activeElement) || panel.matches(":hover")) return;
    const pts = bubblePoints();
    if (!pts.length) return;
    const [w, h] = panelSize();
    const r = panel.getBoundingClientRect();
    const now = coverCost([r.left, r.top], pts, w, h);
    if (now === 0) return;
    const best = bestCorner(pts);
    if (best.cost < now) setPanelPos(best.pos[0], best.pos[1]);
  }

  function setPanelPos(left, top) {
    const w = panel.offsetWidth || 330, h = 40;
    left = Math.min(Math.max(0, left), window.innerWidth - w);
    top = Math.min(Math.max(0, top), window.innerHeight - h);
    panel.style.left = left + "px";
    panel.style.top = top + "px";
    panel.style.right = "auto";
  }

  function makeDraggable(el, handle) {
    let sx, sy, ox, oy, dragging = false;
    handle.addEventListener("pointerdown", (e) => {
      if (e.target.closest("button")) return;
      dragging = true;
      const r = el.getBoundingClientRect();
      sx = e.clientX; sy = e.clientY; ox = r.left; oy = r.top;
      handle.setPointerCapture(e.pointerId);
    });
    handle.addEventListener("pointermove", (e) => {
      if (dragging) setPanelPos(ox + e.clientX - sx, oy + e.clientY - sy);
    });
    const end = () => {
      if (!dragging) return;
      dragging = false;
      ui.pos = { left: parseFloat(el.style.left), top: parseFloat(el.style.top) };
      store.set({ [UI]: ui });
    };
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
  }

  // Rebuilds the stop rows (only when the stop list itself changes, so typing
  // in an input never loses focus).
  let builtFor = "";
  function buildList() {
    if (!panel || !trip) return;
    const key = trip.id + "|" + trip.order.join(",") + "|" + trip.order.map((id) => trip.stops[id].name).join("|");
    if (key !== builtFor) {
      builtFor = key;
      const last = trip.order.length - 1;
      let html = "";
      trip.order.forEach((id, i) => {
        const r = trip.stops[id];
        if (i > 0) html += `<div class="rtp-leg" data-leg="${i - 1}"></div>`;
        html += `
          <div class="rtp-stop">
            <span class="rtp-badge">${C.letter(i)}</span>
            <div class="rtp-stop-main">
              <div class="rtp-name" title="${esc(r.name)}">${esc(r.name)}</div>
              <div class="rtp-arr" data-i="${i}"></div>
              <div class="rtp-dep" data-i="${i}">
                <span class="rtp-deptext"></span>
                ${i < last ? `<button class="rtp-link rtp-leavebtn" data-i="${i}" title="Set a different leave time for this stop"></button>` : ""}
              </div>
              <div class="rtp-leaveedit" data-i="${i}" hidden>
                Leave at <input type="time" class="rtp-stopleave" data-i="${i}" step="300">
                <button class="rtp-link rtp-leavereset" data-i="${i}">Use default</button>
              </div>
            </div>
            ${i > 0
              ? `<label class="rtp-n">Nights <input type="number" min="0" max="365" class="rtp-nights" data-i="${i}"></label>`
              : `<span class="rtp-n rtp-startlbl">Start</span>`}
          </div>`;
      });
      $(".rtp-list").innerHTML = html;
    }
    // Inputs: set values without disturbing the one being typed in.
    const set = (el, v) => { if (el && document.activeElement !== el && el.value !== v) el.value = v; };
    set($(".rtp-start"), trip.start || "");
    set($(".rtp-leave"), trip.leave || "07:00");
    set($(".rtp-max"), String(trip.maxHours || 0));
    trip.order.forEach((id, i) => {
      set(panel.querySelector(`.rtp-nights[data-i="${i}"]`), String(trip.stops[id].nights || 0));
      set(panel.querySelector(`.rtp-stopleave[data-i="${i}"]`), trip.stops[id].leave || trip.leave || "07:00");
    });
  }

  function refresh() {
    if (!panel || !trip) return;
    buildList();
    const S = schedules(), sch = S.cur, k = S.k;
    const last = trip.order.length - 1;
    const following = k > 0 && !!trip.follow;
    const nextFollows = k >= 0 && k < S.ids.length - 1 && !!(sibs[S.ids[k + 1]] || {}).follow;

    $(".rtp-status").textContent = status;
    $(".rtp-status").style.display = status ? "" : "none";

    // Save bar
    $(".rtp-saved").innerHTML = group ? `Saved as <b>${esc(group.name)}</b>` : `<span class="rtp-muted">Not saved</span>`;
    $(".rtp-save").hidden = !!group;
    $(".rtp-saveas").hidden = !group;
    $(".rtp-addto").hidden = !!group || $(".rtp-addto").options.length <= 1;

    // Legs of the saved trip: tabs to switch Google Maps to another leg.
    $(".rtp-legs").hidden = !group;
    if (group) {
      const tabs = group.legs.map((id, i) => {
        const r = legRec(id);
        const title = r ? C.stopsLine(r.order.map((s) => r.stops[s] && r.stops[s].name), 4) : "";
        return `<button class="rtp-legtab${id === trip.id ? " rtp-on" : ""}" data-id="${esc(id)}" title="${esc(title)}">${esc(C.legLabel(r, i))}</button>`;
      }).join("");
      const html = tabs + `<button class="rtp-legtab rtp-newleg" title="Start another leg (Google Maps allows about 10 stops per route)">+ New leg</button>`;
      if ($(".rtp-legtabs").innerHTML !== html) $(".rtp-legtabs").innerHTML = html;
      $(".rtp-legname").textContent = `Leg ${k + 1} of ${group.legs.length}` + (trip.name ? `: ${trip.name}` : "");
      panel.querySelectorAll(".rtp-legmove").forEach((b) => {
        b.hidden = group.legs.length < 2;
        b.disabled = k + +b.dataset.d < 0 || k + +b.dataset.d >= group.legs.length;
      });
    }

    // Start: a date of its own, or when the previous leg ends.
    $(".rtp-follow").hidden = !(k > 0);
    if (k > 0) {
      $(".rtp-follow-in").checked = following;
      $(".rtp-follow-txt").textContent = `Start when ${C.legLabel(legRec(S.ids[k - 1]), k - 1)} ends`;
    }
    const startIn = $(".rtp-start");
    startIn.disabled = following;
    if (following && document.activeElement !== startIn) startIn.value = sch.startDate || "";

    panel.querySelectorAll(".rtp-leg").forEach((el) => {
      const k = +el.dataset.leg;
      const leg = legs && legs[k];
      if (!leg) { el.innerHTML = `<span class="rtp-car">🚗</span> <span class="rtp-muted">…</span>`; return; }
      const road = sch.roadNights[k];
      el.innerHTML = `<span class="rtp-car">🚗</span> <b>${C.fmtDur(leg.seconds)}</b> · ${C.fmtMiles(leg.meters)}` +
        (road ? ` <span class="rtp-road">+${road} night${road > 1 ? "s" : ""} on the road</span>` : "");
    });

    const have = sch.dated && sch.arrive[last] != null;
    trip.order.forEach((id, i) => {
      const r = trip.stops[id];
      const arr = panel.querySelector(`.rtp-arr[data-i="${i}"]`);
      const dep = panel.querySelector(`.rtp-dep[data-i="${i}"]`);
      const leaveStr = C.fmtClock(r.leave || trip.leave || "07:00");
      const btn = dep.querySelector(".rtp-leavebtn");
      if (btn) {
        btn.textContent = "✎";
        btn.title = r.leave ? `Leaves at ${leaveStr} (its own time). Click to change.` : `Leaves at ${leaveStr} (the default). Click to set a different time for this stop.`;
        btn.classList.toggle("rtp-custom", !!r.leave);
      }
      let a = "", d = "";
      if (i === 0) {
        if (sch.blocked) d = `Starts when ${C.legLabel(legRec(S.ids[k - 1]), k - 1)} ends (it has no dates yet)`;
        else if (!sch.dated) d = "Pick a start date above";
        else d = `Leave ${C.fmtWhen(sch.depart[0], sch.tz[0])}`;
      } else if (have) {
        a = `Arrive ${C.fmtWhen(sch.arrive[i], sch.tz[i])}`;
        if (i < last) {
          d = sch.depart[i] !== sch.arrive[i] ? `Leave ${C.fmtWhen(sch.depart[i], sch.tz[i])}` : "Continue the same day";
        } else if (nextFollows) {
          d = sch.depart[i] !== sch.arrive[i] ? `Leave ${C.fmtWhen(sch.depart[i], sch.tz[i])} (next leg)` : "Next leg continues the same day";
        } else if (sch.nights[i] > 0) {
          d = `${k >= 0 && k < S.ids.length - 1 ? "Leg" : "Trip"} ends ${C.fmtDateStr(sch.endDate)}`;
        }
      } else if (sch.dated && !legs) {
        a = `<span class="rtp-muted">Waiting for drive times…</span>`;
      }
      if (!have && i > 0 && i < last && r.leave) d = `Leaves at ${leaveStr}`;
      arr.innerHTML = a;
      dep.querySelector(".rtp-deptext").innerHTML = esc(d).replace(/^(Pick a start date above)$/, `<span class="rtp-muted">$1</span>`);
      dep.style.display = d || btn ? "" : "none";
    });

    const tot = $(".rtp-total");
    if (legs) {
      const secs = total ? total.seconds : legs.reduce((a, l) => a + l.seconds, 0);
      const meters = total ? total.meters : legs.reduce((a, l) => a + l.meters, 0);
      const roadN = sch.roadNights.reduce((a, b) => a + b, 0);
      let html = `<div><b>Total driving:</b> ${C.fmtDur(secs)} · ${C.fmtMiles(meters)}</div>`;
      html += `<div><b>Nights:</b> ${sch.totalNights}${roadN ? ` (${sch.stayNights} at stops + ${roadN} on the road)` : ""}</div>`;
      if (have) {
        html += `<div><b>${group ? "This leg" : "Trip"}:</b> ${C.fmtDateStr(sch.startDate)} → ${C.fmtDateStr(sch.endDate)} (${sch.days} day${sch.days === 1 ? "" : "s"})</div>`;
      }
      tot.innerHTML = html;
    } else tot.innerHTML = "";
    // The whole trip, from the first leg's start to the last leg's end.
    if (S.all && S.all.length > 1) {
      const a = S.all[0], z = S.all[S.all.length - 1];
      const nights = S.all.reduce((n, x) => n + x.totalNights, 0);
      tot.innerHTML += a.dated && z.endDate
        ? `<div><b>Whole trip:</b> ${C.fmtDateStr(a.startDate)} → ${C.fmtDateStr(z.endDate, true)} (${C.daysBetween(a.startDate, z.endDate) + 1} days, ${S.all.length} legs, ${nights} nights)</div>`
        : `<div class="rtp-muted">Whole trip: ${a.dated
          ? "dates appear once every leg has its drive times (open each leg once)."
          : `give ${esc(C.legLabel(legRec(S.ids[0]), 0))} a start date to see the dates.`}</div>`;
    }

    $(".rtp-src").textContent =
      source === "google" ? "Drive times and distances from Google Maps." :
      source === "osm" ? "⚠ Estimates from OpenStreetMap (OSRM), not Google: Google's times couldn't be read. They can be hours off." : "";
    $(".rtp-reload").style.display = source ? "" : "none";

    // This leg's first stop is where the leg before ended: show the whole stay there.
    let prevArrive = null;
    if (k > 0 && sch.follows && !sch.blocked) {
      const p = S.all[k - 1];
      prevArrive = p.arrive[p.arrive.length - 1];
    }
    buildBubbles(sch, nextFollows, prevArrive);
  }

  // ---- Map bubbles ------------------------------------------------------------------
  let bubbleWorld = []; // world coordinates per bubble element

  // A week chart: 7 bars (S M T W T F S), midnight at the bottom; blue = the time
  // spent there. A stay that touches more than one calendar week shows one week at
  // a time, fading to the next every 2 seconds (all charts take turns together).
  const WEEK_FADE_MS = 2000;
  function weekChart(spells, tz) {
    const weeks = C.weekBars(spells, tz);
    if (!weeks.length) return "";
    const rows = weeks.map((w, n) => {
      const bars = w.days.map((d, k) =>
        `<div class="rtp-wk-day"><div class="rtp-wk-bar">${d.fills.map(([a, b]) =>
          `<i style="bottom:${(a * 100).toFixed(1)}%;height:${((b - a) * 100).toFixed(1)}%"></i>`).join("")}</div>` +
        `<span>${C.DOW[k][0]}</span></div>`).join("");
      return `<div class="rtp-wk${n === 0 ? " rtp-on" : ""}" title="Week of ${esc(C.fmtDateStr(w.week))}">${bars}</div>`;
    }).join("");
    return `<div class="rtp-wk-wrap${weeks.length > 1 ? " rtp-wk-multi" : ""}">${rows}</div>`;
  }
  let weekTick = 0;
  setInterval(() => {
    if (!layer || layer.classList.contains("rtp-off")) return;
    const multi = layer.querySelectorAll(".rtp-wk-multi");
    if (!multi.length) return;
    weekTick++;
    for (const w of multi) {
      const n = w.children.length;
      [...w.children].forEach((c, k) => c.classList.toggle("rtp-on", k === weekTick % n));
    }
  }, WEEK_FADE_MS);

  // "Arrive / Tue / Jun 1 / 9:46 AM PDT": one row, each part in its own column.
  function whenRow(label, t, tz, cls) {
    const [day, date] = C.fmtDay(t, tz).split(", ");
    return `<span class="${cls}">${label}</span><span class="${cls}">${esc(day)}</span>` +
      `<span class="${cls}">${esc(date || "")}</span><span class="${cls} rtp-b-t">${timeWithZone(C.fmtTime(t, tz))}</span>`;
  }
  // "9:46 AM PDT" → "9:46 AM" followed by a small "PDT" sitting on the same baseline.
  function timeWithZone(s) {
    const m = /^(.*\d\s*[AP]M)\s+(.+)$/i.exec(s);
    return m ? `${esc(m[1])}<small class="rtp-b-tz">${esc(m[2])}</small>` : esc(s);
  }

  // Stop bubbles (on each pin): letter, name and a week chart of the time spent
  // there, then the Arrive and Leave rows. The trip's very first and very last
  // stops get no chart. Drive bubbles (halfway between two stops): the drive time
  // (and any nights on the road). Bubbles that would overlap are lifted on a
  // longer pointer line (see placeBubbles).
  //   prevArrive: when you got to this leg's first stop at the end of the leg before
  function buildBubbles(sch, nextFollows, prevArrive) {
    if (!layer) return;
    const last = trip.order.length - 1;
    const have = sch.dated && sch.arrive[last] != null;
    let html = "";
    bubbleWorld = [];
    const pts = trip.order.map((id) => { const c = coordOf(id); return c ? C.toWorld(c.lat, c.lng) : null; });
    trip.order.forEach((id, i) => {
      if (!pts[i]) return;
      let rows = "", spell = null;
      const hasLeave = i < last || sch.nights[i] > 0 || nextFollows;
      const tripStart = i === 0 && prevArrive == null;
      const tripEnd = i === last && !nextFollows;
      if (have) {
        const arr = i === 0 ? prevArrive : sch.arrive[i];
        if (arr != null) rows += whenRow("Arrive", arr, sch.tz[i], "rtp-b-arr");
        if (hasLeave) rows += whenRow("Leave", sch.depart[i], sch.tz[i], "rtp-b-lv");
        // A stop you only pass through gets a short mark at its arrival time.
        if (!tripStart && !tripEnd && arr != null) spell = [arr, Math.max(sch.depart[i], arr + 30 * 60e3)];
      }
      const chart = spell ? weekChart([spell], sch.tz[i]) : "";
      html += `<div class="rtp-bubble rtp-stop-b${i === last ? " rtp-last" : ""}"><div class="rtp-b-stem"></div><div class="rtp-b-box">
          <div class="rtp-b-main"><span class="rtp-b-letter">${C.letter(i)}</span><span class="rtp-b-name">${esc((trip.stops[id].name || "").split(",")[0])}</span>${chart}</div>
          ${rows ? `<div class="rtp-b-rows">${rows}</div>` : ""}
        </div></div>`;
      bubbleWorld.push(pts[i]);
    });
    // Drive bubbles, at the halfway point of the straight line between two stops
    // (Google doesn't share the road's shape, so it sits near the route, not on it).
    for (let i = 1; i <= last; i++) {
      const a = pts[i - 1], b = pts[i];
      if (!a || !b) continue;
      let dx = b[0] - a[0];
      if (dx > 0.5) dx -= 1; else if (dx < -0.5) dx += 1;
      const mid = [((a[0] + dx / 2) % 1 + 1) % 1, (a[1] + b[1]) / 2];
      const leg = legs && legs[i - 1];
      const road = sch.roadNights[i - 1];
      html += `<div class="rtp-bubble rtp-drive"><div class="rtp-b-stem"></div><div class="rtp-b-box">
          <div class="rtp-b-main"><span class="rtp-b-letter rtp-b-route">${C.letter(i - 1)}→${C.letter(i)}</span><span class="rtp-b-dur">${leg ? C.fmtDur(leg.seconds) : "…"}</span></div>
          ${road ? `<div class="rtp-b-road">${road} night${road > 1 ? "s" : ""} on the road</div>` : ""}
        </div></div>`;
      bubbleWorld.push(mid);
    }
    layer.innerHTML = html;
    bubbleSizes = null;
    placeBubbles(true);
  }

  // Keep bubbles from overlapping: going from the lowest on screen upward, lift a
  // bubble (lengthening its pointer line) until it clears every bubble placed so far.
  let bubbleSizes = null; // [{ w, h, base }] per bubble, measured once after building
  const GAP = 4;
  function measureBubbles() {
    bubbleSizes = [...layer.children].map((el) => {
      const box = el.querySelector(".rtp-b-box");
      return { w: box.offsetWidth, h: box.offsetHeight, base: parseFloat(getComputedStyle(el).getPropertyValue("--base")) || 16 };
    });
    if (bubbleSizes.some((z) => !z.w)) bubbleSizes = null; // hidden: try again later
  }
  function liftBubbles(points, visible) {
    if (!bubbleSizes) measureBubbles();
    const lifts = points.map(() => 0);
    if (!bubbleSizes) return lifts;
    const order = points.map((_, k) => k).filter((k) => visible[k]).sort((a, b) => points[b][1] - points[a][1]);
    const placed = [];
    for (const k of order) {
      const { w, h, base } = bubbleSizes[k];
      const [x, y] = points[k];
      let lift = 0;
      for (let guard = 0; guard < 50; guard++) {
        const bottom = y - base - lift, top = bottom - h;
        const hit = placed.find((r) => x - w / 2 < r.right + GAP && x + w / 2 > r.left - GAP && top < r.bottom + GAP && bottom > r.top - GAP);
        if (!hit) break;
        lift = y - base - (hit.top - GAP);
      }
      lifts[k] = lift;
      const bottom = y - base - lift;
      placed.push({ left: x - w / 2, right: x + w / 2, top: bottom - h, bottom });
    }
    return lifts;
  }

  // ---- Keeping bubbles on their pins while the map moves ----------------------------
  // Google draws its map and pins in WebGL and only updates the URL's @lat,lng,zoom
  // once movement stops; nothing on the page tracks the map frame by frame
  // (checked Dec 2026). So we keep our own estimate of the camera: drags move
  // it 1:1 with the pointer, flicks coast like Google's (~200 ms decay), wheel,
  // button, double-click and keyboard zooms ease toward the new zoom around the
  // same point Google uses, and every URL update snaps it to the exact view.
  const DRAG_START_PX = 4;       // Google ignores the first few px of a drag
  const COAST_TAU = 200;         // ms; flick distance ≈ release speed × 200 ms
  const COAST_MIN_SPEED = 0.15;  // px/ms; slower releases don't coast
  const ZOOM_TAU = 80;           // ms; how fast our zoom eases to its target

  let cam = null;          // { x, y, zoom } estimate, world coords
  let urlCam = null;       // last exact view from the URL
  let drag = null, coast = null, zoomTo = null, snapAnim = null;
  let unknownMotion = false; // something we can't model: hide until the URL updates
  let lastMapInput = 0;      // when you last panned or zoomed the map yourself
  let unknownSince = 0;
  function setUnknown() { unknownMotion = true; unknownSince = Date.now(); placeBubbles(); }
  let rafId = 0, lastFrame = 0;
  let geomCache = null;

  function mapRect() {
    let best = null, area = 0;
    for (const c of document.querySelectorAll("canvas")) {
      const r = c.getBoundingClientRect();
      if (r.width * r.height > area) { area = r.width * r.height; best = r; }
    }
    return best && area > 40000 ? best : null;
  }
  function sidebarRight() {
    const m = document.querySelector('[role="main"]');
    if (!m) return 0;
    const r = m.getBoundingClientRect();
    return r.width > 0 && r.right > 0 && r.left < window.innerWidth / 2 ? r.right : 0;
  }
  // Map geometry, measured when idle and reused during motion.
  function geom(fresh) {
    if (fresh || !geomCache) {
      const r = mapRect();
      geomCache = r ? { r, cx: r.left + r.width / 2, cy: r.top + r.height / 2, side: sidebarRight() } : null;
    }
    return geomCache;
  }
  window.addEventListener("resize", () => placeBubbles(true));

  function bubblePoints() {
    const g = geom(true);
    if (!cam || !g) return [];
    return bubbleWorld.map((w) => C.worldToScreen(cam, w, g.cx, g.cy));
  }

  function placeBubbles(freshGeom) {
    if (!layer) return;
    const g = geom(!!freshGeom);
    const show = cam && g && !unknownMotion;
    layer.classList.toggle("rtp-hidden", !show);
    if (!show) return;
    // Fade a little during a big, fast zoom.
    const fast = zoomTo && Math.abs(zoomTo.target - cam.zoom) > 0.75;
    layer.style.opacity = fast ? "0.35" : "";
    const els = layer.children;
    const pts = [], inside = [];
    for (let k = 0; k < els.length; k++) {
      const p = C.worldToScreen(cam, bubbleWorld[k], g.cx, g.cy);
      pts.push(p);
      inside.push(p[0] > g.r.left && p[0] < g.r.right && p[1] > g.r.top && p[1] < g.r.bottom && p[0] > g.side + 4);
    }
    const lifts = liftBubbles(pts, inside);
    for (let k = 0; k < els.length; k++) {
      const el = els[k], p = pts[k];
      el.style.display = inside[k] ? "" : "none";
      if (!inside[k]) continue;
      el.style.transform = `translate3d(${p[0].toFixed(1)}px, ${p[1].toFixed(1)}px, 0)`;
      el.style.setProperty("--lift", lifts[k].toFixed(1) + "px");
    }
  }

  function kick() { if (!rafId) { lastFrame = performance.now(); rafId = requestAnimationFrame(frame); } }

  function frame(now) {
    rafId = 0;
    const dt = Math.min(64, Math.max(1, now - lastFrame));
    lastFrame = now;
    const g = geom(false);
    let busy = false;
    if (cam && g) {
      if (coast) {
        const f = 1 - Math.exp(-(now - coast.t0) / COAST_TAU);
        const ox = coast.vx * COAST_TAU * f, oy = coast.vy * COAST_TAU * f;
        C.panBy(cam, ox - coast.ox, oy - coast.oy);
        coast.ox = ox; coast.oy = oy;
        const left = Math.hypot(coast.vx, coast.vy) * COAST_TAU * (1 - f);
        if (left < 0.3) coast = null; else busy = true;
      }
      if (zoomTo) {
        const k = 1 - Math.exp(-dt / ZOOM_TAU);
        let z = cam.zoom + (zoomTo.target - cam.zoom) * k;
        if (Math.abs(zoomTo.target - z) < 0.002) z = zoomTo.target;
        C.zoomAround(cam, z, zoomTo.ax, zoomTo.ay, g.cx, g.cy);
        if (z === zoomTo.target) zoomTo = null; else busy = true;
      }
      if (snapAnim) {
        const f = Math.min(1, (now - snapAnim.t0) / 160);
        const e = f * (2 - f);
        let dx = snapAnim.to.x - snapAnim.from.x;
        if (dx > 0.5) dx -= 1; else if (dx < -0.5) dx += 1;
        cam = {
          x: snapAnim.from.x + dx * e,
          y: snapAnim.from.y + (snapAnim.to.y - snapAnim.from.y) * e,
          zoom: snapAnim.from.zoom + (snapAnim.to.zoom - snapAnim.from.zoom) * e
        };
        if (f >= 1) { cam = Object.assign({}, snapAnim.to); snapAnim = null; } else busy = true;
      }
    }
    placeBubbles();
    if (busy) kick();
  }

  // The URL's @view changed: Google has finished moving. Snap to it exactly.
  function onUrlView(v) {
    const target = C.cameraFromView(v);
    urlCam = target;
    if (!cam) { cam = Object.assign({}, target); unknownMotion = false; placeBubbles(true); return; }
    if (drag && drag.panning) return; // stale; another update follows the drag
    coast = null;
    // Still mid-zoom from a later wheel tick: rebase it on the exact view.
    if (zoomTo && performance.now() - zoomTo.at < 150) {
      const pending = zoomTo.target - cam.zoom;
      cam = Object.assign({}, target);
      zoomTo.target = cam.zoom + pending;
      kick();
      return;
    }
    zoomTo = null;
    const g = geom(true);
    const wasHidden = unknownMotion;
    unknownMotion = false;
    // Small corrections glide; big ones jump.
    let far = true;
    if (g && !wasHidden && Math.abs(target.zoom - cam.zoom) < 0.3) {
      const a = C.worldToScreen(cam, [target.x, target.y], g.cx, g.cy);
      far = Math.hypot(a[0] - g.cx, a[1] - g.cy) > 60;
    }
    if (far) {
      snapAnim = null; cam = Object.assign({}, target); placeBubbles(true);
      // A jump you didn't cause is Google re-fitting the map to the route.
      if (Date.now() - lastMapInput > 3000) maybeMovePanel();
    }
    else { snapAnim = { from: Object.assign({}, cam), to: target, t0: performance.now() }; kick(); }
  }

  function startZoom(dz, ax, ay) {
    if (!cam || !dz) return;
    const base = zoomTo ? zoomTo.target : cam.zoom;
    const target = Math.max(1, Math.min(22, base + dz));
    snapAnim = null;
    zoomTo = { target, ax, ay, at: performance.now() };
    kick();
  }
  // Buttons and keyboard zoom around the middle of the visible map (right of the sidebar).
  function visibleCenter() {
    const g = geom(true);
    if (!g) return [0, 0];
    const left = Math.max(g.r.left, g.side);
    return [(left + g.r.right) / 2, g.cy];
  }

  const onMapCanvas = (e) => {
    const t = e.target;
    if (!t || t.tagName !== "CANVAS") return false;
    const g = geom(false);
    return !!g && t.getBoundingClientRect().width >= g.r.width - 1;
  };

  window.addEventListener("wheel", (e) => {
    if (!cam || !onMapCanvas(e)) return;
    lastMapInput = Date.now();
    coast = null;
    startZoom(C.wheelZoomDelta(e.deltaY, e.deltaMode, e.ctrlKey), e.clientX, e.clientY);
  }, { capture: true, passive: true });

  window.addEventListener("pointerdown", (e) => {
    if (!cam) return;
    if (drag && e.pointerId !== drag.id) { drag = null; setUnknown(); return; } // pinch
    if (!onMapCanvas(e)) return;
    lastMapInput = Date.now();
    if (e.button !== 0 || e.ctrlKey || e.shiftKey || e.altKey || e.metaKey) return;
    // Over the route line, a pin or a label Google shows a pointer cursor; a
    // drag there may reshape the route instead of panning, so don't follow it.
    const routeGrab = getComputedStyle(e.target).cursor === "pointer";
    coast = null;
    snapAnim = null;
    drag = { id: e.pointerId, x0: e.clientX, y0: e.clientY, lx: e.clientX, ly: e.clientY, panning: false, routeGrab, samples: [] };
  }, true);

  window.addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== drag.id || !cam) return;
    const x = e.clientX, y = e.clientY;
    if (!drag.panning) {
      if (Math.hypot(x - drag.x0, y - drag.y0) < DRAG_START_PX) return;
      // Google drops the movement up to this point too (checked live).
      drag.panning = true;
      drag.lx = x; drag.ly = y;
      drag.samples.push([performance.now(), x, y]); // so even one more move gives a release speed
      if (drag.routeGrab) setUnknown();
      return;
    }
    if (drag.routeGrab) return;
    C.panBy(cam, x - drag.lx, y - drag.ly);
    drag.lx = x; drag.ly = y;
    const t = performance.now();
    drag.samples.push([t, x, y]);
    while (drag.samples.length && t - drag.samples[0][0] > 80) drag.samples.shift();
    kick();
  }, true);

  function endDrag(e) {
    if (!drag || (e && e.pointerId !== drag.id)) return;
    const d = drag;
    drag = null;
    if (!d.panning || d.routeGrab || !cam) return;
    // Release speed over the last ~80 ms; a pause before letting go means no coast.
    const s = d.samples, now = performance.now();
    if (s.length >= 2 && now - s[s.length - 1][0] < 50) {
      // At least one frame: two moves a few ms apart don't mean a huge speed.
      const a = s[0], b = s[s.length - 1], dt = Math.max(16, b[0] - a[0]);
      const vx = (b[1] - a[1]) / dt, vy = (b[2] - a[2]) / dt;
      if (Math.hypot(vx, vy) > COAST_MIN_SPEED) coast = { vx, vy, t0: now, ox: 0, oy: 0 };
    }
    kick();
  }
  window.addEventListener("pointerup", endDrag, true);
  window.addEventListener("pointercancel", endDrag, true);

  window.addEventListener("dblclick", (e) => {
    if (!cam || !onMapCanvas(e)) return;
    lastMapInput = Date.now();
    startZoom(e.shiftKey ? -1 : 1, e.clientX, e.clientY);
  }, true);

  window.addEventListener("click", (e) => {
    if (!cam) return;
    const b = e.target.closest && e.target.closest("button");
    if (!b) return;
    const js = b.getAttribute("jsaction") || "";
    const dir = /zoom\.onZoomInClick/.test(js) ? 1 : /zoom\.onZoomOutClick/.test(js) ? -1 : 0;
    if (dir) { lastMapInput = Date.now(); const c = visibleCenter(); startZoom(dir, c[0], c[1]); }
  }, true);

  window.addEventListener("keydown", (e) => {
    if (!cam || e.ctrlKey || e.metaKey || e.altKey) return;
    const a = document.activeElement;
    if (a && (/^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) || a.isContentEditable)) return;
    if (e.target && e.target.closest && e.target.closest(".rtp-panel")) return;
    if (/^(\+|=|-|_|Arrow.*)$/.test(e.key)) lastMapInput = Date.now();
    if (e.key === "+" || e.key === "=") { const c = visibleCenter(); startZoom(1, c[0], c[1]); }
    else if (e.key === "-" || e.key === "_") { const c = visibleCenter(); startZoom(-1, c[0], c[1]); }
    else if (/^Arrow/.test(e.key)) setUnknown();
  }, true);

  // ---- Watching the URL -------------------------------------------------------------
  function hideAll() {
    route = null; stopsKey = ""; routeSig = "";
    loadToken++;
    clearTimeout(legsTimer);
    if (panel) panel.style.display = "none";
    if (layer) layer.innerHTML = "";
    bubbleWorld = [];
  }

  let tick = 0;
  function check() {
    if (!alive()) { clearInterval(timer); return; }
    if (++tick % 6 === 0) passiveRead();
    // Nothing came of it (e.g. a click on the route that didn't move anything).
    if (unknownMotion && !drag && Date.now() - unknownSince > 4000) { unknownMotion = false; placeBubbles(true); }
    // The sidebar or map can change size without a resize event (it loads late,
    // or you collapse the sidebar). Re-measure while the map is still.
    if (layer && layer.children.length && !drag && !coast && !zoomTo && !snapAnim) {
      const old = geomCache, g = geom(true);
      if (!old || !g || old.side !== g.side || old.r.left !== g.r.left || old.r.top !== g.r.top ||
          old.r.width !== g.r.width || old.r.height !== g.r.height) placeBubbles();
    }
    const href = location.href;
    if (href === lastHref) return;
    lastHref = href;
    const p = C.parseRouteUrl(href);
    if (!p || p.stops.length < 2) { hideAll(); return; }
    ensurePanel();
    panel.style.display = "";
    route = p;
    if (p.view) onUrlView(p.view);

    const key = JSON.stringify(p.stops.map((s) => [s.name, s.placeId, s.lat, s.lng]));
    const sig = C.identityKeys(p.stops).join("|") + "#" + p.routeData;
    const sigChanged = sig !== routeSig && !autoReading;
    if (sigChanged) {
      routeSig = sig;
      legs = null; total = null; source = "";
    }
    if (key !== stopsKey) {
      stopsKey = key;
      onStopsChanged(p.stops);
    } else if (sigChanged && trip && trip.saved) {
      trip.url = cleanUrl(href); // e.g. "avoid tolls" or a dragged route on a saved trip
      persist();
    }
    if (sigChanged) {
      if (trip && trip.legs && trip.legsSig === sig) { legs = trip.legs; total = trip.total; source = trip.source; }
      scheduleLegs();
    }
  }

  const timer = setInterval(check, 300);
  check();
})();
