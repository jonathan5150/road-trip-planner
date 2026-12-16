// Shared test helpers.
const path = require("path");
const core = require(path.join(__dirname, "..", "road-trip-planner", "core.js"));
const tzlookup = require(path.join(__dirname, "..", "road-trip-planner", "lib", "tz-lookup.js"));

// Real stops (place IDs and coordinates as they appear in Google's URLs).
const P = {
  seattle: { name: "Seattle, Washington", placeId: "0x5490102c93e83355:0x102565466944d59a", lat: 47.6061389, lng: -122.3328481 },
  denver: { name: "Denver, Colorado", placeId: "0x876b80aa231f17cf:0x118ef4f8278a36d6", lat: 39.7392358, lng: -104.990251 },
  chicago: { name: "Chicago, Illinois", placeId: "0x880e2c3cd0f4cbed:0xafe0a6ad09c0c000", lat: 41.88325, lng: -87.6323879 },
  newyork: { name: "New York", placeId: "0x89c24fa5d33f083b:0xc80b8f06e177fe62", lat: 40.7127753, lng: -74.0059728 },
  portland: { name: "Portland, Oregon", placeId: "0x54950b0b7da97427:0x1c36b9e6f6d18591", lat: 45.515232, lng: -122.6783853 },
  boise: { name: "Boise, Idaho", placeId: "0x54aef172e947b49d:0x9c4b5a8e7d3f0c11", lat: 43.6150186, lng: -116.2023137 },
  phoenix: { name: "Phoenix, Arizona", placeId: "0x872b12ed50a179cb:0x8c69c7f8354a1bac", lat: 33.4483771, lng: -112.0740373 },
  miami: { name: "Miami, Florida", placeId: "0x88d9b0a20ec8c111:0xff96f271ddad4f65", lat: 25.7616798, lng: -80.1917902 },
  atlanta: { name: "Atlanta, Georgia", placeId: "0x88f5045d6993098d:0x66fede2f990b630b", lat: 33.7489954, lng: -84.3879824 }
};
const stop = (k, extra) => Object.assign({}, P[k], extra || {});

// Builds a /maps/dir/ URL the way Google does.
function dirUrl(stops, opts) {
  const o = opts || {};
  const names = stops.map((s) => encodeURIComponent(s.name).replace(/%20/g, "+").replace(/%2C/g, ","));
  const entries = stops.map((s) => {
    if (!s.placeId && s.lat == null) return "!1m0";
    let inner = "";
    let count = 0;
    if (s.placeId) { inner += "!1m1!1s" + s.placeId; count += 2; }
    if (s.lat != null) { inner += "!2m2!1d" + s.lng + "!2d" + s.lat; count += 3; }
    return "!1m" + count + inner;
  });
  const body = entries.join("") + (o.options || "");
  const nTok = body.split("!").filter(Boolean).length;
  const view = o.viewFlags === undefined ? "!3m1!4b1" : o.viewFlags;
  const data = view + "!4m" + (nTok + 1) + "!4m" + nTok + body;
  const at = o.view || "@40,-100,4z";
  return "https://www.google.com/maps/dir/" + names.join("/") + "/" + at + "/data=" + data + (o.am ? "/am=t" : "") + "?entry=ttu";
}

module.exports = { core, tzlookup, P, stop, dirUrl };
