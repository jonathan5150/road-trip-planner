// Background service worker: does the network lookups so the Google Maps page's
// security rules never get in the way.
//   - Driving times: OSRM public routing server (OpenStreetMap data, no traffic)
//   - Place lookups (only when Google's URL doesn't include coordinates): Nominatim

const OSRM = "https://router.project-osrm.org/route/v1/driving/";
const NOMINATIM = "https://nominatim.openstreetmap.org/search?format=json&limit=1&q=";

let lastGeocode = 0;

async function geocodeOne(name) {
  const key = "geo:" + name.toLowerCase();
  const cached = await chrome.storage.local.get(key);
  if (cached[key]) return cached[key];

  // Nominatim asks for at most one request per second.
  const tryQuery = async (q) => {
    const wait = Math.max(0, lastGeocode + 1100 - Date.now());
    if (wait) await new Promise((r) => setTimeout(r, wait));
    lastGeocode = Date.now();
    const res = await fetch(NOMINATIM + encodeURIComponent(q), {
      headers: { "Accept-Language": "en" }
    });
    if (!res.ok) throw new Error("Place lookup failed (" + res.status + ")");
    const j = await res.json();
    return j.length ? { lat: +j[0].lat, lng: +j[0].lon } : null;
  };

  let hit = await tryQuery(name);
  // Business names often fail; retry with just the address part.
  if (!hit && name.includes(",")) hit = await tryQuery(name.slice(name.indexOf(",") + 1).trim());
  if (hit) await chrome.storage.local.set({ [key]: hit });
  return hit;
}

async function route(coords) {
  const path = coords.map((c) => `${c.lng.toFixed(6)},${c.lat.toFixed(6)}`).join(";");
  const key = "route:" + path;
  const cached = await chrome.storage.local.get(key);
  if (cached[key]) return cached[key];

  const res = await fetch(OSRM + path + "?overview=false&steps=false");
  if (!res.ok) throw new Error("Routing failed (" + res.status + ")");
  const j = await res.json();
  if (j.code !== "Ok" || !j.routes || !j.routes.length) {
    throw new Error("No driving route found between these stops");
  }
  const legs = j.routes[0].legs.map((l) => ({ seconds: l.duration, meters: l.distance }));
  await chrome.storage.local.set({ [key]: legs });
  return legs;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      if (msg.type === "geocode") {
        const out = [];
        for (const n of msg.names) out.push(n ? await geocodeOne(n) : null);
        sendResponse({ ok: true, result: out });
      } else if (msg.type === "route") {
        sendResponse({ ok: true, result: await route(msg.coords) });
      } else {
        sendResponse({ ok: false, error: "Unknown request" });
      }
    } catch (e) {
      sendResponse({ ok: false, error: String(e.message || e) });
    }
  })();
  return true; // keep the channel open for the async reply
});
