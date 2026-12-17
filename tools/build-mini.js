// Builds a minified, self-contained live-test bundle (for browsers where the
// extension can't be installed and nothing can be fetched from this machine).
// tz-lookup is replaced by a rough US-only stand-in to keep it small; the real
// library is covered by the unit tests. Dev only.
// Usage: node tools/build-mini.js <out.js> [content-only]
const fs = require("fs");
const path = require("path");
const { minify } = require("terser");
const ext = path.join(__dirname, "..", "road-trip-planner");
const read = (f) => fs.readFileSync(path.join(ext, f), "utf8");
(async () => {
  const shim = fs.readFileSync(path.join(__dirname, "harness.js"), "utf8")
    .split("const get = async")[0]
    .replace(/^[\s\S]*?const BASE[^\n]*\n/, "");
  const css = read("content.css").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, " ");
  const tzStub = `globalThis.tzlookup=function(a,o){if(a>31.3&&a<37&&o>-114.8&&o<-109.05)return"America/Phoenix";if(a>42&&a<44.6&&o>-117.05&&o<-111)return"America/Boise";if(o<-114.05||(o<-111&&a>44.6&&o<-116.9))return"America/Los_Angeles";if(o<-102)return"America/Denver";if(o<-87.5)return"America/Chicago";return"America/New_York"};`;
  const onlyContent = process.argv[3] === "content-only";
  const src = `(async()=>{${shim}
    if (window.__rtpShim) window.__rtpShim.runtime.id = undefined; window.__rtpShim = shim; window.__roadTripPlanner=false;
    document.querySelectorAll(".rtp-panel,.rtp-bubbles,.rtp-lines,.rtp-menu,#rtp-css").forEach(e=>e.remove());
    const st=document.createElement("style");st.id="rtp-css";st.textContent=${JSON.stringify(css)};document.head.appendChild(st);
    ${onlyContent ? "" : tzStub + read("core.js")}
    (function(chrome){${read("content.js")}})(shim);
    return "loaded";})()`;
  const out = (await minify(src, { compress: { passes: 2 }, mangle: true })).code;
  fs.writeFileSync(process.argv[2], out);
  console.log(out.length, "chars");
})();
