// Builds one self-contained script (CSS + tz-lookup + core + content script +
// a small chrome.* stand-in) for live-testing the extension in a browser that
// can't load extensions. Usage: node tools/build-bundle.js <out.js>
// Dev only; not part of the extension.
const fs = require("fs");
const path = require("path");
const ext = path.join(__dirname, "..", "road-trip-planner");
const read = (f) => fs.readFileSync(path.join(ext, f), "utf8");
const harness = fs.readFileSync(path.join(__dirname, "harness.js"), "utf8")
  .replace(/const get = async[^\n]*\n/, "const FILES = " + JSON.stringify({
    "content.css": read("content.css"),
    "lib/tz-lookup.js": read("lib/tz-lookup.js"),
    "core.js": read("core.js"),
    "content.js": read("content.js")
  }) + ";\n  const get = async (f) => FILES[f];\n");
fs.writeFileSync(process.argv[2], harness);
console.log("wrote", process.argv[2], harness.length, "chars");
