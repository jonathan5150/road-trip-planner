// Background service worker.
//  - Remembers which saved trip each tab has open (chrome.storage.session, so it
//    survives page reloads and is forgotten when the browser closes).
//  - Opens a saved trip in a new tab for the toolbar popup.
//  - Fallback only, when Google's page can't be read: OSRM driving times and
//    Nominatim place lookups (OpenStreetMap). Only stop coordinates or stop
//    names are sent, never your dates, nights or trip names.

const OSRM = "https://router.project-osrm.org/route/v1/driving/";
const NOMINATIM = "https://nominatim.openstreetmap.org/search?format=json&limit=1&q=";
const TRIP = "rtp.trip.";
const OFF = "rtp.off"; // the on/off switch (settings page, popup)

// "OFF" on the toolbar icon while the planner is switched off.
function showOff(v) {
  chrome.action.setBadgeText({ text: v ? "OFF" : "" });
  chrome.action.setBadgeBackgroundColor({ color: "#5f6368" });
}
chrome.storage.local.get(OFF).then((o) => showOff(!!o[OFF]));
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes[OFF]) showOff(!!changes[OFF].newValue);
});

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
    const res = await fetch(NOMINATIM + encodeURIComponent(q), { headers: { "Accept-Language": "en" } });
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
  if (j.code !== "Ok" || !j.routes || !j.routes.length) throw new Error("No driving route found between these stops");
  const legs = j.routes[0].legs.map((l) => ({ seconds: l.duration, meters: l.distance }));
  await chrome.storage.local.set({ [key]: legs });
  return legs;
}

const tabKey = (id) => "tab:" + id;

async function openTrip(tripId) {
  const key = TRIP + tripId;
  const t = (await chrome.storage.local.get(key))[key];
  if (!t || !t.url) throw new Error("That trip has no saved map link.");
  const tab = await chrome.tabs.create({ url: t.url });
  await chrome.storage.session.set({ [tabKey(tab.id)]: tripId });
  return true;
}

chrome.tabs.onRemoved.addListener((tabId) => { chrome.storage.session.remove(tabKey(tabId)); });

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      const tabId = sender.tab && sender.tab.id;
      switch (msg && msg.type) {
        case "tab:get":
          sendResponse({ ok: true, result: tabId != null ? (await chrome.storage.session.get(tabKey(tabId)))[tabKey(tabId)] || "" : "" });
          break;
        case "tab:set":
          if (tabId != null && typeof msg.tripId === "string") await chrome.storage.session.set({ [tabKey(tabId)]: msg.tripId });
          sendResponse({ ok: true, result: true });
          break;
        case "openTrip":
          sendResponse({ ok: true, result: await openTrip(String(msg.tripId)) });
          break;
        case "geocode": {
          const out = [];
          for (const n of msg.names) out.push(n ? await geocodeOne(n) : null);
          sendResponse({ ok: true, result: out });
          break;
        }
        case "route":
          sendResponse({ ok: true, result: await route(msg.coords) });
          break;
        default:
          sendResponse({ ok: false, error: "Unknown request" });
      }
    } catch (e) {
      sendResponse({ ok: false, error: String((e && e.message) || e) });
    }
  })();
  return true; // keep the channel open for the async reply
});
