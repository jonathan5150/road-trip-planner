# Road Trip Planner for Google Maps

A Chrome extension for planning multi-day road trips on Google Maps. For every
stop it shows the drive time from the previous stop and your arrival day and
time in that stop's own time zone. It also tracks nights, a daily driving limit
and saved trips.

## Install (about a minute)

1. Keep this `road-trip-planner` folder somewhere permanent (e.g. Documents).
   Chrome runs it from here, so don't delete it afterwards.
2. In Chrome, open `chrome://extensions`.
3. Turn on **Developer mode** (top-right switch).
4. Click **Load unpacked** and pick this folder (the one with `manifest.json`).
5. Optional: click the puzzle-piece icon in the toolbar and pin
   **Road Trip Planner** so the "My road trips" button is always visible.
6. Open Google Maps and get driving directions with two or more stops.

**Updating:** after replacing files in this folder, go to `chrome://extensions`
and click the circular **reload** arrow on the Road Trip Planner card, then
refresh any open Google Maps tabs.

**Coming from version 1:** load version 2 from the same folder as before (or
use the reload arrow on the existing card), so Chrome keeps the same extension
and its storage. Your last start date, max driving and the nights you entered
per route then carry over the first time you open each route, along with your
panel position and bubble setting.

## Using it

**The panel** appears whenever Google Maps shows directions.
- **Moving and minimizing:** drag it by its blue header, minimize it with
  "–", and hide the map bubbles with "Bubbles: on/off". It remembers where
  you put it. Until you move it, it picks a corner that covers as little of
  the route as possible.
- **Start date / Leave at:** the day you set off, and the time you start
  driving each day (7:00 AM unless you change it).
- **Max driving per day:** optional. You drive that many hours from your
  leave time, sleep on the road, and continue the next day at your leave
  time. "No limit" just adds up the drive times.
- **Nights:** how many nights you stay at each stop. 0 means you carry on the
  same day.
- **✎ next to a stop:** gives that stop its own leave time (for example, a
  late start after a show). "Use default" clears it.
- **Times shown:** each stop shows "Arrive Tue, Jun 8 · 4:30 PM PDT" in that
  stop's local time, with daylight saving included. The totals show driving
  time, miles, nights and the trip's start → end dates.

**Bubbles** on the map, all the same compact design:
- **Stop bubbles** (above each pin): the stop's letter, name and a small week
  chart on one line, then an Arrive row (green) and a Leave row (dark green),
  with the word, weekday, date and time each in their own even column.
- **Drive bubbles** (on a dot halfway between two stops, e.g. "A→B"): the drive
  time, plus how many nights on the road if the daily limit splits the drive.
  They sit at the midpoint of a straight line between the stops, since Google
  doesn't share the road's shape: near the route, not always on it.
- **Week chart:** seven small bars, S M T W T F S underneath. Each bar is one
  day, midnight at the bottom and midnight at the top; the blue part is the
  time spent there. Arrive Tuesday noon and leave Wednesday noon: the top half
  of Tue and the bottom half of Wed are blue. A stay that runs into the next
  week shows one week at a time, fading between them every 2 seconds. The
  trip's first and last stops have no chart.
- **No overlaps:** when bubbles would cover each other, the higher one is
  lifted on a longer pointer line until it's clear.

They follow the map while you drag and zoom, and snap to the exact spot once
the map stops.

**Your settings stick to the stops, not the route text.** Add, remove,
reorder or rename stops and every stop keeps its nights and leave time. A
removed stop gets its settings back if you add it again. Reloading the page
restores everything. A route that shares no stops with the current trip
starts a fresh trip. The old one is kept, and going back to its route brings
it back.

**Saving trips**
- **Save trip:** asks for a name inside the panel. After that, every change
  (stops, route option, dates, nights) is saved to that trip automatically,
  and the panel shows "Saved as …".
- **Save as new trip:** copies the open saved trip (all of its legs) under a
  new name, and further changes go to the copy.
- **My trips** (panel dropdown): switches this tab to another saved trip.

**Legs: trips longer than one Google route.** Google Maps allows only about
10 stops per route, so a saved trip can have several legs, each its own
Google route: say Leg 1 out to your destination, Leg 2 the way back, or a leg
of day trips around one area.
- **Tabs** under the save bar show the trip's legs. Click one and Google Maps
  switches to that leg's route.
- **+ New leg** opens a new route from where the trip's last leg ends back to
  where the trip began. Change its stops in Google as you like; the route
  you build becomes the new leg.
- **Add to a trip as a leg…** (shown when the route on screen isn't saved)
  adds it to the end of one of your saved trips.
- **Start when Leg N ends** (on every leg after the first, on by default):
  the leg starts when the one before it ends: after the nights at its last
  stop, at your leave time, or straight away the same day if that stop has
  0 nights. Untick it to give the leg its own start date instead.
- **← →** move the leg on screen earlier or later in the trip, **Rename**
  names it ("Way back"), and **Remove leg** (click twice) takes it out of the
  trip. The route stays on screen, unsaved.
- Leave time and max driving per day apply to the whole trip.
- The totals show this leg's dates and the **whole trip's**, from the first
  leg's start to the last leg's end. A leg's dates need its drive times, so
  open each leg once after creating it.

**Toolbar button ("My road trips"):**
- lists your saved trips with their legs and dates;
- **Open** opens a trip in a new tab, on the leg you looked at last; click a
  leg's name to open that leg;
- **Rename** and **Delete** manage them (Delete removes all of a trip's legs,
  and asks first);
- **Export all** downloads a `.json` backup;
- **Import** opens a small page where you pick that file. Trips are merged:
  a trip already here is replaced only if the file's copy is newer. Files
  exported before legs existed still import (each trip becomes a one-leg trip).

## Where the drive times come from

When a route loads or changes, the planner briefly opens Google's **Details**
view for the selected route, reads each leg's time and distance, and goes
back. You may see the sidebar flicker for a moment. It waits if you're typing
in one of Google's boxes. It reads the times again when you pick a different
route or change route options (avoid tolls, etc.). Times it has already read
are saved with the trip, so reopening a trip doesn't need to open Details
again. "Re-read from Google" at the bottom of the panel reads them on demand.
Opening Details yourself also updates the panel.

If Google's page can't be read (for example after a Google redesign), the
panel falls back to an **OpenStreetMap (OSRM) estimate** and says so in a
warning at the bottom. Those estimates can be hours off on long trips.

## Permissions, and why

- **`storage`:** keeps your trips and settings in Chrome's local storage on
  this computer. `chrome.storage.session` (part of the same permission) holds
  which trip each open tab is showing, and is cleared when Chrome closes.
- **Runs on `google.com/maps` and `maps.google.com`:** that's where the panel
  and bubbles live. It is declared as a content script, which needs no extra
  permission prompt.
- **`router.project-osrm.org` and `nominatim.openstreetmap.org`:** used only
  for the fallback above. OSRM receives the stops' coordinates. Nominatim
  receives a stop's name, and only when Google's page gave no coordinates for
  it. Nothing else is ever sent: no trip names, dates, nights, or anything
  about you.

## Privacy

Everything stays in `chrome.storage.local` on your computer. The extension
never adds your data to Google's URLs and has no server of its own. The only
network requests are the optional OpenStreetMap fallback described above.
Export files are written only when you click Export.

## Manual test checklist

1. 3 stops (e.g. Seattle → Portland → Boise): bubbles above all pins, Google's
   leg times in the panel. Set a start date and 2 nights in Portland, and
   check the arrival dates and times.
2. Cross-country with a leg over 24 hours (e.g. San Diego → Chicago → Miami →
   Boston): the first leg shows "31 hr"-style times. Set max driving to 8
   hours and check that "+N nights on the road" appears and dates move.
3. Add a stop in the middle, give it a night, reorder it, remove it: the
   other stops keep their nights.
4. Reload the page: everything comes back (start date, leave time, nights).
5. Save the trip, close the tab, open it from the toolbar button: same
   settings. Rename it, export, delete, import the file: it's back.
6. On a saved trip, click **+ New leg**: Google shows a route back to the
   start, a second leg tab appears, and its dates start when Leg 1 ends.
   Change a night on Leg 1 and switch back: Leg 2's dates have moved.
7. Drag the map slowly, flick it, wheel-zoom, use the +/– buttons and
   double-click: bubbles stay on their pins (a brief fade during a big fast
   zoom is expected).
8. Pick a different route option in Google's list: leg times update.

## Known limitations

- Reading Details relies on Google's English "Details" button and on how
  Google lays out that view. If Google changes it, you'll get the labelled
  OpenStreetMap estimate until the extension is updated.
- Google rounds very long legs to whole hours, so the planner does too.
- Overnight stops on the road use the time zone of the approximate place
  where that day's driving ends (estimated along a straight line between the
  two stops).
- While you drag a pin or the route line itself, the bubbles hide until the
  map settles (that drag reshapes the route rather than moving the map). They
  also hide while you pan with the arrow keys or pinch-zoom, and come back
  when the map stops.
- After a quick flick, the map's coasting is estimated. If it is off, the
  bubbles correct themselves when the map stops (about a second).
