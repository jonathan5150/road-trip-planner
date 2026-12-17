# Road Trip Planner for Google Maps

## Project brief
**What it is:** a Chrome extension (Manifest V3, plain JS, no build step) adding a trip
panel and map bubbles to Google Maps directions: Google's leg times, arrive/leave in each
stop's time zone, nights, notes, week charts, round trips in one bubble, autosave on/off,
saved trips of several legs (one Google route each), settings page (on/off, export/import).

**Layout / how to run**
- `road-trip-planner/` is the extension: load unpacked in `chrome://extensions`, then
  after edits press the card's reload arrow and refresh Maps. User docs: its README.md.
- `core.js` = page-independent logic (URLs, stop identity, schedule, charts, bubble layout,
  route tracing, import/export). `content.js` = panel, calendar, bubbles, notepad, Details
  reader. `background.js` = tab↔trip map, OSM fallback. `popup.*`, `options.*` = UI.
- `npm test` (node:test + jsdom, 87 tests); `npm run package` → `dist/…v<version>.zip`;
  `tools/build-mini.js` = live-test bundle. `v1-backup/` = original v1, untouched.
- Git: public repo jonathan5150/road-trip-planner, `main`; notes/, dist/ git-ignored.

**Current state (v2.9.4)**
- Live-tested by injecting the bundle into Google Maps: schedule, saving, legs, bubble
  placement, drive rows, week charts (drive time light gray, or by setting gold or a black/gray road with gold dashes, still or moving; both weeks full color), round-trip
  bubble, Autosave off + Save changes, notepad, calendar, on/off, resizable panel.
- Never run as a real installed extension (popup, settings, storage.session, OSM).

**Key decisions**
- Bubbles track our own camera estimate snapped to the URL's @view (Google has no
  per-frame anchor). Placement = `core.layoutBubbles` (cost-scored, greedy + 3 rounds).
- Road shape read from Google's own map canvas (violet #4008f8/#200088), locally: its
  directions response is obfuscated binary. Bubbles keep off the road with it.
- Stop identity = placeId, else coords, else name, so settings survive renames; a stop
  swapped into a removed one's slot inherits its nights/leave (`core.inheritReplaced`).
- Autosave off (`rtp.ui.autosaveOff`): `persist` holds writes while the trip's own
  settings differ from the last write (userSig); explicit saves force.
- Drive style = `rtp.ui.driveStyle` (missing = light gray; gold, asphalt, gray-road,
  `-moving` adds a CSS dash animation); old "concrete" reads as gray-road.
- Storage: `rtp.group.<id>` {name, legs[]}, `rtp.trip.<id>` per leg, `rtp.ui`,
  `rtp.defaults`, `rtp.off`. Nothing leaves the browser except the OSRM fallback.

**Next steps / open questions**
- Install for real and run the README's manual checklist.
- Non-English Google ("Details" button) unsupported.

Last updated: 2026-12-16. v2.9.4: settings page lists trips with Open buttons and
marks imported ones. v2.9.4 pushed to main.
