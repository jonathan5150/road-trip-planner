// Serves the extension folder on http://127.0.0.1:8765 so a test harness can
// load the real files into a live Google Maps tab (see tools/harness.js).
// Dev only; not part of the extension.
const http = require("http");
const fs = require("fs");
const path = require("path");
const ROOT = path.join(__dirname, "..");
const PORT = +process.env.PORT || 8765;
http.createServer((req, res) => {
  const headers = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Private-Network": "true",
    "Access-Control-Allow-Headers": "*",
    "Cache-Control": "no-store"
  };
  if (req.method === "OPTIONS") { res.writeHead(204, headers); return res.end(); }
  const rel = decodeURIComponent(new URL(req.url, "http://x").pathname).replace(/^\/+/, "");
  const file = path.join(ROOT, rel);
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404, headers); return res.end("not found");
  }
  const type = { ".js": "text/javascript", ".css": "text/css", ".html": "text/html", ".json": "application/json" }[path.extname(file)] || "application/octet-stream";
  res.writeHead(200, Object.assign({ "Content-Type": type + "; charset=utf-8" }, headers));
  fs.createReadStream(file).pipe(res);
}).listen(PORT, "127.0.0.1", () => console.log("serving " + ROOT + " on http://127.0.0.1:" + PORT));
