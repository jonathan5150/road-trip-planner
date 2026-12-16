# Road Trip Planner for Google Maps

## Project brief
**What it is:** a Chrome extension (Manifest V3, plain JS, no build step) that adds a
trip panel and per-stop bubbles to Google Maps directions: Google's leg times,
arrival/leave day and time in each stop's time zone, nights, daily driving limit,
saved trips made of several legs (one Google route each).

**Layout / how to run**
- `road-trip-planner/` is the extension. Load it unpacked in `chrome://extensions`;
  after edits press the card's reload arrow and refresh Maps. User docs: its README.md.
- `core.js` = all page-independent logic (URL/blob parsing, stop identity, schedule,
  Details detection, map maths, import/export). `content.js` = panel, bubbles,
  Details reader. `background.js` = tab↔trip map, OSM fallback. `popup.*` = My road trips.
- Tests: `npm test` (Node `node:test` + jsdom, 66 tests). `npm run package` zips the
  extension to `dist/road-trip-planner-v<version>.zip` (for sharing; load the folder). `npm install` first.
- `tools/`: live-test helpers (`build-mini.js` = injectable bundle + fake chrome API).
- `v1-backup/` = the original v1, untouched.
- Git: private GitHub repo jonathan5150/road-trip-planner, branch `main`. notes/, dist/,
  node_modules/ are git-ignored.

**Current state (2026-12-15, v2.3.3)**
- Works live on Google Maps (tested by injecting the bundle): Details auto-read incl.
  legs > 24 h, settings surviving add/reorder/remove/reload, saving, fresh trip for an
  unrelated route, schedule with caps and time zones, bubbles exact at rest.
- Legs: save, + New leg, switch legs, rename, remove, add-to-trip, chained dates
  live-tested; move ←/→ and popup (legs, rename, export v2, delete) checked in jsdom.
- Not yet run as a real installed extension: popup, Open in new tab, export/import,
  storage.session, OSM fallback. Pinch/keyboard zoom and real-mouse flicks untested live.

**Key decisions**
- Bubbles use our own camera estimate (drag 1:1, flick coast ≈ v×200 ms, wheel 0.25/100),
  snapped to the URL's @view: Google has no per-frame DOM anchor (checked Dec 2026).
- Stop identity = placeId, else coords to 3 dp, else name (+ occurrence #), so nights
  survive Google renaming stops.
- Google drive times cached per route signature (stops + `!4m` blob): no re-read flicker.
- Nothing leaves the browser except the labelled OSRM/Nominatim fallback (coords/names only).
- Saved trip = group `rtp.group.<id>` {name, legs[], active}; each leg is its own route
  record `rtp.trip.<id>` (group, follow). `core.repairGroups` turns pre-legs saved
  records into one-leg trips. A leg with `follow` starts when the previous one ends.
- Storage keys also `rtp.ui`, `rtp.defaults`; v1 keys (`rtp:…`) only read.

**Next steps / open questions**
- Install for real and run the README's manual checklist; fix what it finds.
- Non-English Google (the "Details" button text) is unsupported.

Last updated: 2026-12-15. Put on GitHub (private). v2.3.3 (tighter date→time gap, small time zone on the baseline); v2.3.0: bubbles have column-aligned Arrive/Leave rows, week
charts that fade between weeks, no chart at trip start/end, lift on a line to avoid overlap.
