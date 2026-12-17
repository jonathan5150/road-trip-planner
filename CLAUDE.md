# Road Trip Planner for Google Maps

## Project brief
**What it is:** a Chrome extension (Manifest V3, plain JS, no build step) that adds a
trip panel and map bubbles to Google Maps directions: Google's leg times, arrival/leave
day and time in each stop's time zone, nights, notes per stop/drive, saved trips made of
several legs (one Google route each), settings page (on/off switch, export/import).

**Layout / how to run**
- `road-trip-planner/` is the extension. Load it unpacked in `chrome://extensions`;
  after edits press the card's reload arrow and refresh Maps. User docs: its README.md.
- `core.js` = all page-independent logic (URL parsing, stop identity, schedule, Details
  detection, map maths, bubble layout, route-line tracing, import/export). `content.js` =
  panel, calendar, bubbles + notepad, Details reader. `background.js` = tab↔trip map, OSM
  fallback. `popup.*` = My road trips. `options.*` = settings (export/import, map).
- `npm install`, then `npm test` (node:test + jsdom, 78 tests); `npm run package` zips
  to `dist/road-trip-planner-v<version>.zip`. `tools/build-mini.js` = live-test bundle.
- `v1-backup/` = the original v1, untouched.
- Git: public GitHub repo jonathan5150/road-trip-planner, branch `main`. notes/, dist/,
  node_modules/ are git-ignored.

**Current state (2026-12-16, v2.5.1)**
- Live-tested by injecting the bundle into Google Maps: Details auto-read, schedule,
  saving, legs, drive dots on the road (0 px off), placement (no overlaps, no line over
  a bubble), week charts with gold start/end marks, notepad, calendar, on/off switch,
  resizable panel (edges/corners, saved in `rtp.ui.size`).
  Settings page + popup (incl. on/off) checked in jsdom.
- Not yet run as a real installed extension: popup, settings page, Open in new tab,
  storage.session, OSM fallback. Pinch/keyboard zoom and real-mouse flicks untested live.

**Key decisions**
- Bubbles use our own camera estimate (drag 1:1, flick coast ≈ v×200 ms, wheel 0.25/100),
  snapped to the URL's @view: Google has no per-frame DOM anchor (checked Dec 2026).
- Bubble placement = `core.layoutBubbles`: 8 directions × distances, cost-scored (overlap,
  line over a card, pins/dots/route/panel, spacing, drive between its stops), greedy then
  3 refinement rounds; only recomputed when the map is still (~18 ms).
- Max driving per day removed from the panel (2026-12-16, asked); schedule gets maxHours 0.
- Drive dots: Google's directions response is obfuscated binary (Dec 2026), so we read
  the map canvas Google already drew (locally), mask its violet route line (#4008f8 /
  #200088) and follow it stop to stop (Dial's shortest path); midpoint by path length.
- Stop identity = placeId, else coords to 3 dp, else name (+ occurrence #), so nights
  and notes survive Google renaming stops. Notes: `stops[id].note`, `driveNotes["a>b"]`.
- Nothing leaves the browser except the labelled OSRM/Nominatim fallback (coords/names only).
- Saved trip = group `rtp.group.<id>` {name, legs[], active}; each leg is its own route
  record `rtp.trip.<id>` (group, follow). Also `rtp.ui`, `rtp.defaults`, `rtp.off` (switch).

**Next steps / open questions**
- Install for real and run the README's manual checklist; fix what it finds.
- Non-English Google (the "Details" button text) is unsupported; a Google route-color
  change would drop drive dots back to straight-line midpoints.

Last updated: 2026-12-16. v2.5.1: the planner panel resizes from any edge or corner
(remembered; double-click an edge or Reset in settings for the normal size).
