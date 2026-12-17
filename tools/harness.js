// Live test harness: paste into the DevTools console of a Google Maps
// directions tab (or run it through a browser automation tool) while
// tools/dev-server.js is running. It loads the extension's real files into the
// page with a small stand-in for chrome.* (storage in localStorage under
// "rtpTest:", the tab's trip in sessionStorage). Dev only.
(async () => {
  const BASE = "http://127.0.0.1:8765/road-trip-planner/";
  const P = "rtpTest:";
  const listeners = [];
  const read = (k) => { const v = localStorage.getItem(P + k); return v == null ? undefined : JSON.parse(v); };
  const fire = (changes) => setTimeout(() => listeners.forEach((f) => f(changes, "local")));
  const local = {
    async get(keys) {
      const list = keys == null
        ? Object.keys(localStorage).filter((k) => k.startsWith(P)).map((k) => k.slice(P.length))
        : Array.isArray(keys) ? keys : [keys];
      const out = {};
      for (const k of list) { const v = read(k); if (v !== undefined) out[k] = v; }
      return out;
    },
    async set(obj) {
      const changes = {};
      for (const [k, v] of Object.entries(obj)) {
        changes[k] = { oldValue: read(k), newValue: JSON.parse(JSON.stringify(v)) };
        localStorage.setItem(P + k, JSON.stringify(v));
      }
      fire(changes);
    },
    async remove(keys) {
      const changes = {};
      for (const k of Array.isArray(keys) ? keys : [keys]) { changes[k] = { oldValue: read(k) }; localStorage.removeItem(P + k); }
      fire(changes);
    }
  };
  const runtime = {
    id: "harness",
    async sendMessage(msg) {
      if (msg.type === "tab:get") return { ok: true, result: sessionStorage.getItem(P + "tab") || "" };
      if (msg.type === "tab:set") { sessionStorage.setItem(P + "tab", msg.tripId); return { ok: true, result: true }; }
      // A test can hand road shapes in: window.__rtpShapes = [encoded polyline, ...] (used in turn).
      if (msg.type === "roadShape" && window.__rtpShapes && window.__rtpShapes.length) return { ok: true, result: window.__rtpShapes.shift() };
      if (msg.type === "openTrip") { window.__rtpOpened = (window.__rtpOpened || []).concat(msg.tripId); return { ok: true, result: true }; }
      return { ok: false, error: "Not available in the test harness: " + msg.type };
    }
  };
  const shim = { runtime, storage: { local, onChanged: { addListener: (f) => listeners.push(f) } } };
  const get = async (f) => (await fetch(BASE + f, { cache: "no-store" })).text();
  const css = document.createElement("style");
  css.textContent = await get("content.css");
  document.head.appendChild(css);
  (0, eval)(await get("lib/tz-lookup.js"));
  (0, eval)(await get("core.js"));
  (0, eval)("(function (chrome) {\n" + (await get("content.js")) + "\n})")(shim);
  return "Road Trip Planner harness loaded";
})();
