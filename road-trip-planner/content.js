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
  const UI = "rtp.ui";                 // { pos, size: { w, h }, collapsed, bubblesOff, autosaveOff, condensed, driveStyle, otherLegs, placed }
  const DEFAULTS = "rtp.defaults";     // last used { start, leave }
  const OFF = "rtp.off";               // true: switched off (settings page / popup); trips are kept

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
  let off = null;         // the on/off switch: null until read, then true / false

  // ---- Saving ------------------------------------------------------------------
  // With autosave off (the panel's "Autosave" button), your changes to the trip
  // (dates, nights, leave times, notes, its stops) stay on screen until you
  // click "Save changes"; housekeeping (Google's drive times) still saves.
  let saveTimer = null;
  let savedSig = null;     // what the trip's own settings were when last written
  let dirty = false;       // unsaved changes while autosave is off
  const autosave = () => !ui.autosaveOff;
  function userSig(t) {
    if (!t) return "";
    return JSON.stringify([t.start, t.leave, t.name, t.order.map((id) => {
      const r = t.stops[id] || {};
      return [id, r.nights || 0, r.leave || "", r.note || ""];
    }), t.driveNotes || {}]);
  }
  const markSaved = () => { savedSig = userSig(trip); setDirty(false); };
  function setDirty(v) {
    if (dirty === v) return;
    dirty = v;
    if (panel) showSaveState();
  }
  // force: an explicit save (Save changes, Save trip, leg changes).
  function persist(now, force) {
    if (!trip) return;
    clearTimeout(saveTimer);
    if (!force && !autosave() && savedSig != null && userSig(trip) !== savedSig) { setDirty(true); return; }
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
      markSaved();
    };
    if (now) write(); else saveTimer = setTimeout(write, 200);
  }
  window.addEventListener("pagehide", () => { if (saveTimer) persist(true); });
  // Closing the tab with unsaved changes (autosave off): ask first.
  window.addEventListener("beforeunload", (e) => { if (dirty && !autosave()) { e.preventDefault(); e.returnValue = ""; } });

  function rememberDefaults() {
    if (!trip) return;
    store.set({ [DEFAULTS]: { start: trip.start, leave: trip.leave } });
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
    if (changes[OFF]) setOff(!!changes[OFF].newValue);
    // The settings page turned bubbles on or off, or reset the panel's spot.
    if (changes[UI] && panel) {
      const v = changes[UI].newValue || {};
      const resetPos = ui.pos && !v.pos;
      // (applyUi below also applies a size change, e.g. a reset from settings)
      ui = Object.assign({}, v);
      applyUi();
      if (resetPos && panel.style.display !== "none") placePanelInitially();
    }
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
    markSaved();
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
    // Switching legs in place (openLeg): that leg, unless the route on screen isn't it.
    const want = switchTo ? all.find((t) => t.id === switchTo) : null;
    switchTo = null;
    let chosen = newLegOf ? null : C.pickTrip(all, stops, want || current, linked);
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
    if (switched) { savedSig = created ? null : userSig(chosen); setDirty(false); }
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
    return a && /^(INPUT|TEXTAREA)$/.test(a.tagName) && !a.closest(".rtp-panel, .rtp-bubbles, .rtp-cal") && Date.now() - lastKey < 4000;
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
  const llOf = (r) => (r && typeof r.lat === "number" && typeof r.lng === "number" ? { lat: r.lat, lng: r.lng } : null);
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
      start: rec.start, leave: rec.leave, maxHours: 0, follow: !!rec.follow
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
  let panel, layer, lines, ui = {};
  const $ = (sel) => panel.querySelector(sel);

  function ensurePanel() {
    if (panel) return;
    panel = document.createElement("div");
    panel.className = "rtp-panel";
    panel.style.visibility = "hidden"; // until it has been placed
    panel.innerHTML = `
      <div class="rtp-head">
        <span class="rtp-title">Road trip planner</span>
        <button class="rtp-btn rtp-min" title="Minimize">–</button>
        <div class="rtp-tools">
          <button class="rtp-btn rtp-toggle" title="Show or hide the bubbles on the map">Bubbles: on</button>
          <button class="rtp-btn rtp-condensed" title="Shrink every bubble to its place and the whole days you spend there">Condensed: off</button>
          <button class="rtp-btn rtp-autosave" title="Save every change as you make it. Turn off to save only when you click Save changes.">Autosave: on</button>
        </div>
      </div>
      <div class="rtp-body">
        <div class="rtp-savebar">
          <span class="rtp-saved"></span>
          <button class="rtp-sbtn rtp-primary rtp-savechg" hidden>Save changes</button>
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
          <label>Start date <span class="rtp-datebox"><input type="date" class="rtp-start"><button type="button" class="rtp-calbtn" title="Pick a date" aria-label="Pick a date"><svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="12" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M1.5 6h13M5 1v3M11 1v3" stroke="currentColor" stroke-width="1.3" fill="none"/></svg></button></span></label>
          <label>Default leave time <input type="time" class="rtp-leave" step="300"></label>
        </div>
        <div class="rtp-status"></div>
        <div class="rtp-list"></div>
        <div class="rtp-total"></div>
        <div class="rtp-note"><span class="rtp-src"></span> <button class="rtp-link rtp-reload">Re-read from Google</button></div>
      </div>`;
    document.documentElement.appendChild(panel);

    lines = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    lines.setAttribute("class", "rtp-lines");
    lines.innerHTML = `<g></g>`;
    document.documentElement.appendChild(lines);
    layer = document.createElement("div");
    layer.className = "rtp-bubbles";
    document.documentElement.appendChild(layer);
    setupBubbleEvents();

    // Keep Google's keyboard shortcuts away from our inputs.
    for (const t of ["keydown", "keyup", "keypress"]) panel.addEventListener(t, (e) => e.stopPropagation());

    // Typing a date takes effect as you type; the calendar (our own, see
    // openCalendar) only changes the date when you click a day.
    $(".rtp-start").addEventListener("input", (e) => {
      if (trip.follow && legIndex() > 0) return;
      const v = e.target.value;
      if (v && +v.slice(0, 4) < 1900) return; // still typing the year
      setStart(v);
    });
    $(".rtp-start").addEventListener("keydown", (e) => {
      // Keys that would open Chrome's own picker open ours instead.
      if (e.key === "F4" || (e.altKey && e.key === "ArrowDown") || e.key === " ") { e.preventDefault(); openCalendar(); }
    });
    $(".rtp-calbtn").addEventListener("click", () => (cal && !cal.hidden ? closeCalendar() : openCalendar()));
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
    $(".rtp-condensed").addEventListener("click", () => {
      ui.condensed = !ui.condensed;
      applyUi();
      store.set({ [UI]: ui });
    });
    $(".rtp-autosave").addEventListener("click", () => {
      ui.autosaveOff = !ui.autosaveOff;
      if (!ui.autosaveOff && dirty) persist(true, true); // back on: save what's waiting
      applyUi();
      store.set({ [UI]: ui });
    });
    $(".rtp-savechg").addEventListener("click", () => persist(true, true));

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
        persist(true, true);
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
    $(".rtp-legtabs").addEventListener("contextmenu", (e) => {
      const b = e.target.closest("button[data-id]");
      if (!b || !group) return;
      e.preventDefault();
      legMenu(b.dataset.id, e.clientX, e.clientY);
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
    // Drag any edge or corner to resize.
    for (const e of ["n", "s", "e", "w", "ne", "nw", "se", "sw"]) {
      const h = document.createElement("div");
      h.className = "rtp-rz rtp-rz-" + e;
      h.dataset.e = e;
      panel.appendChild(h);
    }
    makeResizable(panel);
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

  let builtLook = "";
  function applyUi() {
    panel.classList.toggle("rtp-collapsed", !!ui.collapsed);
    $(".rtp-min").textContent = ui.collapsed ? "+" : "–";
    $(".rtp-min").title = ui.collapsed ? "Expand" : "Minimize";
    layer.classList.toggle("rtp-off", !!ui.bubblesOff);
    // How driving looks in the week charts (settings page): gray (default),
    // gold, or a black or gray road with gold dashes, still or moving.
    const ds = driveStyle(ui.driveStyle);
    for (const st of ["gold", "asphalt", "gray-road"]) layer.classList.toggle("rtp-drive-" + st, ds.look === st);
    layer.classList.toggle("rtp-drive-moving", ds.moving);
    $(".rtp-toggle").textContent = ui.bubblesOff ? "Bubbles: off" : "Bubbles: on";
    $(".rtp-autosave").textContent = ui.autosaveOff ? "Autosave: off" : "Autosave: on";
    $(".rtp-autosave").classList.toggle("rtp-btn-off", !!ui.autosaveOff);
    $(".rtp-condensed").textContent = ui.condensed ? "Condensed: on" : "Condensed: off";
    lines.classList.toggle("rtp-off", !!ui.bubblesOff);
    showSaveState();
    // Condensed or the other legs' setting changed: build the bubbles again.
    const look = `${!!ui.condensed}|${ui.otherLegs || ""}`;
    if (look !== builtLook) { builtLook = look; refresh(); }
    if (ui.bubblesOff) closeNotepad(true); else scheduleTrace(100);
    applySize();
    layoutGen++; placeBubbles();
  }

  function showSaveState() {
    if (!panel) return;
    const waiting = dirty && !autosave();
    $(".rtp-saved").innerHTML = (group ? `Saved as <b>${esc(group.name)}</b>` : `<span class="rtp-muted">Not saved</span>`) +
      (waiting ? ` <span class="rtp-unsaved">· unsaved changes</span>` : "");
    $(".rtp-savechg").hidden = !waiting;
  }

  // rtp.ui.driveStyle -> { look: "" (gray) | "gold" | "asphalt" | "gray-road", moving }.
  // ("concrete" from v2.8.0 is the gray road now; v2.8.1's vanishing roads fall back to the default.)
  function driveStyle(v) {
    const m = /^(gold|asphalt|gray-road|concrete)(-moving)?$/.exec(v || "");
    if (!m) return { look: "", moving: false };
    const look = m[1] === "concrete" ? "gray-road" : m[1];
    return { look, moving: !!m[2] && look !== "gold" };
  }

  function setStart(v) {
    if (!trip) return;
    trip.start = v;
    persist(); rememberDefaults(); refresh();
  }

  // ---- Start date calendar ---------------------------------------------------------
  // Chrome's own date picker changes the date as soon as you flip to another
  // month. This one only changes it when you click a day.
  let cal = null, calMonth = "";  // calMonth: "YYYY-MM" on show
  const todayStr = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
  function ensureCalendar() {
    if (cal) return;
    cal = document.createElement("div");
    cal.className = "rtp-cal";
    cal.hidden = true;
    document.documentElement.appendChild(cal);
    for (const t of ["keydown", "keyup", "keypress"]) cal.addEventListener(t, (e) => e.stopPropagation());
    cal.addEventListener("keydown", (e) => { if (e.key === "Escape") { closeCalendar(); $(".rtp-start").focus(); } });
    cal.addEventListener("click", (e) => {
      const b = e.target.closest("button");
      if (!b) return;
      if (b.dataset.m) { calMonth = shiftMonth(calMonth, +b.dataset.m); renderCalendar(); return; }
      if (b.dataset.d) {
        closeCalendar();
        const inp = $(".rtp-start");
        inp.value = b.dataset.d;
        setStart(b.dataset.d);
      }
    });
    // A click anywhere else closes it.
    document.addEventListener("pointerdown", (e) => {
      if (cal.hidden || cal.contains(e.target) || e.target.closest(".rtp-calbtn")) return;
      closeCalendar();
    }, true);
  }
  function shiftMonth(ym, d) {
    let [y, m] = ym.split("-").map(Number);
    m += d;
    while (m < 1) { m += 12; y--; }
    while (m > 12) { m -= 12; y++; }
    return `${y}-${String(m).padStart(2, "0")}`;
  }
  function renderCalendar() {
    const [y, m] = calMonth.split("-").map(Number);
    const first = `${calMonth}-01`;
    const startDay = C.addDays(first, -new Date(Date.UTC(y, m - 1, 1)).getUTCDay());
    const sel = trip && C.validDate(trip.start) ? trip.start : "", today = todayStr();
    const title = new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
    let days = "";
    for (let k = 0; k < 42; k++) {
      const d = C.addDays(startDay, k);
      const cls = ["rtp-cal-d"];
      if (d.slice(0, 7) !== calMonth) cls.push("rtp-cal-out");
      if (d === sel) cls.push("rtp-cal-sel");
      if (d === today) cls.push("rtp-cal-today");
      days += `<button type="button" class="${cls.join(" ")}" data-d="${d}" title="${esc(C.fmtDateStr(d, true))}">${+d.slice(8)}</button>`;
    }
    cal.innerHTML = `
      <div class="rtp-cal-head">
        <button type="button" class="rtp-cal-nav" data-m="-1" title="Previous month" aria-label="Previous month">‹</button>
        <span class="rtp-cal-title">${esc(title)}</span>
        <button type="button" class="rtp-cal-nav" data-m="1" title="Next month" aria-label="Next month">›</button>
      </div>
      <div class="rtp-cal-grid">${C.DOW.map((d) => `<span>${d[0]}</span>`).join("")}${days}</div>
      <div class="rtp-cal-foot"><button type="button" class="rtp-cal-today-btn" data-d="${today}">Today</button></div>`;
  }
  function openCalendar() {
    const inp = $(".rtp-start");
    if (!trip || inp.disabled) return;
    ensureCalendar();
    calMonth = (C.validDate(trip.start) ? trip.start : todayStr()).slice(0, 7);
    renderCalendar();
    cal.hidden = false;
    const r = inp.getBoundingClientRect();
    const h = cal.offsetHeight, w = cal.offsetWidth;
    const below = r.bottom + 4 + h <= window.innerHeight;
    cal.style.left = Math.max(4, Math.min(r.left, window.innerWidth - w - 4)) + "px";
    cal.style.top = (below ? r.bottom + 4 : Math.max(4, r.top - h - 4)) + "px";
    const focus = cal.querySelector(".rtp-cal-sel") || cal.querySelector(".rtp-cal-today") || cal.querySelector(".rtp-cal-nav");
    if (focus) focus.focus({ preventScroll: true });
  }
  function closeCalendar() { if (cal) cal.hidden = true; }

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
    persist(true, true);
  }

  // "Save as new trip": copies every leg; the copy is what you edit from now on.
  function copyTrip(name) {
    persist(true, true);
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
    persist(true, true);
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
    persist(true, true);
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
    persist(true, true);
    refresh();
  }

  // Shows another leg (or saved trip) without reloading the page: its link is
  // put in the address bar the way Google's own Back button does it, and Google
  // Maps shows that route; the panel follows (check -> selectTrip, which takes
  // `switchTo`). If Google hasn't taken it up in a few seconds, the page loads it.
  let switchTo = null;
  async function openLeg(id) {
    const r = id === trip.id ? trip : sibs[id] || (await store.get(TRIP + id))[TRIP + id];
    if (!r || !r.url) return;
    persist(true);
    closeNotepad(true);
    closeMenu();
    await ask({ type: "tab:set", tripId: id }).catch(() => {});
    linkedId = id;
    switchTo = id;
    try {
      const st = { index: ((history.state && history.state.index) || 0) + 1 };
      history.pushState(st, "", r.url);
      window.dispatchEvent(new PopStateEvent("popstate", { state: st }));
    } catch (e) {
      location.href = r.url;
      return;
    }
    // Google rewrites the address (its view, ?entry=…) once it shows the route.
    const pushed = location.href;
    setTimeout(() => { if (location.href === pushed) location.reload(); }, 4000);
  }

  // Right-click on a leg tab or on another leg's bubble.
  let menu = null;
  function legMenu(id, x, y) {
    closeMenu();
    const k = group ? group.legs.indexOf(id) : -1;
    if (k < 0) return;
    const name = C.legLabel(legRec(id), k);
    menu = document.createElement("div");
    menu.className = "rtp-menu";
    menu.innerHTML = (id !== trip.id ? `<button data-do="here">Show ${esc(name)} here</button>` : "") +
      `<button data-do="tab">Open ${esc(name)} in a new tab</button>`;
    document.documentElement.appendChild(menu);
    const r = menu.getBoundingClientRect();
    menu.style.left = Math.min(x, window.innerWidth - r.width - 6) + "px";
    menu.style.top = Math.min(y, window.innerHeight - r.height - 6) + "px";
    menu.addEventListener("click", (e) => {
      const b = e.target.closest("button");
      if (!b) return;
      closeMenu();
      if (b.dataset.do === "here") openLeg(id);
      else ask({ type: "openTrip", tripId: id }).catch(() => window.open(location.origin + "/maps", "_blank"));
    });
  }
  function closeMenu() { if (menu) { menu.remove(); menu = null; } }
  document.addEventListener("pointerdown", (e) => { if (menu && !menu.contains(e.target)) closeMenu(); }, true);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeMenu(); }, true);
  window.addEventListener("blur", () => closeMenu());

  // A new leg starts where the trip's last leg ends and, as a first guess,
  // heads back to where the trip began. Change the stops in Google as you like;
  // the next route that comes up becomes the new leg.
  async function newLeg() {
    if (!group) return;
    persist(true, true);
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

  // The panel's size: yours once you've dragged an edge (ui.size), else 330 px
  // wide and as tall as its content. Width alone keeps the natural height.
  // Double-click an edge to go back to the normal size.
  const PANEL_MIN_W = 280, PANEL_MAX_W = 720, PANEL_MIN_H = 150;
  function applySize() {
    if (!panel) return;
    const s = ui.size || {};
    panel.style.width = s.w ? Math.max(PANEL_MIN_W, Math.min(s.w, window.innerWidth - 8)) + "px" : "";
    if (s.h && !ui.collapsed) {
      const top = panel.getBoundingClientRect().top || 0;
      panel.style.height = Math.max(PANEL_MIN_H, Math.min(s.h, window.innerHeight - Math.max(0, top) - 4)) + "px";
      panel.style.maxHeight = "none";
    } else {
      panel.style.height = "";
      panel.style.maxHeight = "";
    }
  }
  window.addEventListener("resize", () => { if (panel && ui.size) applySize(); });
  function makeResizable(el) {
    let rz = null;
    const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
    el.addEventListener("pointerdown", (e) => {
      const h = e.target.closest(".rtp-rz");
      if (!h || e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      rz = { d: h.dataset.e, sx: e.clientX, sy: e.clientY, r: el.getBoundingClientRect(), vert: false };
      h.setPointerCapture(e.pointerId);
      el.classList.add("rtp-resizing");
    });
    el.addEventListener("pointermove", (e) => {
      if (!rz) return;
      const { d, r } = rz, dx = e.clientX - rz.sx, dy = e.clientY - rz.sy;
      const maxW = Math.min(PANEL_MAX_W, window.innerWidth - 8);
      let left = r.left, top = r.top, w = r.width, h = r.height;
      if (d.includes("e")) w = clamp(r.width + dx, PANEL_MIN_W, Math.min(maxW, window.innerWidth - r.left));
      if (d.includes("w")) { w = clamp(r.width - dx, PANEL_MIN_W, Math.min(maxW, r.right)); left = r.right - w; }
      if (!ui.collapsed && d.includes("s")) h = clamp(r.height + dy, PANEL_MIN_H, window.innerHeight - r.top - 4);
      if (!ui.collapsed && d.includes("n")) { h = clamp(r.height - dy, PANEL_MIN_H, r.bottom - 4); top = r.bottom - h; }
      el.style.left = left + "px";
      el.style.top = top + "px";
      el.style.right = "auto";
      el.style.width = w + "px";
      if (!ui.collapsed && (d.includes("n") || d.includes("s"))) {
        el.style.height = h + "px";
        el.style.maxHeight = "none";
        rz.vert = true;
      }
    });
    const end = () => {
      if (!rz) return;
      const r = el.getBoundingClientRect();
      const keepH = ui.size && ui.size.h;
      ui.size = { w: Math.round(r.width), h: rz.vert ? Math.round(r.height) : keepH || null };
      ui.pos = { left: Math.round(r.left), top: Math.round(r.top) };
      rz = null;
      el.classList.remove("rtp-resizing");
      store.set({ [UI]: ui });
      layoutGen++; placeBubbles(); // bubbles keep out from under the panel
    };
    el.addEventListener("pointerup", end);
    el.addEventListener("pointercancel", end);
    el.addEventListener("dblclick", (e) => {
      if (!e.target.closest(".rtp-rz")) return;
      ui.size = null;
      applySize();
      store.set({ [UI]: ui });
      layoutGen++; placeBubbles();
    });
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
      layoutGen++; placeBubbles(); // bubbles keep out from under the panel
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
    showSaveState();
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
    $(".rtp-calbtn").disabled = following;
    if (following) closeCalendar();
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
    buildBubbles(S, nextFollows, prevArrive);
  }

  // ---- Map bubbles ------------------------------------------------------------------
  // One entry per bubble element, in the same order:
  //   bubbleWorld: where it points (world coordinates)
  //   bubbleMeta:  { kind: "stop" | "drive", key, dir, base, leg }
  let bubbleWorld = [], bubbleMeta = [];

  // Week charts and the Arrive/Leave rows are built in core.js (shared with the
  // picture export on the settings page).
  const weekChart = (items, tz) => C.weekChartHtml(items, tz);
  const whenRow = (label, t, tz, cls) => C.whenRowHtml(label, t, tz, cls);

  // Notes you write on a bubble, kept in the route's record (so they're saved
  // with the trip, copied with it, exported and imported with it).
  //   stop:  "s:<stop id>"           -> trip.stops[id].note
  //   drive: "d:<from id>><to id>"   -> trip.driveNotes["<from id>><to id>"]
  function noteOf(key, rec) {
    rec = rec || trip;
    if (!rec) return "";
    if (key.startsWith("s:")) { const r = rec.stops[key.slice(2)]; return (r && r.note) || ""; }
    return (rec.driveNotes && rec.driveNotes[key.slice(2)]) || "";
  }
  function setNote(key, text) {
    if (!trip) return;
    const v = String(text || "").slice(0, 5000);
    if (key.startsWith("s:")) {
      const r = trip.stops[key.slice(2)];
      if (!r) return;
      if (v.trim()) r.note = v; else delete r.note;
    } else {
      trip.driveNotes = trip.driveNotes || {};
      if (v.trim()) trip.driveNotes[key.slice(2)] = v; else delete trip.driveNotes[key.slice(2)];
    }
    persist();
  }
  const noteIcon = (key, rec) => {
    const n = noteOf(key, rec);
    return n ? `<span class="rtp-b-noteic" title="${esc(n.length > 300 ? n.slice(0, 300) + "…" : n)}">✎</span>` : "";
  };

  // Where the drive bubbles point: halfway along the road, found by following
  // Google's route line on the map (see traceDrives). Until then, halfway along
  // the straight line between the two stops.
  //   routeSig + "|" + leg key -> { w: world point, q: 2 traced end to end / 1 nearest line, zoom }
  let driveAnchors = {};
  const anchorKey = (legKey) => routeSig + "|" + legKey;

  // Stop bubbles (on each pin): letter and short name over the Arrive and Leave
  // rows, a week chart on the right (gold line where the trip starts or ends).
  // A third row has the drive on to the next stop ("B→C 6 hr 47 min").
  // Condensed (panel button): only the letter, the place and its whole days
  // there (midnight to midnight; blank when there are none).
  // A saved trip's other legs get bubbles too, on our own dots and marked with
  // their leg number ("2B"): click one to switch to that leg.
  // placeBubbles decides where each card goes: no overlaps, no pointer line
  // across another card. Click a card for notes on the stop, or its drive row
  // for notes on that drive.
  //   S: schedules(); nextFollows, prevArrive: for the leg on screen (see refresh)
  function buildBubbles(S, nextFollows, prevArrive) {
    if (!layer) return;
    let html = "";
    const world = [], meta = [];
    const condensed = !!ui.condensed;
    // One leg's bubbles.
    //   L: { rec, sch, legs (drive times), nextFollows, prevArrive, other, num, skip (Set of stop indexes), order }
    const legBubbles = (L) => {
      const rec = L.rec, sch = L.sch, last = rec.order.length - 1;
      const have = sch.dated && sch.arrive[last] != null;
      const pts = rec.order.map((id) => { const c = L.other ? llOf(rec.stops[id]) : coordOf(id); return c ? C.toWorld(c.lat, c.lng) : null; });
      const sides = C.bubbleSides(pts);
      // A round trip (this route ends where it began, even if another leg
      // follows): one bubble for both, the start on top and the end below a
      // thin line, with no Leave row.
      const round = last >= 2 && C.samePlace(rec.stops[rec.order[0]], rec.stops[rec.order[last]]);
      const tag = (i) => (L.other ? L.num : "") + C.letter(i);
      const icon = (key) => noteIcon(key, rec);
      // One stop's part of a card: name, arrive/leave, the drive on, week chart.
      const section = (i, o) => {
        const id = rec.order[i], r = rec.stops[id] || {};
        const key = "s:" + id;
        const hasLeave = !o.noLeave && (i < last || sch.nights[i] > 0 || L.nextFollows);
        const arr = i === 0 ? L.prevArrive : sch.arrive[i];
        const notes = L.other ? "" : ` data-note="${esc(key)}"`;
        const name = `<span class="rtp-b-letter">${tag(i)}</span>${o.alsoTag ? `<span class="rtp-b-letter">${o.alsoTag}</span>` : ""}` +
          `<span class="rtp-b-name" title="${esc(r.name || "")}">${esc(C.placeLabel(r.name || ""))}</span>${icon(key)}`;
        if (condensed) {
          const n = sch.dated ? C.fullDaysBetween(arr, hasLeave ? sch.depart[i] : null, sch.tz[i]) : null;
          const days = n ? `<span class="rtp-b-days" title="${n} whole day${n === 1 ? "" : "s"} here, midnight to midnight"><b>${n}</b> day${n === 1 ? "" : "s"}</span>` : "";
          return `<div class="rtp-b-stopcard rtp-b-cond${o.cls || ""}"${notes}><div class="rtp-b-main"${L.other ? "" : ` title="Click for notes on this stop"`}>${name}${days}</div></div>`;
        }
        let rows = "", chartItems = [];
        const tripStart = i === 0 && L.prevArrive == null;
        // (a round trip's end counts even if another leg follows: it's back home)
        const tripEnd = i === last && (!L.nextFollows || round);
        if (have) {
          if (arr != null) rows += whenRow("Arrive", arr, sch.tz[i], "rtp-b-arr");
          if (hasLeave) rows += whenRow("Leave", sch.depart[i], sch.tz[i], "rtp-b-lv");
          chartItems = C.stopChartItems(sch, i, { prevArrive: L.prevArrive, hasLeave: i < last || sch.nights[i] > 0 || L.nextFollows, tripStart, tripEnd });
        }
        const chart = chartItems.length ? weekChart(chartItems, sch.tz[i]) : "";
        // The drive from here to the next stop (click it for notes on that drive).
        let drv = "";
        if (i < last) {
          const leg = L.legs && L.legs[i], dkey = "d:" + id + ">" + rec.order[i + 1];
          drv = `<div class="rtp-b-drv"${L.other ? "" : ` data-note="${esc(dkey)}" title="Click for notes on this drive"`}><span class="rtp-b-letter rtp-b-route">${tag(i)}→${C.letter(i + 1)}</span>` +
            `<span class="rtp-b-dur">${leg ? C.fmtDur(leg.seconds) : "…"}</span>${icon(dkey)}</div>`;
        }
        return `<div class="rtp-b-stopcard${o.cls || ""}"${notes}><div class="rtp-b-left"><div class="rtp-b-stoppart"${L.other ? "" : ` title="Click for notes on this stop"`}><div class="rtp-b-main">${name}</div>
            ${rows ? `<div class="rtp-b-rows">${rows}</div>` : ""}</div>${drv}</div>${chart}</div>`;
      };
      rec.order.forEach((id, i) => {
        if (!pts[i] || (round && i === last) || L.skip.has(i)) return;
        const both = round && i === 0;
        const key = (L.other ? "o:" + rec.id + ":" : "") + "s:" + id;
        const inner = !both ? section(i, {})
          : condensed ? section(0, { alsoTag: tag(last) })
          : section(0, { cls: " rtp-b-top" }) + section(last, { noLeave: true, cls: " rtp-b-bottom" });
        const tip = L.other ? `Leg ${L.num}: click to switch to this leg. Right-click to open it in a new tab.` : "Click for notes";
        html += `<div class="rtp-bubble rtp-stop-b${!L.other && (i === last || both) ? " rtp-last" : ""}${both ? " rtp-round" : ""}${L.other ? " rtp-other" : ""}${condensed ? " rtp-cond" : ""}" data-key="${esc(key)}"${L.other ? ` data-leg="${esc(rec.id)}"` : ""}><div class="rtp-b-stem"></div><div class="rtp-b-box" title="${esc(tip)}">
            <div class="rtp-b-card">${inner}</div>
          </div></div>`;
        world.push(pts[i]);
        meta.push({
          kind: "stop", key, side: sides.stop, base: condensed ? 10 : 14, order: L.order + i, other: L.other,
          stop: L.other ? null : i, also: both && !L.other ? last : null,
          pin: L.other ? "ours" : i === last || both ? "pin" : "dot", letter: tag(i), title: C.placeLabel(rec.stops[id].name || "")
        });
      });
    };

    const others = S.k >= 0 && group && ui.otherLegs !== "off";
    if (!others) {
      legBubbles({ rec: trip, sch: S.cur, legs, nextFollows, prevArrive, other: false, skip: new Set(), order: 0 });
    } else {
      // Where two legs meet at a place, its bubble is drawn once (core.sharedStopSkips).
      const recs = S.ids.map(legRec);
      const skips = C.sharedStopSkips(recs.map((r) => ({ stops: r ? r.order.map((id) => r.stops[id]) : [], follow: !!(r && r.follow) })), S.k);
      S.ids.forEach((id, j) => {
        const rec = recs[j];
        if (!rec || !rec.order || !rec.order.length) return;
        const skip = new Set();
        rec.order.forEach((_, i) => { if (skips.has(`${j}:${i}`)) skip.add(i); });
        if (j === S.k) { legBubbles({ rec, sch: S.cur, legs, nextFollows, prevArrive, other: false, skip, order: 0 }); return; }
        const sch = S.all[j];
        let pa = null;
        if (j > 0 && sch.follows && !sch.blocked) { const p = S.all[j - 1]; pa = p.arrive[p.arrive.length - 1]; }
        const nf = j < S.ids.length - 1 && !!(recs[j + 1] || {}).follow;
        const L = rec.legs && rec.legs.length === rec.order.length - 1 ? rec.legs : null;
        legBubbles({ rec, sch, legs: L, nextFollows: nf, prevArrive: pa, other: true, num: j + 1, skip, order: 100 + j * 40 });
      });
    }
    buildLines(others ? S : null);
    // An open notepad survives the rebuild (you may be typing in it).
    const open = openNote && layer.querySelector(".rtp-bubble.rtp-open");
    layer.innerHTML = html;
    bubbleWorld = world;
    bubbleMeta = meta;
    if (open) {
      const fresh = layer.querySelector(`.rtp-bubble[data-key="${CSS.escape(open.dataset.key)}"]`);
      if (fresh) {
        open.className = fresh.className + " rtp-open";
        open._dir = open._at = null;
        open.style.cssText = fresh.style.cssText;
        open.querySelector(".rtp-b-card").replaceWith(fresh.querySelector(".rtp-b-card"));
        fresh.replaceWith(open);
      } else openNote = null; // that stop or drive is gone
    }
    bubbleSizes = null;
    layout = null;
    layoutGen++;
    placeBubbles(true);
    scheduleTrace();
  }

  // Bubble sizes, measured once after building (a notepad that's open counts
  // with its closed size, so the others don't move away from it).
  let bubbleSizes = null;
  function measureBubbles() {
    bubbleSizes = [...layer.children].map((el) => {
      if (el._closed) return el._closed;
      const box = el.querySelector(".rtp-b-box");
      return { w: box.offsetWidth, h: box.offsetHeight };
    });
    if (bubbleSizes.some((z) => !z.w)) bubbleSizes = null; // hidden: try again later
  }

  // ---- Notepad: click a bubble to write notes about that stop or drive ------------
  let openNote = null; // key of the open notepad
  const PAD_W = 240, PAD_H = 168; // content size when open
  // key: the stop's notes ("s:…", the default) or its drive row's ("d:a>b").
  function openNotepad(el, key) {
    if (!trip) return;
    if (openNote) closeNotepad(true);
    key = key || el.dataset.key;
    el._noteKey = key;
    let m = bubbleMeta[[...layer.children].indexOf(el)] || {};
    if (key.startsWith("d:")) {
      const [a, b] = key.slice(2).split(">");
      m = { kind: "drive", letter: `${C.letter(trip.order.indexOf(a))}→${C.letter(trip.order.indexOf(b))}` };
    } else if (key !== el.dataset.key) { // the bottom half of a round-trip bubble
      const id = key.slice(2), r = trip.stops[id] || {};
      m = { kind: "stop", letter: C.letter(trip.order.indexOf(id)), title: C.placeLabel(r.name || "") };
    }
    const box = el.querySelector(".rtp-b-box");
    const w0 = box.offsetWidth, h0 = box.offsetHeight;
    el._closed = { w: w0, h: h0 };
    const cs = getComputedStyle(box);
    const padX = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight), padY = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
    el._pad = [padX, padY];
    const where = trip.saved && group ? `Saved with “${esc(group.name)}”` : "Kept with this route. Save the trip to keep it for good.";
    const pad = document.createElement("div");
    pad.className = "rtp-b-pad";
    pad.innerHTML = `
      <div class="rtp-pad-head"><span class="rtp-b-letter${m.kind === "drive" ? " rtp-b-route" : ""}">${esc(m.letter || "")}</span>
        <span class="rtp-pad-title">${esc(m.kind === "drive" ? "Drive notes" : (m.title || "Stop") + " notes")}</span>
        <button type="button" class="rtp-pad-x" title="Close" aria-label="Close">×</button></div>
      <textarea class="rtp-pad-text" maxlength="5000" placeholder="${m.kind === "drive" ? "Stops along the way, who drives, things to see…" : "Where you're staying, plans, reservations, reminders…"}"></textarea>
      <div class="rtp-pad-foot"><span class="rtp-pad-where">${where}</span><button type="button" class="rtp-pad-done">Done</button></div>`;
    box.appendChild(pad);
    const ta = pad.querySelector("textarea");
    ta.value = noteOf(key);
    box.title = "";
    // Morph: fix the current size, then grow to the notepad's.
    box.style.width = w0 - padX + "px";
    box.style.height = h0 - padY + "px";
    el.classList.add("rtp-open");
    openNote = key;
    void box.offsetWidth;
    box.style.width = PAD_W + "px";
    box.style.height = PAD_H + "px";
    setTimeout(() => { if (ta.isConnected) { ta.focus({ preventScroll: true }); ta.setSelectionRange(ta.value.length, ta.value.length); } }, 230);
    ta.addEventListener("input", () => {
      setNote(key, ta.value);
      const ic = noteHost(el, key) && noteHost(el, key).querySelector(".rtp-b-noteic");
      if (!!ta.value.trim() !== !!ic) refreshNoteIcon(el, key);
    });
  }
  // Where a note's ✎ goes: the drive row, or the stop's name line.
  function noteHost(el, key) {
    const part = el.querySelector(`.rtp-b-card [data-note="${CSS.escape(key)}"]`);
    if (!part) return null;
    return part.classList.contains("rtp-b-drv") ? part : part.querySelector(".rtp-b-main");
  }
  function refreshNoteIcon(el, key) {
    const main = noteHost(el, key);
    if (!main) return;
    const old = main.querySelector(".rtp-b-noteic");
    if (old) old.remove();
    const html = noteIcon(key);
    if (!html) return;
    main.insertAdjacentHTML("beforeend", html);
  }
  function closeNotepad(instant) {
    const el = openNote && layer && layer.querySelector(".rtp-bubble.rtp-open");
    openNote = null;
    if (!el) return;
    const box = el.querySelector(".rtp-b-box");
    const ta = el.querySelector(".rtp-pad-text");
    const key = el._noteKey || el.dataset.key;
    if (ta) { setNote(key, ta.value); persist(true); }
    refreshNoteIcon(el, key);
    const done = () => {
      el.classList.remove("rtp-open", "rtp-closing");
      const pad = el.querySelector(".rtp-b-pad");
      if (pad) pad.remove();
      box.style.width = box.style.height = "";
      box.title = "Click for notes";
      delete el._closed;
      bubbleSizes = null;
      placeBubbles();
    };
    if (instant || !el._closed) { done(); return; }
    el.classList.add("rtp-closing");
    const [padX, padY] = el._pad || [14, 8];
    box.style.width = el._closed.w - padX + "px";
    box.style.height = el._closed.h - padY + "px";
    setTimeout(done, 240);
  }
  function setupBubbleEvents() {
    // Keep Google's keyboard shortcuts away from the notepad.
    for (const t of ["keydown", "keyup", "keypress"]) layer.addEventListener(t, (e) => {
      e.stopPropagation();
      if (t === "keydown" && e.key === "Escape" && openNote) closeNotepad();
    });
    // Clicks on a bubble are ours, not the map's.
    for (const t of ["pointerdown", "mousedown", "mouseup", "dblclick", "contextmenu"]) {
      layer.addEventListener(t, (e) => { if (e.target.closest(".rtp-b-box")) e.stopPropagation(); });
    }
    layer.addEventListener("click", (e) => {
      const box = e.target.closest(".rtp-b-box");
      if (!box) return;
      e.stopPropagation();
      const el = box.closest(".rtp-bubble");
      if (el.dataset.leg) { openLeg(el.dataset.leg); return; } // another leg: show it
      if (e.target.closest(".rtp-pad-x, .rtp-pad-done")) { closeNotepad(); return; }
      const part = e.target.closest("[data-note]");
      if (!el.classList.contains("rtp-open")) openNotepad(el, part ? part.dataset.note : null);
    });
    layer.addEventListener("contextmenu", (e) => {
      const el = e.target.closest(".rtp-bubble[data-leg]");
      if (!el || !e.target.closest(".rtp-b-box")) return;
      e.preventDefault();
      legMenu(el.dataset.leg, e.clientX, e.clientY);
    });
    // Scrolling over a bubble still zooms the map (except inside the notepad).
    layer.addEventListener("wheel", (e) => {
      if (!e.target.closest(".rtp-b-box") || e.target.closest(".rtp-open")) return;
      const canvas = mapCanvasAt(e.clientX, e.clientY);
      if (!canvas) return;
      e.preventDefault();
      canvas.dispatchEvent(new WheelEvent("wheel", {
        bubbles: true, cancelable: true, composed: true, view: window,
        clientX: e.clientX, clientY: e.clientY, screenX: e.screenX, screenY: e.screenY,
        deltaX: e.deltaX, deltaY: e.deltaY, deltaZ: e.deltaZ, deltaMode: e.deltaMode,
        ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, altKey: e.altKey, metaKey: e.metaKey
      }));
    }, { passive: false });
    // A click anywhere else closes the notepad.
    document.addEventListener("pointerdown", (e) => {
      if (!openNote) return;
      const el = layer.querySelector(".rtp-bubble.rtp-open");
      if (el && el.contains(e.target)) return;
      closeNotepad();
    }, true);
  }
  // The map canvas under a screen point (our bubbles let pointer events through
  // everywhere but their cards).
  function mapCanvasAt(x, y) {
    const g = geom(false);
    for (const c of document.querySelectorAll("canvas")) {
      const r = c.getBoundingClientRect();
      if (g && r.width >= g.r.width - 1 && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return c;
    }
    return null;
  }

  // ---- Finding the road for the drive bubbles ---------------------------------------
  // Google draws the chosen route on its map canvas but doesn't tell the page
  // where the road goes. Once the map is still, read that picture (in this
  // page; nothing is sent anywhere), follow the route line from each stop to
  // the next (core.traceLegMidpoints) and pin the drive bubble halfway along.
  let traceTimer = null, traceTries = 0, traceCanvas = null;
  function scheduleTrace(ms) {
    clearTimeout(traceTimer);
    traceTimer = setTimeout(traceDrives, ms == null ? 700 : ms);
  }
  const sameCam = (a, b) => a && b && Math.abs(a.zoom - b.zoom) < 1e-6 && Math.abs(a.x - b.x) < 1e-9 && Math.abs(a.y - b.y) < 1e-9;
  function readRouteMask(g) {
    const W = Math.round(g.r.width), H = Math.round(g.r.height);
    if (W < 50 || H < 50) return null;
    const cands = [...document.querySelectorAll("canvas")].filter((c) => {
      const r = c.getBoundingClientRect();
      return Math.abs(r.width - g.r.width) < 2 && Math.abs(r.height - g.r.height) < 2;
    });
    if (traceCanvas && cands.includes(traceCanvas)) cands.unshift(cands.splice(cands.indexOf(traceCanvas), 1)[0]);
    const off = document.createElement("canvas");
    off.width = W; off.height = H;
    const ctx = off.getContext("2d", { willReadFrequently: true });
    ctx.imageSmoothingEnabled = false;
    let best = null;
    for (const c of cands) {
      try {
        ctx.clearRect(0, 0, W, H);
        ctx.drawImage(c, 0, 0, W, H);
        const mask = C.routeMask(ctx.getImageData(0, 0, W, H).data, W, H);
        let n = 0;
        for (let i = 0; i < mask.length; i += 3) n += mask[i];
        if (!best || n > best.n) best = { n, mask, canvas: c };
        if (n > 200) break;
      } catch { /* a canvas we can't read */ }
    }
    if (!best || !best.n) return null;
    traceCanvas = best.canvas;
    return { mask: best.mask, w: W, h: H, left: g.r.left, top: g.r.top };
  }
  let tracedView = ""; // route + view last traced completely: nothing new to find there
  function traceDrives() {
    if (!trip || !layer || !route || layer.classList.contains("rtp-off") || trip.order.length < 2) return;
    if (drag || coast || zoomTo || snapAnim || unknownMotion || !sameCam(cam, urlCam)) { scheduleTrace(600); return; }
    const g = geom(true);
    if (!g) return;
    const camAt = Object.assign({}, cam);
    const viewKey = `${routeSig}@${camAt.x},${camAt.y},${camAt.zoom}|${g.r.width}x${g.r.height}|${Math.round(g.side)}|${trip.order.join(",")}`;
    if (viewKey === tracedView) return;
    let pic;
    try { pic = readRouteMask(g); } catch { pic = null; }
    const stopsW = trip.order.map((id) => { const c = coordOf(id); return c ? C.toWorld(c.lat, c.lng) : null; });
    const toPic = (w) => { const p = C.worldToScreen(camAt, w, g.cx, g.cy); return [p[0] - g.r.left, p[1] - g.r.top]; };
    // Each drive between two stops (the road's shape keeps bubbles off it).
    const drives = trip.order.slice(1).map((id, k) => ({ m: { leg: k, legKey: trip.order[k] + ">" + id } }));
    let changed = false, missing = 0;
    if (pic) {
      const jobs = drives.filter(({ m }) => stopsW[m.leg] && stopsW[m.leg + 1]);
      const legsPx = jobs.map(({ m }) => toPic(stopsW[m.leg]).concat(toPic(stopsW[m.leg + 1])));
      const found = C.traceLegs(pic.mask, pic.w, pic.h, legsPx);
      const toW = (p) => C.screenToWorld(camAt, p[0] + pic.left, p[1] + pic.top, g.cx, g.cy);
      jobs.forEach(({ m }, j) => {
        const f = found[j];
        let p = f && f.mid, q = 2;
        if (!p) { p = nearestOnBisector(pic, legsPx[j]); q = 1; }
        if (!p) { missing++; return; }
        const key = anchorKey(m.legKey), old = driveAnchors[key];
        if (old && (old.q > q || (old.q === q && old.zoom > camAt.zoom + 0.25))) return;
        const rec = { w: toW(p), q, zoom: camAt.zoom };
        if (f) {
          // The road itself (so bubbles keep off it) and its direction at the dot.
          rec.path = f.path.map(toW);
          const a = f.path[Math.max(0, f.at - 4)], b = f.path[Math.min(f.path.length - 1, f.at + 4)];
          if (Math.hypot(b[0] - a[0], b[1] - a[1]) > 3) rec.road = [b[0] - a[0], b[1] - a[1]];
        } else if (old && old.path) { rec.path = old.path; rec.road = old.road; }
        driveAnchors[key] = rec;
        changed = true;
      });
    } else missing = drives.length;
    // Keep this cache small: only the route on screen matters.
    for (const k of Object.keys(driveAnchors)) if (!k.startsWith(routeSig + "|")) delete driveAnchors[k];
    if (changed) {
      layoutGen++;
      placeBubbles();
    }
    // Google may still be drawing the route (it can take a while on a long
    // trip): look again a little later.
    if (missing && traceTries++ < 8) scheduleTrace(2000);
    else if (!missing) { traceTries = 0; tracedView = viewKey; }
  }
  // When a leg runs off the screen: the route line nearest the middle of the
  // straight line between its stops, looking across that line.
  function nearestOnBisector(pic, [ax, ay, bx, by]) {
    const mx = (ax + bx) / 2, my = (ay + by) / 2, len = Math.hypot(bx - ax, by - ay);
    if (len < 1 || mx < 0 || my < 0 || mx >= pic.w || my >= pic.h) return null;
    const nx = -(by - ay) / len, ny = (bx - ax) / len;
    for (let t = 0; t < len * 0.5; t++) {
      for (const s of t ? [t, -t] : [0]) {
        const x = Math.round(mx + nx * s), y = Math.round(my + ny * s);
        if (x < 0 || y < 0 || x >= pic.w || y >= pic.h) continue;
        if (pic.mask[y * pic.w + x]) return [x, y];
      }
    }
    return null;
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

  // Where each bubble's card goes (core.layoutBubbles): worked out again
  // whenever the map is still; while it moves the cards keep their places.
  let layout = null, lastPlace = {}; // lastPlace: bubble key -> its last spot
  let layoutSig = "", layoutGen = 0;  // layoutGen: bumped when the road or panel changes
  function placeBubbles(freshGeom) {
    if (!layer) return;
    const g = geom(!!freshGeom);
    const show = cam && g && !unknownMotion;
    layer.classList.toggle("rtp-hidden", !show);
    if (lines) lines.classList.toggle("rtp-hidden", !show);
    if (!show) return;
    // Fade a little during a big, fast zoom.
    const fast = zoomTo && Math.abs(zoomTo.target - cam.zoom) > 0.75;
    layer.style.opacity = fast ? "0.35" : "";
    placeLines(g);
    const els = layer.children;
    const pts = [], inside = [];
    for (let k = 0; k < els.length; k++) {
      const p = C.worldToScreen(cam, bubbleWorld[k], g.cx, g.cy);
      pts.push(p);
      inside.push(p[0] > g.r.left && p[0] < g.r.right && p[1] > g.r.top && p[1] < g.r.bottom && p[0] > g.side + 4);
    }
    if (!bubbleSizes) measureBubbles();
    if (!bubbleSizes) return;
    const moving = drag || coast || zoomTo || snapAnim;
    if (!layout || layout.length !== els.length || !moving || inside.some((v, k) => v && !layout[k])) {
      // Same points, sizes and road as last time: same answer.
      const sig = pts.map((p, k) => inside[k] ? `${Math.round(p[0])},${Math.round(p[1])}` : "-").join(" ") +
        "|" + bubbleSizes.map((z) => z.w + "x" + z.h).join(" ") + "|" + Object.keys(driveAnchors).length + "|" + layoutGen +
        `|${Math.round(g.side)},${Math.round(g.r.left)},${Math.round(g.r.top)},${Math.round(g.r.width)},${Math.round(g.r.height)}`;
      if (!layout || sig !== layoutSig) { layout = layoutNow(pts, inside, g); layoutSig = sig; }
    }
    for (let k = 0; k < els.length; k++) {
      const el = els[k], p = pts[k], L = layout[k];
      el.style.display = inside[k] && L ? "" : "none";
      if (!inside[k] || !L) continue;
      el.style.transform = `translate3d(${p[0].toFixed(1)}px, ${p[1].toFixed(1)}px, 0)`;
      if (el._dir !== L.dir) {
        if (el._dir) el.classList.remove("rtp-d-" + el._dir);
        el.classList.add("rtp-d-" + L.dir);
        el._dir = L.dir;
      }
      const key = `${L.ax.toFixed(1)},${L.ay.toFixed(1)},${L.fx},${L.fy}`;
      if (el._at === key) continue;
      el._at = key;
      el.querySelector(".rtp-b-box").style.transform =
        `translate(${L.ax.toFixed(1)}px, ${L.ay.toFixed(1)}px) translate(${-L.fx * 100}%, ${-L.fy * 100}%)`;
      // The pointer line runs from the point under the card's edge.
      const stem = el.querySelector(".rtp-b-stem");
      stem.style.width = (Math.hypot(L.ax, L.ay) + 6).toFixed(1) + "px";
      stem.style.transform = `rotate(${Math.atan2(L.ay, L.ax).toFixed(4)}rad)`;
    }
  }

  // ---- The other legs' roads ----------------------------------------------------------
  // Google draws only the leg on screen. A saved trip's other legs are drawn
  // by us, in an SVG over the map: dashed straight lines between their stops,
  // or (settings page: "OpenStreetMap roads") the road itself from OSRM, asked
  // for once per leg with only the stops' coordinates. Paths are in world units
  // (x LINE_K, from lineOrigin) and placeLines moves and scales them with the map.
  const LINE_K = 1 << 20;
  let lineSet = [], lineKey = "", lineOrigin = [0, 0], lineS = null;
  const shapes = {}; // stops' coordinates -> [[lat, lng], ...] | "wait" | "fail"
  function buildLines(S) {
    if (!lines) return;
    lineS = S;
    const osm = ui.otherLegs === "osm";
    const here = trip ? trip.order.map((id) => trip.stops[id]) : [];
    const sets = [];
    if (S) S.ids.forEach((id, j) => {
      const r = legRec(id);
      if (j === S.k || !r || !r.order) return;
      const ll = r.order.map((s) => llOf(r.stops[s])).filter(Boolean);
      if (!ll.length) return;
      let road = null;
      if (osm && ll.length > 1) {
        const key = ll.map((c) => c.lat.toFixed(5) + "," + c.lng.toFixed(5)).join(";");
        if (Array.isArray(shapes[key])) road = shapes[key];
        else if (!shapes[key]) fetchShape(key, ll);
      }
      sets.push({
        pts: (road || ll.map((c) => [c.lat, c.lng])).map((p) => C.toWorld(p[0], p[1])),
        // a dot on each stop, except where Google already has a pin
        dots: r.order.map((s) => r.stops[s]).filter((x) => llOf(x) && !here.some((h) => C.samePlace(h, x))).map((x) => C.toWorld(x.lat, x.lng)),
        road: !!road
      });
    });
    lineSet = sets;
    let html = "";
    if (sets.length) {
      lineOrigin = sets[0].pts[0];
      const P = (w) => {
        let dx = w[0] - lineOrigin[0];
        if (dx > 0.5) dx -= 1; else if (dx < -0.5) dx += 1;
        return (dx * LINE_K).toFixed(1) + " " + ((w[1] - lineOrigin[1]) * LINE_K).toFixed(1);
      };
      for (const s of sets) {
        if (s.pts.length < 2) continue;
        const d = "M" + s.pts.map(P).join("L"), cls = s.road ? " rtp-ln-road" : "";
        html += `<path class="rtp-ln-case${cls}" d="${d}"/><path class="rtp-ln${cls}" d="${d}"/>`;
      }
      const dd = sets.flatMap((s) => s.dots).map((w) => "M" + P(w) + "l0.01 0").join("");
      if (dd) html += `<path class="rtp-dot-o" d="${dd}"/><path class="rtp-dot-i" d="${dd}"/>`;
    }
    lines.classList.toggle("rtp-osm", osm);
    if (html !== lineKey) { lineKey = html; lines.firstChild.innerHTML = html; }
    placeLines(geom(false));
  }
  function fetchShape(key, ll) {
    shapes[key] = "wait";
    ask({ type: "roadShape", coords: ll })
      .then((enc) => {
        shapes[key] = C.decodePolyline(enc);
        if (lineS) { buildLines(lineS); layoutGen++; placeBubbles(); }
      })
      .catch(() => { shapes[key] = "fail"; }); // stays a dashed line
  }
  function placeLines(g) {
    if (!lines || !cam || !g || !lineSet.length) return;
    const W = C.worldSize(cam.zoom), a = W / LINE_K;
    let dx = lineOrigin[0] - cam.x;
    if (dx > 0.5) dx -= 1; else if (dx < -0.5) dx += 1;
    lines.firstChild.setAttribute("transform",
      `matrix(${a} 0 0 ${a} ${(g.cx + dx * W).toFixed(2)} ${(g.cy + (lineOrigin[1] - cam.y) * W).toFixed(2)})`);
    // Only over the map (not Google's side panel).
    const clip = `inset(${Math.round(g.r.top)}px ${Math.round(window.innerWidth - g.r.right)}px ${Math.round(window.innerHeight - g.r.bottom)}px ${Math.round(Math.max(g.r.left, g.side))}px)`;
    if (lines._clip !== clip) { lines._clip = clip; lines.style.clipPath = clip; }
  }

  // Lays the bubbles out for points pts (screen px). Keeps them off Google's
  // pins, our drive dots, the route line, the panel and the side panel.
  function layoutNow(pts, inside, g) {
    const route = [];
    const add = (p) => {
      const last = route[route.length - 1];
      if (p[0] < g.r.left || p[0] > g.r.right || p[1] < g.r.top || p[1] > g.r.bottom) return;
      if (!last || Math.abs(p[0] - last[0]) + Math.abs(p[1] - last[1]) >= 5) route.push(p);
    };
    const stopK = {};
    bubbleMeta.forEach((m, k) => { if (m.kind === "stop" && !m.other) { stopK[m.stop] = k; if (m.also != null) stopK[m.also] = k; } });
    const obstacles = [];
    const items = pts.map((p, k) => {
      const m = bubbleMeta[k] || {}, z = bubbleSizes[k] || { w: 0, h: 0 };
      const it = { x: p[0], y: p[1], w: z.w, h: z.h, base: m.base || 14, kind: m.kind, order: m.order || 0, visible: !!inside[k] };
      if (lastPlace[m.key]) it.prev = lastPlace[m.key];
      it.dirs = C.stopDirCosts(m.side);
      // Google's red destination pin stands ~40 px tall; the other stops are dots.
      obstacles.push(m.pin === "pin"
        ? { left: p[0] - 13, right: p[0] + 13, top: p[1] - 42, bottom: p[1] + 3 }
        : { left: p[0] - 9, right: p[0] + 9, top: p[1] - 9, bottom: p[1] + 9 });
      return it;
    });
    // The road between each pair of stops: as traced, else a straight line.
    if (trip) for (let k = 1; k < trip.order.length; k++) {
      const a = driveAnchors[anchorKey(trip.order[k - 1] + ">" + trip.order[k])];
      const A = pts[stopK[k - 1]], B = pts[stopK[k]];
      if (a && a.path) for (const w of a.path) add(C.worldToScreen(cam, w, g.cx, g.cy));
      else if (A && B) for (let t = 0; t <= 1; t += 0.02) add([A[0] + (B[0] - A[0]) * t, A[1] + (B[1] - A[1]) * t]);
    }
    // The other legs' roads (ours), too.
    for (const ln of lineSet) {
      let prev = null;
      for (const w of ln.pts) {
        const p = C.worldToScreen(cam, w, g.cx, g.cy);
        if (prev && Math.hypot(p[0] - prev[0], p[1] - prev[1]) > 24) {
          const n = Math.min(60, Math.ceil(Math.hypot(p[0] - prev[0], p[1] - prev[1]) / 12));
          for (let t = 1; t < n; t++) add([prev[0] + (p[0] - prev[0]) * t / n, prev[1] + (p[1] - prev[1]) * t / n]);
        }
        add(p);
        prev = p;
      }
    }
    const avoid = [];
    if (panel && panel.style.display !== "none") {
      const r = panel.getBoundingClientRect();
      if (r.width) avoid.push({ left: r.left, right: r.right, top: r.top, bottom: r.bottom });
    }
    const out = C.layoutBubbles(items, {
      obstacles, route, avoid,
      bounds: { left: Math.max(g.r.left, g.side) + 4, right: g.r.right - 4, top: g.r.top + 4, bottom: g.r.bottom - 4 }
    });
    out.forEach((L, k) => { if (L && bubbleMeta[k]) lastPlace[bubbleMeta[k].key] = L; });
    return out;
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
    traceTries = 0;
    scheduleTrace(); // the map has settled: find the road for the drive bubbles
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
    if (layer) { closeNotepad(true); layer.innerHTML = ""; }
    closeCalendar();
    closeMenu();
    bubbleWorld = []; bubbleMeta = [];
    lineSet = []; lineKey = "";
    if (lines) lines.firstChild.innerHTML = "";
  }

  // The on/off switch (settings page or toolbar popup). Off hides the panel and
  // bubbles at once and stops reading the page; nothing stored is touched, and
  // switching back on shows the same trip again.
  function setOff(v) {
    if (v === off) return;
    off = v;
    if (off) { if (trip) persist(true); hideAll(); }
    lastHref = ""; // look at the page afresh
    if (!off) check();
  }
  store.get(OFF).then((o) => setOff(!!o[OFF])).catch(() => setOff(false));

  let tick = 0;
  function check() {
    if (!alive()) { clearInterval(timer); return; }
    if (off !== false) return; // switched off, or not known yet
    if (++tick % 6 === 0) passiveRead();
    // Nothing came of it (e.g. a click on the route that didn't move anything).
    if (unknownMotion && !drag && Date.now() - unknownSince > 4000) { unknownMotion = false; placeBubbles(true); }
    // The sidebar or map can change size without a resize event (it loads late,
    // or you collapse the sidebar). Re-measure while the map is still.
    if (layer && layer.children.length && !drag && !coast && !zoomTo && !snapAnim) {
      const old = geomCache, g = geom(true);
      if (!old || !g || old.side !== g.side || old.r.left !== g.r.left || old.r.top !== g.r.top ||
          old.r.width !== g.r.width || old.r.height !== g.r.height) { placeBubbles(); traceTries = 0; scheduleTrace(); }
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
})();
