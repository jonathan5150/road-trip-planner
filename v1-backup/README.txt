ROAD TRIP PLANNER FOR GOOGLE MAPS
=================================

INSTALL (about 1 minute)
1. Unzip this folder somewhere you'll keep it (e.g. Documents). Chrome loads it
   from that folder, so don't delete it afterwards.
2. In Chrome, go to  chrome://extensions
3. Turn on "Developer mode" (switch in the top-right corner).
4. Click "Load unpacked" and choose the "road-trip-planner" folder
   (the one that contains manifest.json).
5. Open Google Maps and get directions with 2 or more stops.

USING IT
- A "Road trip planner" panel appears on the right whenever Google Maps is
  showing directions. Drag it by its blue header, or minimize it with "–".
- Each stop on the map gets a bubble showing the drive time from the previous
  stop, plus the arrival date once you've set a start date.
- Pick your start date, then type how many nights you're staying at each stop.
  Arrive/leave dates update instantly, along with the total trip length.
- "Max driving/day" (optional): if a leg is longer than this, the planner adds
  overnight stops on the road and pushes later dates back accordingly.
- "Bubbles: on/off" hides the map bubbles if they get in the way.
- Your start date and nights are saved per route, so they're still there if
  you come back to the same trip later.

GOOD TO KNOW
- Drive times and distances come straight from Google Maps. When you load or
  change a route, the planner quickly opens Google's "Details" view for the
  selected route, reads the time for each leg, and goes back to the route
  list. You may see the sidebar flicker for a moment; that's normal.
- It waits if you're typing in one of Google's boxes, so it won't interrupt you.
- If you pick a different route option or change settings like "avoid tolls",
  it re-reads the times. "Re-read from Google" at the bottom of the panel does
  it on demand, and opening Details yourself also updates the panel.
- For very long legs Google rounds to the hour (e.g. "33 hr"), so the planner
  shows the same.
- If Google's page can't be read (for example, after Google redesigns it), the
  panel falls back to an OpenStreetMap estimate and says so at the bottom.
  Those estimates can be noticeably off.
- Bubbles hide briefly while you drag or zoom the map, then pop back into place.
