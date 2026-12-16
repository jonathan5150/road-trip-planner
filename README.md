# Road Trip Planner for Google Maps

A Chrome extension that adds a trip planner to Google Maps directions: arrival
and leave times at every stop (in each stop's own time zone), nights, a daily
driving limit, a week chart of your time at each stop, and saved trips made of
several legs, each one Google route.

- **The extension** is in [`road-trip-planner/`](road-trip-planner/); its
  [README](road-trip-planner/README.md) explains how to install and use it.
- **Install:** in Chrome open `chrome://extensions`, turn on Developer mode,
  click **Load unpacked** and pick the `road-trip-planner` folder.
- **Privacy:** trips are stored only in Chrome's local extension storage.
  Nothing is sent anywhere except an optional, labelled OpenStreetMap fallback
  (place names and coordinates only) when Google's drive times can't be read.

## Development

Plain JavaScript, Manifest V3, no build step.

```
npm install
npm test            # unit tests (Node's test runner + jsdom)
npm run package     # zips the extension to dist/
```

`tools/` holds helpers for testing the extension on a live Google Maps page;
`v1-backup/` is the original version 1.
