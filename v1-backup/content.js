// Road Trip Planner for Google Maps — content script.
// Watches the Google Maps URL for a directions route (/maps/dir/...), works out
// the driving time for each leg, floats a bubble above each stop on the map,
// and shows a small panel where you set a start date and nights at each stop.

(() => {
  if (window.__roadTripPlanner) return;
  window.__roadTripPlanner = true;

  // ---- Platform hooks (overridable for testing) ----------------------------
  const api =
    globalThis.__RTP_API ||
    (async (msg) => {
      const r = await chrome.runtime.sendMessage(msg);
      if (!r || !r.ok) throw new Error((r && r.error) || "No response from extension");
      return r.result;
    });
  const store = globalThis.__RTP_STORE || {
    get: async (k) => (await chrome.storage.local.get(k))[k],
    set: (k, v) => chrome.storage.local.set({ [k]: v })
  };

  // ---- State ----------------------------------------------------------------
  let lastHref = "";
  let routeSig = "";
  let routeKey = "";
  let loadToken = 0;
  const S = {
    names: [],
    coords: [],
    legs: null,
    status: "",
    view: null,
    trip: { start: "", nights: [] },
    maxHours: 0,
    source: null, // "google" or "osm"
    googleTotal: null
  };

  // ---- URL parsing ------------------------------------------------------------
  function parseUrl(href) {
    let u;
    try { u = new URL(href); } catch { return null; }
    const m = u.pathname.match(/\/maps\/dir\/(.*)$/);
    if (!m) return null;
    const allNames = [];
    let view = null;
    let data = "";
    for (const seg of m[1].split("/")) {
      if (seg.startsWith("@")) { view = parseView(seg); continue; }
      if (seg.startsWith("data=")) { data = seg.slice(5); continue; }
      if (/^am=/.test(seg)) continue;
      let name = seg;
      try { name = decodeURIComponent(seg.replace(/\+/g, " ")); } catch {}
      allNames.push(name.trim());
    }
    // Drop trailing empty boxes, but keep positions of filled ones.
    while (allNames.length && !allNames[allNames.length - 1]) allNames.pop();
    const dataWps = data ? findWaypoints(parseData(data)) : null;
    const filled = [];
    allNames.forEach((n, i) => { if (n) filled.push(i); });
    const names = filled.map((i) => allNames[i]);
    let coords = names.map(() => null);
    if (dataWps) {
      if (dataWps.length === allNames.length) coords = filled.map((i) => dataWps[i]);
      else if (dataWps.length === names.length) coords = dataWps.slice();
    }
    names.forEach((n, i) => {
      const ll = n.match(/^\s*(-?\d{1,2}\.\d+)\s*,\s*(-?\d{1,3}\.\d+)\s*$/);
      if (ll) coords[i] = { lat: +ll[1], lng: +ll[2] };
    });
    return { names, coords, view };
  }

  function parseView(seg) {
    const m = seg.match(/^@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?),(\d+(?:\.\d+)?)z/);
    return m ? { lat: +m[1], lng: +m[2], zoom: +m[3] } : null;
  }

  // Google's data= blob is a flattened protobuf: "!<field><type><value>", where
  // type "m" means "the next N tokens belong to this message".
  function parseData(str) {
    const toks = str.split("!").filter(Boolean);
    let i = 0;
    function take(n) {
      const out = [];
      while (n > 0 && i < toks.length) {
        const mm = toks[i++].match(/^(\d+)([a-z])(.*)$/);
        n--;
        if (!mm) continue;
        const node = { f: +mm[1], t: mm[2], v: mm[3], c: [] };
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

  function findWaypoints(nodes) {
    for (const n of nodes) {
      if (n.t !== "m") continue;
      const wps = n.c.filter((x) => x.f === 1 && x.t === "m");
      const looksLikeWp = (x) =>
        x.c.length === 0 || x.c.some((y) => y.t === "m" && (y.f === 1 || y.f === 2));
      if (wps.length >= 2 && wps.every(looksLikeWp)) {
        return wps.map((w) => {
          const g = w.c.find((y) => y.f === 2 && y.t === "m");
          if (!g) return null;
          const lng = g.c.find((z) => z.f === 1 && z.t === "d");
          const lat = g.c.find((z) => z.f === 2 && z.t === "d");
          return lat && lng ? { lat: +lat.v, lng: +lng.v } : null;
        });
      }
      const deeper = findWaypoints(n.c);
      if (deeper) return deeper;
    }
    return null;
  }

  // Identifies the exact route (stops + options like "avoid tolls"), ignoring
  // the map position. Google's data= blob starts with view flags (!3m...) that
  // change as you pan, so only the directions part (from the first !4m) is used.
  function routeSigOf(href) {
    const p = parseUrl(href);
    if (!p) return "";
    const m = href.match(/\/data=([^?]*)/);
    const data = m ? m[1].slice(Math.max(0, m[1].indexOf("!4m"))) : "";
    return p.names.join("|").toLowerCase() + "#" + data;
  }

  // ---- Reading Google's own numbers from the "Details" view ---------------
  const DUR_RE = /^\s*((?:\d+\s*(?:days?|d|hr|hrs|h|min|mins)\s*)+)\(\s*([\d.,]+)\s*(mi|miles|km|ft|m)\s*\)\s*$/i;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const visible = (el) => el.getClientRects().length > 0;

  function durSec(s) {
    let sec = 0;
    s.replace(/(\d+)\s*(days?|d|hr|hrs|h|min|mins)\b/gi, (_, n, u) => {
      u = u.toLowerCase();
      sec += +n * (u[0] === "d" ? 86400 : u[0] === "h" ? 3600 : 60);
    });
    return sec;
  }
  function toMeters(v, u) {
    v = +String(v).replace(/,/g, "");
    u = u.toLowerCase();
    return u.startsWith("mi") ? v * 1609.344 : u === "km" ? v * 1000 : u === "ft" ? v * 0.3048 : v;
  }
  const backBtn = () =>
    [...document.querySelectorAll('button[jsaction*="tripHeaderBack"]')].find(visible);
  const detailsBtn = () =>
    [...document.querySelectorAll("button")].find(
      (b) => b.textContent.trim() === "Details" && visible(b) && !b.closest(".rtp-panel")
    );
  // Google focuses a text box on its own when a page loads, so "a box has
  // focus" isn't enough; only hold off if a key was pressed in the last few seconds.
  let lastKey = 0;
  window.addEventListener("keydown", () => { lastKey = Date.now(); }, true);
  const userTyping = () => {
    const a = document.activeElement;
    return a && /^(INPUT|TEXTAREA)$/.test(a.tagName) && !a.closest(".rtp-panel") &&
      Date.now() - lastKey < 4000;
  };

  // Reads per-leg times/distances from Google's open Details view. Class names
  // on Google's page are scrambled and change, so instead of relying on them we
  // find every "X hr Y min (Z mi)" line, then pick the set of lines that (a) has
  // one entry per leg and (b) each equals the sum of the step lines above it.
  function scrapeGoogle(nLegs) {
    const items = [];
    for (const el of document.querySelectorAll("div,span,h1,h2,h3")) {
      const t = el.textContent;
      if (t.length > 60) continue;
      const m = t.match(DUR_RE);
      if (!m) continue;
      if ([...el.children].some((c) => DUR_RE.test(c.textContent))) continue;
      if (!visible(el) || el.closest(".rtp-panel, .rtp-bubbles")) continue;
      items.push({
        sec: durSec(m[1]),
        meters: toMeters(m[2], m[3]),
        hourOnly: !/min/i.test(m[1]),
        header: !!el.closest("h1"),
        sig: el.className + "|" + (el.parentElement ? el.parentElement.className : "")
      });
    }
    const header = items.find((x) => x.header) || null;
    const total = header ? { seconds: header.sec, meters: header.meters } : null;
    if (nLegs === 1) return header ? { legs: [total], total } : null;

    const body = items.filter((x) => !x.header);
    body.forEach((x, i) => (x.idx = i));
    const groups = new Map();
    for (const x of body) {
      if (!groups.has(x.sig)) groups.set(x.sig, []);
      groups.get(x.sig).push(x);
    }
    const slack = (x) => (x.hourOnly ? 1800 : 30); // Google rounds long legs to the hour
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
    // Fallback: a set of nLegs lines that adds up to Google's trip total.
    if (header) {
      for (const g of groups.values()) {
        if (g.length !== nLegs) continue;
        const sum = g.reduce((a, x) => a + x.sec, 0);
        if (Math.abs(sum - header.sec) <= Math.max(900, header.sec * 0.04)) return asResult(g);
      }
    }
    return null;
  }

  // Opens Google's Details view for the selected route, reads it, and goes back.
  let autoReading = false;
  async function readGoogleLegs(nLegs, token) {
    if (backBtn()) {
      const r = scrapeGoogle(nLegs);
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
          if (backBtn()) res = scrapeGoogle(nLegs);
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

  // ---- Formatting & date math -----------------------------------------------
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const letter = (i) => (i < 26 ? String.fromCharCode(65 + i) : String(i + 1));

  function fmtDur(sec) {
    const mins = Math.round(sec / 60);
    const h = Math.floor(mins / 60), m = mins % 60;
    if (!h) return `${m} min`;
    return m ? `${h} hr ${m} min` : `${h} hr`;
  }
  const fmtMiles = (m) => `${Math.round(m / 1609.344).toLocaleString()} mi`;

  function parseDate(s) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || "");
    return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : null;
  }
  const DAY = 86400000;
  const fmtDate = (t) =>
    new Date(t).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });

  function computeSchedule() {
    const n = S.names.length;
    const nights = Array.from({ length: n }, (_, i) => Math.max(0, +S.trip.nights[i] || 0));
    const roadNights = (S.legs || []).map((l) =>
      S.maxHours > 0 ? Math.max(0, Math.ceil(l.seconds / 3600 / S.maxHours) - 1) : 0
    );
    const start = parseDate(S.trip.start);
    const arrive = new Array(n).fill(null);
    const depart = new Array(n).fill(null);
    if (start != null && S.legs) {
      depart[0] = start;
      for (let i = 1; i < n; i++) {
        arrive[i] = depart[i - 1] + (roadNights[i - 1] || 0) * DAY;
        depart[i] = arrive[i] + nights[i] * DAY;
      }
    }
    return { nights, roadNights, arrive, depart, start };
  }

  // ---- Panel ----------------------------------------------------------------
  let panel, bubbleLayer;

  function ensurePanel() {
    if (panel) return;
    panel = document.createElement("div");
    panel.className = "rtp-panel";
    panel.innerHTML = `
      <div class="rtp-head">
        <span class="rtp-title">Road trip planner</span>
        <button class="rtp-btn rtp-toggle" title="Hide bubbles on map">Bubbles: on</button>
        <button class="rtp-btn rtp-min" title="Minimize">–</button>
      </div>
      <div class="rtp-body">
        <div class="rtp-row">
          <label>Start date <input type="date" class="rtp-start"></label>
          <label>Max driving/day
            <select class="rtp-max">
              <option value="0">No limit</option>
              ${[4, 5, 6, 7, 8, 9, 10, 11, 12].map((h) => `<option value="${h}">${h} hrs</option>`).join("")}
            </select>
          </label>
        </div>
        <div class="rtp-status"></div>
        <div class="rtp-list"></div>
        <div class="rtp-total"></div>
        <div class="rtp-note"><span class="rtp-src"></span> <button class="rtp-link rtp-reload">Re-read from Google</button></div>
      </div>`;
    document.documentElement.appendChild(panel);

    bubbleLayer = document.createElement("div");
    bubbleLayer.className = "rtp-bubbles";
    document.documentElement.appendChild(bubbleLayer);

    panel.querySelector(".rtp-start").addEventListener("input", (e) => {
      S.trip.start = e.target.value;
      saveTrip();
      refresh();
    });
    panel.querySelector(".rtp-max").addEventListener("change", (e) => {
      S.maxHours = +e.target.value;
      store.set("rtp:maxHours", S.maxHours);
      refresh();
    });
    panel.querySelector(".rtp-list").addEventListener("input", (e) => {
      const el = e.target;
      if (!el.classList.contains("rtp-nights")) return;
      S.trip.nights[+el.dataset.i] = Math.max(0, Math.min(365, parseInt(el.value, 10) || 0));
      saveTrip();
      refresh();
    });
    panel.querySelector(".rtp-reload").addEventListener("click", () => {
      if (routeSig) loadLegs(routeSig);
    });
    panel.querySelector(".rtp-min").addEventListener("click", () => {
      panel.classList.toggle("rtp-collapsed");
      panel.querySelector(".rtp-min").textContent = panel.classList.contains("rtp-collapsed") ? "+" : "–";
      store.set("rtp:collapsed", panel.classList.contains("rtp-collapsed"));
    });
    panel.querySelector(".rtp-toggle").addEventListener("click", () => {
      bubbleLayer.classList.toggle("rtp-off");
      const off = bubbleLayer.classList.contains("rtp-off");
      panel.querySelector(".rtp-toggle").textContent = off ? "Bubbles: off" : "Bubbles: on";
      store.set("rtp:bubblesOff", off);
    });
    makeDraggable(panel, panel.querySelector(".rtp-head"));

    Promise.resolve(store.get("rtp:collapsed")).then((c) => {
      if (c) { panel.classList.add("rtp-collapsed"); panel.querySelector(".rtp-min").textContent = "+"; }
    });
    Promise.resolve(store.get("rtp:bubblesOff")).then((off) => {
      if (off) { bubbleLayer.classList.add("rtp-off"); panel.querySelector(".rtp-toggle").textContent = "Bubbles: off"; }
    });
    Promise.resolve(store.get("rtp:pos")).then((p) => {
      if (p && p.left != null) placePanel(p.left, p.top);
    });
  }

  function placePanel(left, top) {
    const w = panel.offsetWidth || 320, h = 40;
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
      if (dragging) placePanel(ox + e.clientX - sx, oy + e.clientY - sy);
    });
    handle.addEventListener("pointerup", () => {
      if (!dragging) return;
      dragging = false;
      store.set("rtp:pos", { left: parseFloat(el.style.left), top: parseFloat(el.style.top) });
    });
  }

  function buildList() {
    const list = panel.querySelector(".rtp-list");
    let html = "";
    S.names.forEach((name, i) => {
      if (i > 0) html += `<div class="rtp-leg" data-leg="${i - 1}"></div>`;
      html += `
        <div class="rtp-stop">
          <span class="rtp-badge">${letter(i)}</span>
          <div class="rtp-stop-main">
            <div class="rtp-name" title="${esc(name)}">${esc(name)}</div>
            <div class="rtp-dates" data-i="${i}"></div>
          </div>
          ${i > 0 ? `<label class="rtp-n">Nights <input type="number" min="0" max="365" class="rtp-nights" data-i="${i}" value="${+S.trip.nights[i] || 0}"></label>` : `<span class="rtp-n rtp-startlbl">Start</span>`}
        </div>`;
    });
    list.innerHTML = html;
    panel.querySelector(".rtp-start").value = S.trip.start || "";
    panel.querySelector(".rtp-max").value = String(S.maxHours || 0);
  }

  function refresh() {
    if (!panel) return;
    const sch = computeSchedule();
    panel.querySelector(".rtp-status").textContent = S.status;
    panel.querySelector(".rtp-status").style.display = S.status ? "" : "none";

    panel.querySelectorAll(".rtp-leg").forEach((el) => {
      const k = +el.dataset.leg;
      const leg = S.legs && S.legs[k];
      if (!leg) { el.innerHTML = `<span class="rtp-car">🚗</span> <span class="rtp-muted">…</span>`; return; }
      const road = sch.roadNights[k];
      el.innerHTML = `<span class="rtp-car">🚗</span> <b>${fmtDur(leg.seconds)}</b> · ${fmtMiles(leg.meters)}` +
        (road ? ` <span class="rtp-road">+${road} night${road > 1 ? "s" : ""} on the road</span>` : "");
    });

    panel.querySelectorAll(".rtp-dates").forEach((el) => {
      const i = +el.dataset.i;
      if (sch.start == null) { el.textContent = i === 0 ? "Pick a start date above" : ""; return; }
      if (!S.legs) { el.textContent = ""; return; }
      if (i === 0) { el.textContent = `Leave ${fmtDate(sch.depart[0])}`; return; }
      const parts = [`Arrive ${fmtDate(sch.arrive[i])}`];
      if (sch.nights[i] > 0) parts.push(`Leave ${fmtDate(sch.depart[i])}`);
      el.textContent = parts.join(" → ");
    });

    const tot = panel.querySelector(".rtp-total");
    if (S.legs) {
      // Show Google's own trip total when we have it, so it matches the sidebar.
      const secs = S.googleTotal ? S.googleTotal.seconds : S.legs.reduce((a, l) => a + l.seconds, 0);
      const meters = S.googleTotal ? S.googleTotal.meters : S.legs.reduce((a, l) => a + l.meters, 0);
      const stayNights = sch.nights.slice(1).reduce((a, b) => a + b, 0);
      const roadN = sch.roadNights.reduce((a, b) => a + b, 0);
      const allNights = stayNights + roadN;
      let html = `<div><b>Total driving:</b> ${fmtDur(secs)} · ${fmtMiles(meters)}</div>`;
      html += `<div><b>Nights:</b> ${allNights}${roadN ? ` (${stayNights} at stops + ${roadN} on the road)` : ""}</div>`;
      if (sch.start != null) {
        const last = S.names.length - 1;
        const end = sch.depart[last];
        html += `<div><b>Trip:</b> ${fmtDate(sch.start)} → ${fmtDate(end)} (${Math.round((end - sch.start) / DAY) + 1} days)</div>`;
      }
      tot.innerHTML = html;
    } else tot.innerHTML = "";

    panel.querySelector(".rtp-src").textContent =
      S.source === "google" ? "Drive times and distances from Google Maps." :
      S.source === "osm" ? "Estimates from OpenStreetMap (no traffic). Google's times couldn't be read." : "";
    panel.querySelector(".rtp-reload").style.display = S.source ? "" : "none";

    buildBubbles(sch);
  }

  // ---- Map bubbles ----------------------------------------------------------
  function buildBubbles(sch) {
    if (!bubbleLayer) return;
    let html = "";
    S.names.forEach((name, i) => {
      if (!S.coords[i]) return;
      let main, sub = "";
      if (i === 0) {
        main = `Start`;
        if (sch.start != null && S.legs) sub = fmtDate(sch.depart[0]);
      } else {
        const leg = S.legs && S.legs[i - 1];
        main = leg ? `🚗 ${fmtDur(leg.seconds)}` : "🚗 …";
        const bits = [];
        if (sch.start != null && S.legs) bits.push(`Arrive ${fmtDate(sch.arrive[i])}`);
        if (sch.nights[i] > 0) bits.push(`${sch.nights[i]} night${sch.nights[i] > 1 ? "s" : ""}`);
        if (sch.roadNights[i - 1]) bits.push(`+${sch.roadNights[i - 1]} on road`);
        sub = bits.join(" · ");
      }
      const isLast = i === S.names.length - 1;
      html += `<div class="rtp-bubble${isLast ? " rtp-last" : ""}${i === 0 ? " rtp-first" : ""}" data-i="${i}" title="${esc(name)}">
          <div class="rtp-b-main"><span class="rtp-b-letter">${letter(i)}</span>${main}</div>
          ${sub ? `<div class="rtp-b-sub">${esc(sub)}</div>` : ""}
        </div>`;
    });
    bubbleLayer.innerHTML = html;
    positionBubbles();
  }

  function mapRect() {
    let best = null, area = 0;
    for (const c of document.querySelectorAll("canvas")) {
      const r = c.getBoundingClientRect();
      if (r.width * r.height > area) { area = r.width * r.height; best = r; }
    }
    return best && area > 40000 ? best : null;
  }

  function project(lat, lng, zoom) {
    const W = 256 * Math.pow(2, zoom);
    const s = Math.min(Math.max(Math.sin((lat * Math.PI) / 180), -0.9999), 0.9999);
    return [((lng + 180) / 360) * W, (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * W];
  }

  function positionBubbles() {
    if (!bubbleLayer) return;
    const v = S.view, rect = mapRect();
    const ok = v && rect && !interacting;
    bubbleLayer.classList.toggle("rtp-hidden", !ok);
    if (!ok) return;
    const c = project(v.lat, v.lng, v.zoom);
    const cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
    const W = 256 * Math.pow(2, v.zoom);
    bubbleLayer.querySelectorAll(".rtp-bubble").forEach((b) => {
      const ll = S.coords[+b.dataset.i];
      const p = project(ll.lat, ll.lng, v.zoom);
      let dx = p[0] - c[0];
      if (dx > W / 2) dx -= W; else if (dx < -W / 2) dx += W; // date-line wrap
      const x = cx + dx, y = cy + p[1] - c[1];
      const inside = x > rect.left && x < rect.right && y > rect.top && y < rect.bottom && !overSidebar(x, y);
      b.style.display = inside ? "" : "none";
      b.style.left = x + "px";
      b.style.top = y + "px";
    });
  }

  // Hide a bubble when its stop sits under Google's left-hand panel.
  function overSidebar(x, y) {
    const els = document.elementsFromPoint(x, y);
    for (const el of els) {
      if (el.closest(".rtp-bubbles, .rtp-panel")) continue;
      if (el.tagName === "CANVAS") return false;
      if (el.closest('[role="main"], [role="navigation"]')) return true;
    }
    return false;
  }

  // While the map is being dragged or zoomed, Google hasn't updated the URL yet,
  // so the bubbles would be in the wrong place. Hide them until it settles.
  let interacting = false, settleTimer = null, pointerDown = false;
  function startInteraction() {
    interacting = true;
    bubbleLayer && bubbleLayer.classList.add("rtp-hidden");
    clearTimeout(settleTimer);
    settleTimer = setTimeout(endInteraction, 1200);
  }
  function endInteraction() {
    if (pointerDown) { settleTimer = setTimeout(endInteraction, 400); return; }
    interacting = false;
    positionBubbles();
  }
  const onMap = (e) => e.target && e.target.tagName === "CANVAS";
  window.addEventListener("wheel", (e) => { if (onMap(e)) startInteraction(); }, { capture: true, passive: true });
  window.addEventListener("pointerdown", (e) => { if (onMap(e)) { pointerDown = true; startInteraction(); } }, true);
  window.addEventListener("pointerup", () => { if (pointerDown) { pointerDown = false; startInteraction(); } }, true);
  window.addEventListener("resize", () => positionBubbles());

  // ---- Loading a route ------------------------------------------------------
  function saveTrip() {
    if (routeKey) store.set("rtp:trip:" + routeKey, S.trip);
    // Remember the most recent start date as the default for new routes.
    if (S.trip.start) store.set("rtp:lastStart", S.trip.start);
  }

  let listToken = 0;
  async function loadRoute(parsed) {
    const t = ++listToken;
    loadToken++; // cancel any drive-time lookup for the previous route
    S.names = parsed.names;
    S.coords = parsed.coords;
    S.legs = null;
    S.googleTotal = null;
    S.source = null;
    const saved = await store.get("rtp:trip:" + routeKey);
    S.trip = saved || { start: (await store.get("rtp:lastStart")) || "", nights: [] };
    S.maxHours = +(await store.get("rtp:maxHours")) || 0;
    if (t !== listToken) return;
    buildList();
    refresh();
  }

  // Google rewrites the URL a few times while a route loads, so wait until it
  // has settled before reading drive times.
  let legsTimer = null, lastReadSig = "";
  function scheduleLegs() {
    clearTimeout(legsTimer);
    loadToken++;
    S.status = "Reading drive times from Google…";
    refresh();
    legsTimer = setTimeout(() => {
      const sig = routeSigOf(location.href);
      if (!sig || !routeKey) return;
      if (sig === lastReadSig && S.source === "google") { S.status = ""; refresh(); return; }
      loadLegs(sig);
    }, 1500);
  }

  // Gets drive times: Google's own numbers first, OpenStreetMap estimate if
  // Google's page can't be read.
  async function loadLegs(sig, token = ++loadToken) {
    routeSig = sig;
    S.source = null;
    S.status = "Reading drive times from Google…";
    refresh();
    const nLegs = S.names.length - 1;

    // Stops without coordinates in the URL still need a location for their
    // map bubble; look those up in the background.
    const coordsReady = (async () => {
      const missing = S.names.map((n, i) => (S.coords[i] ? null : n));
      if (!missing.some(Boolean)) return;
      try {
        const found = await api({ type: "geocode", names: missing });
        if (token !== loadToken) return;
        found.forEach((c, i) => { if (c) S.coords[i] = c; });
        refresh();
      } catch {}
    })();

    const g = await readGoogleLegs(nLegs, token);
    if (token !== loadToken) return;
    if (g) {
      lastReadSig = sig;
      S.legs = g.legs;
      S.googleTotal = g.total;
      S.source = "google";
      S.status = "";
      refresh();
      return;
    }

    // Fallback: OpenStreetMap routing.
    S.status = "Couldn't read Google's times. Getting an estimate instead…";
    refresh();
    try {
      await coordsReady;
      if (token !== loadToken) return;
      const bad = S.names.filter((n, i) => !S.coords[i]);
      if (bad.length) throw new Error(`Couldn't find: ${bad.join("; ")}. Try picking it from Google's suggestions.`);
      const legs = await api({ type: "route", coords: S.coords });
      if (token !== loadToken || S.source === "google") return;
      S.legs = legs;
      S.source = "osm";
      S.status = "";
    } catch (e) {
      if (token !== loadToken || S.source === "google") return;
      S.status = String(e.message || e);
    }
    refresh();
  }

  // If you open Google's Details view yourself (or traffic changes its
  // numbers), pick up the new figures.
  let tick = 0;
  function passiveRead() {
    if (autoReading || !S.names.length || !backBtn()) return;
    const g = scrapeGoogle(S.names.length - 1);
    if (!g) return;
    const same = S.source === "google" && S.legs && S.legs.length === g.legs.length &&
      S.legs.every((l, i) => l.seconds === g.legs[i].seconds && Math.round(l.meters) === Math.round(g.legs[i].meters));
    if (same) return;
    S.legs = g.legs;
    S.googleTotal = g.total;
    S.source = "google";
    S.status = "";
    refresh();
  }

  function check() {
    if (++tick % 5 === 0) passiveRead();
    const href = location.href;
    if (href === lastHref) return;
    lastHref = href;
    const parsed = parseUrl(href);
    if (!parsed || parsed.names.length < 2) {
      routeKey = "";
      routeSig = "";
      loadToken++;
      clearTimeout(legsTimer);
      if (panel) panel.style.display = "none";
      if (bubbleLayer) bubbleLayer.innerHTML = "";
      return;
    }
    ensurePanel();
    panel.style.display = "";
    S.view = parsed.view;
    const key = parsed.names.map((n) => n.toLowerCase()).join(" | ");
    const sig = routeSigOf(href);
    if (key !== routeKey) {
      routeKey = key;
      routeSig = "";
      loadRoute(parsed);
      scheduleLegs();
    } else {
      // Same stops; Google may have filled in coordinates since last time.
      parsed.coords.forEach((c, i) => { if (c && !S.coords[i]) S.coords[i] = c; });
      // Options like "avoid tolls" change the route itself.
      if (sig !== routeSig && !autoReading) { routeSig = sig; scheduleLegs(); }
      interacting = pointerDown;
      positionBubbles();
    }
  }

  setInterval(check, 400);
  check();

  // Exposed for testing only.
  globalThis.__RTP_DEBUG = { parseUrl, computeSchedule, S };
})();
