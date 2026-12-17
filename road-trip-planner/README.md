# Road Trip Planner for Google Maps

A Chrome extension for planning multi-day road trips on Google Maps. For every
stop it shows the drive time from the previous stop and your arrival day and
time in that stop's own time zone. It also tracks nights, notes and saved
trips.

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
and its storage. Your last start date and the nights you entered
per route then carry over the first time you open each route, along with your
panel position and bubble setting.

## Using it

**The panel** appears whenever Google Maps shows directions.
- **Moving and minimizing:** drag it by its blue header, minimize it with
  "–", hide the map bubbles with "Bubbles: on/off", shrink them with
  "Condensed" (see Bubbles), and turn automatic saving on or off with
  "Autosave" (see Saving trips). Drag any edge or
  corner to resize it (the list scrolls inside if it's short); double-click
  an edge to get the normal size back. It remembers where you put it and
  how big you made it. Until you move it, it picks a corner that covers as little of
  the route as possible.
- **Start date / Default leave time:** the day you set off, and the time you
  start driving each day (7:00 AM unless you change it). Type the date, or click the
  calendar icon: flipping through months doesn't change anything, only
  clicking a day does.
- **Nights:** how many nights you stay at each stop. 0 means you carry on the
  same day.
- **✎ next to a stop:** gives that stop its own leave time (for example, a
  late start after a show). "Use default" clears it.
- **Times shown:** each stop shows "Arrive Tue, Jun 8 · 4:30 PM PDT" in that
  stop's local time, with daylight saving included. The totals show driving
  time, miles, nights and the trip's start → end dates.

**Bubbles** on the map:
- **Stop bubbles** (one per stop): on the left, the stop's letter and name
  over an Arrive row (green) and a Leave row (dark green), with the word,
  weekday, date and time each in their own even column, and under them the
  drive on to the next stop ("B→C 6 hr 47 min"); on the right, a week chart.
  Names are short, with the state's abbreviation: a street address shows as
  its town ("775 N 1st St, Breese, IL" → "Breese, IL"); a named place keeps
  its name ("Glacier National Park, MT"). Hover the name for the full one.
- **Round trips:** when the route ends where it began (even if the trip has
  another leg after it), the first and last stops share one bubble: the start on top (leave time, first drive, chart)
  and the end below a thin line (arrival and chart, no leave row). Click
  either half for that stop's notes.
- **Placement:** stop bubbles prefer one side of the route (above for a
  mostly east–west trip, left for north–south) and move to another side, or
  further out on a longer line, when that's crowded. Bubbles never overlap,
  no pointer line crosses another bubble, and they keep off the pins, the
  route line where they can, the panel and Google's side panel.
- **Pointer lines** run from each bubble right to its stop's pin.
- **Week chart:** seven small bars, S M T W T F S underneath. Each bar is one
  day, midnight at the bottom and midnight at the top; the blue part is the
  time spent there; gray is driving (or gold, or a little road, if you pick
  one in settings): the drive in on the arrival day and the whole drive on,
  until you get there (a late drive adds the next day). Arrive Tuesday noon and leave
  Wednesday noon: the top half of Tue and the bottom half of Wed are blue,
  with gray below and above them for the drives, and the other five days are
  faded. A stay or drive that goes past Saturday midnight shows the full
  week, a thin line, then just the following days (Sunday on, up to a week
  of them).
- **Notes:** click a bubble and it opens into a small notepad for that stop
  (click its drive row instead for notes on that drive) (where you're staying, plans, reminders).
  Each part (a stop's name and times, and its drive row) lights up gray under
  the mouse to show it has its own notes. Notes save as you type,
  belong to the trip (saved, copied, exported and imported with it) and
  stay with their stop when you change the route. A stop or drive row with
  notes shows a small ✎; hover it to read them. Close with Done, ×, Esc or a click
  elsewhere. Scrolling over a bubble still zooms the map.

- **Condensed: on/off** (panel header): every bubble shrinks to its letter,
  its place ("Stockton, IL") and the whole days you spend there, counted
  midnight to midnight in that place's time zone: arrive Friday at noon and
  leave Sunday morning, and Saturday is 1 day. Where you have no whole day
  (a one-night stop, the trip's start and end) the days are left blank.
  Click a condensed bubble for its notes as usual.

They follow the map while you drag and zoom, and snap to the exact spot once
the map stops.

**Your settings stick to the stops, not the route text.** Add, remove,
reorder or rename stops and every stop keeps its nights and leave time. A
removed stop gets its settings back if you add it again. Swap a stop for a
different place (type over "Portland" with "Salem") and the new place takes
over the old one's nights and leave time. Reloading the page
restores everything. A route that shares no stops with the current trip
starts a fresh trip. The old one is kept, and going back to its route brings
it back.

**Saving trips**
- **Save trip:** asks for a name inside the panel. After that, every change
  (stops, route option, dates, nights) is saved to that trip automatically,
  and the panel shows "Saved as …".
- **Autosave: on/off** (panel header, on by default): turn it off to save
  only when you choose. Your changes (dates, nights, leave times, notes,
  stops) then stay on screen with "unsaved changes" and a **Save changes**
  button; nothing is written until you click it. Turning Autosave back on
  saves what's waiting. Closing the tab with unsaved changes asks first;
  opening another trip or route drops them.
- **Save as new trip:** copies the open saved trip (all of its legs) under a
  new name, and further changes go to the copy.
- **My trips** (panel dropdown): switches this tab to another saved trip.

**Legs: trips longer than one Google route.** Google Maps allows only about
10 stops per route, so a saved trip can have several legs, each its own
Google route: say Leg 1 out to your destination, Leg 2 the way back, or a leg
of day trips around one area.
- **Tabs** under the save bar show the trip's legs. Click one and Google Maps
  switches to that leg's route in place, without reloading the page (if
  Google doesn't take it up within a few seconds, the page loads it instead).
  Right-click a tab to open that leg in a new tab. The browser's Back button
  goes back through the legs you've looked at.
- **All legs on one map:** the legs you aren't looking at are drawn too,
  with their own bubbles ("2B" is Leg 2's stop B) on small blue-ringed dots,
  joined by dashed lines (or by the roads themselves: settings page, "The
  roads, from OpenStreetMap"). Google only draws the leg on screen.
  Click another leg's bubble to switch to that leg; right-click it to open
  that leg in a new tab. Where two legs meet at one place, it gets one
  bubble. The settings page can also hide the other legs.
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
- The default leave time applies to the whole trip.
- The totals show this leg's dates and the **whole trip's**, from the first
  leg's start to the last leg's end. A leg's dates need its drive times, so
  open each leg once after creating it.

**Toolbar button ("My road trips"):**
- lists your saved trips with their legs and dates;
- **Open** opens a trip in a new tab, on the leg you looked at last; click a
  leg's name to open that leg;
- **Rename** and **Delete** manage them (Delete removes all of a trip's legs,
  and asks first);
- **On/Off switch** (top right): turns the planner on or off on Google Maps
  right away; the icon shows "OFF" while it's off;
- **⚙ Settings · export & import** opens the settings page.

**Settings page** (the toolbar button's ⚙, or right-click the extension icon →
Options):
- **On/off:** switch the planner off and the panel and bubbles disappear from
  every Google Maps tab at once; switch it on and they're back. Nothing is
  deleted: trips, dates, nights and notes stay as they were.
- **Your trips:** each saved trip has three buttons:
  - **Open** opens it on Google Maps in a new tab (as the toolbar menu's Open does);
  - **Link** shows a plain Google Maps directions link to copy or share: one
    for the whole trip when all its places fit in one Google route (10
    places), plus one per leg. Links have the places only, not your dates,
    nights or notes;
  - **Picture** saves a PNG: the trip's stop bubbles (as on the map, with
    their week charts) in a long column, each with its notes beside it, read
    top to bottom A, B, C, D (a round trip's start and end are separate).

  Tick the trips you want (all by default) and **Export** downloads them as a
  `.json` file, with their legs, dates, nights and notes.
- **Import trips:** drop an exported file on the page or choose it. Trips are
  merged: a trip already here is replaced only if the file's copy is newer,
  and nothing is deleted. Files exported before legs existed still import
  (each trip becomes a one-leg trip). Imported trips are marked **Imported**
  in the list; open them from there or from the toolbar menu.
- **Map:** turn the bubbles on or off, choose how driving looks in the week
  charts (**Gray**, the default; **Gold**; **Black road, gold dashes**;
  **Gray road, gold dashes**; or either road **(moving)**, its dashes rolling
  top to bottom as if you were driving; the map changes right away), how a
  saved trip's other legs show (**Dashed lines**, the default; **The roads,
  from OpenStreetMap**; or **Don't show them**), and reset the panel's
  position and size.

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
  for the fallback above, and by OSRM for the other legs' roads if you pick
  "The roads, from OpenStreetMap" in settings (once per leg; the road is
  kept). OSRM receives the stops' coordinates. Nominatim
  receives a stop's name, and only when Google's page gave no coordinates for
  it. Nothing else is ever sent: no trip names, dates, nights, or anything
  about you.

## Privacy

Everything stays in `chrome.storage.local` on your computer. The extension
never adds your data to Google's URLs and has no server of its own. The only
network requests are the optional OpenStreetMap fallback and road shapes
described above, which send only the stops' map coordinates.
Export files are written only when you click Export.

To keep bubbles off the road, the planner looks at the map picture Google
has already drawn in your tab and finds the route line in it. That
happens inside the page; the picture is never saved or sent anywhere.

## Manual test checklist

1. 3 stops (e.g. Seattle → Portland → Boise): stop bubbles above the pins,
   each with its drive on to the next stop (A→B, B→C), Google's leg times in
   the panel. Pick a start date with the calendar (flip a month
   first: the date mustn't change until you click a day) and 2 nights in
   Portland, and check the arrival dates and times.
2. Cross-country with a leg over 24 hours (e.g. San Diego → Chicago → Miami →
   Boston): the first leg shows "31 hr"-style times, and the first and last
   stops' charts show drive time at leaving and arriving.
3. Round trip (Breese → Stockton → Badlands → Breese): one Breese bubble,
   start on top, end below a line with no Leave row. Every chart shows the
   drives (gray) on the arrival and leave days. In settings, pick each
   drive style in turn: the charts change at once; the (moving) roads' dashes
   roll downward.
4. Turn Autosave off, change a night: "unsaved changes" and Save changes
   appear; reload and the change is gone. Change it again, click Save
   changes, reload: it's kept.
5. Add a stop in the middle, give it a night, reorder it, remove it: the
   other stops keep their nights. Change a stop to a different place (type
   over Portland with Salem): the new place gets Portland's nights.
6. Reload the page: everything comes back (start date, leave time, nights).
7. Save the trip, close the tab, open it from the toolbar button: same
   settings. Rename it, export, delete, import the file: it's back. Click Open
   next to it on the settings page, and in the toolbar menu: each opens it
   on Google Maps.
   Click Link: the link opens the same route on Google Maps. Click Picture:
   a PNG downloads with every stop and its notes.
8. On a saved trip, click **+ New leg**: Google shows a route back to the
   start, a second leg tab appears, and its dates start when Leg 1 ends.
   Change a night on Leg 1 and switch back: Leg 2's dates have moved.
   Leg 2's bubbles ("2A"…) and a dashed line show while you're on Leg 1:
   click one and the map switches to Leg 2 without reloading; press Back
   (a few times) and you're on Leg 1 again, each leg with its own stops.
   Right-click a leg tab or another leg's bubble: "Open … in a new tab".
   In settings pick "The roads, from OpenStreetMap": the dashed lines turn
   into roads that stay on the map's roads as you zoom. Turn Condensed on:
   names and whole days only (blank for one-night stops).
9. Drag the map slowly, flick it, wheel-zoom, use the +/– buttons and
   double-click: bubbles stay on their pins (a brief fade during a big fast
   zoom is expected).
10. Pick a different route option in Google's list: leg times update in the
   panel and in the bubbles' drive rows.
11. North–south trip (e.g. Seattle → Sacramento → Los Angeles): stop bubbles
   on the left; no pointer line crosses a bubble.
12. Click a bubble, write a note, click Done: ✎ appears. Click a drive row
    (A→B): it opens that drive's notes instead. Save the trip, reload:
    the note is back. Export it from the settings page, delete the trip,
    import the file: the note is back again.
13. Drag the panel's left edge, bottom edge and bottom-right corner: it
    resizes and the list scrolls when short. Reload: same size. Double-click
    an edge: normal size.
14. Turn the planner off with the toolbar popup's switch: the panel and
    bubbles vanish and the icon shows OFF. Turn it on: the same trip, dates
    and notes come back.

## Known limitations

- Reading Details relies on Google's English "Details" button and on how
  Google lays out that view. If Google changes it, you'll get the labelled
  OpenStreetMap estimate until the extension is updated.
- Google rounds very long legs to whole hours, so the planner does too.
- While you drag a pin or the route line itself, the bubbles hide until the
  map settles (that drag reshapes the route rather than moving the map). They
  also hide while you pan with the arrow keys or pinch-zoom, and come back
  when the map stops.
- After a quick flick, the map's coasting is estimated. If it is off, the
  bubbles correct themselves when the map stops (about a second).
- The route line is found by looking for Google's violet-blue color. If
  Google changes it, bubbles keep off a straight line between the stops
  instead of the real road.
- Bubbles don't know about Google's own labels on the map (like its "38 hr"
  route box), so one can sit on top of those.
- Starting a map drag on top of a bubble doesn't move the map (the bubble
  takes the click); start the drag beside it.
