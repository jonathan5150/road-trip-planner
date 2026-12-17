# Road Trip Planner for Google Maps

## Project brief
**What it is:** a Chrome extension (Manifest V3, plain JS, no build step) adding a trip
panel and map bubbles to Google Maps directions: Google's leg times, arrive/leave in each
stop's time zone, nights, notes, week charts, round trips in one bubble, autosave on/off,
saved trips of several legs (one Google route each) shown together on one map (other legs'
bubbles + dashed or OpenStreetMap roads, switched in place), Condensed bubbles, settings page
(on/off, export/import, Open/Link/Picture per trip).

**Layout / how to run**
- `road-trip-planner/` is the extension: load unpacked in `chrome://extensions`, then
  after edits press the card's reload arrow and refresh Maps. User docs: its README.md.
- `core.js` = page-independent logic (URLs, stop identity, schedule, charts, layout, links,
  polylines). `content.js` = panel, bubbles, other legs' lines, notepad, Details reader.
  `background.js` = tab↔trip map, OSRM/Nominatim. `popup.*`, `options.*` = UI.
- `npm test` (node:test + jsdom, 95 tests); `npm run package` → `dist/…v<version>.zip`;
  `tools/build-mini.js` = live-test bundle. `v1-backup/` = original v1, untouched.
- Git: public repo jonathan5150/road-trip-planner, `main`; notes/, dist/ git-ignored.

**Current state (v2.12.0)**
- Live-tested by injecting the bundle into Google Maps: schedule, saving, legs, bubbles,
  week charts and drive styles, round trips, autosave, notepad, on/off, resizable panel,
  other legs (bubbles, dashed/OSM lines, right-click menu), in-place switch + Back, Condensed.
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
- Leg switch = `history.pushState({index:n+1})` + synthetic popstate (Google re-routes, no
  reload); reload if Google doesn't rewrite the URL in 4 s. pickTrip prefers an exact sibling leg.
- Storage: `rtp.group.<id>` {name, legs[]}, `rtp.trip.<id>` per leg, `rtp.ui`,
  `rtp.defaults`, `rtp.off`, `shape:<coords>`. Only OSRM/Nominatim get stop coords/names.

**Next steps / open questions**
- Install for real and run the README's manual checklist (esp. in-place switch from the
  isolated world). Crowded bubbles don't auto-compact yet (Condensed is manual).
- Non-English Google ("Details" button) unsupported.

Last updated: 2026-12-16. v2.12.0: all legs on one map, in-place leg switching, Condensed,
picture A→D. v2.9.4 is pushed; 2.10–2.12 not yet.
