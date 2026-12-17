// Settings page: export the trips you pick, import trips from a file, and a
// couple of map settings. Everything stays in chrome.storage.local.

const C = globalThis.RTPCore;
const TRIP = "rtp.trip.";   // one Google route (a leg)
const GROUP = "rtp.group."; // a saved trip: its name and legs
const UI = "rtp.ui";        // { pos, size, collapsed, bubblesOff, autosaveOff, condensed, driveStyle, otherLegs }

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

async function loadAll() {
  const all = await chrome.storage.local.get(null);
  const pick = (pre, ok) => Object.keys(all).filter((k) => k.startsWith(pre)).map((k) => all[k]).filter(ok);
  return {
    trips: pick(TRIP, (t) => t && t.id && t.order),
    groups: pick(GROUP, (g) => g && g.id && Array.isArray(g.legs))
  };
}

// Saved trips, newest first, after tidying loose ends (see core.repairGroups).
async function savedTrips() {
  const { trips, groups } = await loadAll();
  const fix = C.repairGroups(trips, groups);
  const out = {};
  for (const g of fix.groups) out[GROUP + g.id] = g;
  for (const r of fix.records) out[TRIP + r.id] = r;
  if (Object.keys(out).length) await chrome.storage.local.set(out);
  if (fix.removeGroups.length) await chrome.storage.local.remove(fix.removeGroups.map((id) => GROUP + id));
  const recById = {};
  for (const t of trips) recById[t.id] = t;
  for (const r of fix.records) recById[r.id] = r;
  const byId = new Map(groups.map((g) => [g.id, g]));
  for (const g of fix.groups) byId.set(g.id, g);
  for (const id of fix.removeGroups) byId.delete(id);
  const live = [...byId.values()].filter((g) => g.legs.length);
  const lastChange = (g) => Math.max(g.updatedAt || 0, ...g.legs.map((id) => (recById[id] && recById[id].updatedAt) || 0));
  live.sort((a, b) => lastChange(b) - lastChange(a));
  return { groups: live, recById };
}

function say(text, isError) {
  const m = $("msg");
  m.textContent = text;
  m.classList.toggle("error", !!isError);
  m.hidden = !text;
  if (text) m.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

// Notes on the stops and drives of a leg's current route.
function countNotes(r) {
  if (!r || !r.order) return 0;
  let n = r.order.filter((id) => r.stops[id] && r.stops[id].note).length;
  for (let i = 1; i < r.order.length; i++) if ((r.driveNotes || {})[r.order[i - 1] + ">" + r.order[i]]) n++;
  return n;
}

let current = { groups: [], recById: {} };
let justImported = new Set(); // trips the last import added or updated (marked "Imported")
const unchecked = new Set(); // trips you un-ticked (kept across re-renders)

async function render() {
  current = await savedTrips();
  const { groups, recById } = current;
  $("empty").hidden = groups.length > 0;
  $("list").innerHTML = groups.map((g) => {
    const sum = C.groupSummary(g, recById);
    const stops = sum.legs.length === 1 ? C.stopsLine(sum.legs[0].stops) : plural(sum.legs.length, "leg");
    const notes = g.legs.reduce((n, id) => n + countNotes(recById[id]), 0);
    const dates = sum.startDate && sum.endDate
      ? `<div class="t-dates">${esc(C.fmtDateStr(sum.startDate))} → ${esc(C.fmtDateStr(sum.endDate, true))} · ${plural(sum.days, "day")}</div>`
      : `<div class="t-dates none">No dates yet</div>`;
    return `<li><label>
      <input type="checkbox" data-id="${esc(g.id)}"${unchecked.has(g.id) ? "" : " checked"}>
      <span><span class="t-name">${esc(g.name || "Untitled trip")}</span>${justImported.has(g.id) ? ` <span class="t-new">Imported</span>` : ""}
        <div class="t-sub">${esc(stops)}${notes ? ` · ${plural(notes, "note")}` : ""}</div>
        ${dates}</span>
    </label><div class="t-btns">
      <button class="t-open" data-open="${esc(g.id)}" title="Open this trip on Google Maps in a new tab">Open</button>
      <button data-link="${esc(g.id)}" title="Get a Google Maps link for this trip">Link</button>
      <button data-pic="${esc(g.id)}" title="Save a picture of this trip's stops and notes (PNG)">Picture</button>
    </div><div class="t-linkbox" hidden></div></li>`;
  }).join("");
  syncSelection();
}

function syncSelection() {
  const boxes = [...$("list").querySelectorAll("input[type=checkbox]")];
  const n = boxes.filter((b) => b.checked).length;
  $("all").checked = boxes.length > 0 && n === boxes.length;
  $("all").indeterminate = n > 0 && n < boxes.length;
  $("all").disabled = !boxes.length;
  $("count").textContent = boxes.length ? `${n} of ${boxes.length} selected` : "";
  $("export").disabled = !n;
}

// ---- Link: the trip as a plain Google Maps directions link ----
// One link for the whole trip when its places fit in one Google route
// (10 places), else one per leg. Links carry the places only.
function toggleLinks(btn) {
  const li = btn.closest("li"), box = li.querySelector(".t-linkbox");
  if (!box.hidden) { box.hidden = true; return; }
  const g = current.groups.find((x) => x.id === btn.dataset.link);
  const recs = g ? g.legs.map((id) => current.recById[id]).filter(Boolean) : [];
  if (!recs.length) { say("That trip has no legs.", true); return; }
  const links = C.tripLinks(recs);
  const row = (label, url) => `<div class="t-link"><span class="t-link-l">${esc(label)}</span>
    <input readonly value="${esc(url)}" aria-label="${esc(label)} link"><button data-copy="${esc(url)}">Copy</button>
    <a href="${esc(url)}" target="_blank" rel="noopener">Open</a></div>`;
  let html = "";
  if (links.whole) html += row(recs.length > 1 ? `Whole trip (${plural(links.places, "place")})` : "Trip", links.whole);
  else html += `<p class="t-link-note">This trip has ${links.places} places; Google Maps takes ${C.GOOGLE_MAX_PLACES} in one route, so here's a link for each leg.</p>`;
  if (recs.length > 1) for (const l of links.legs) html += row(l.name, l.url);
  html += `<p class="t-link-note">The link has the places only: dates, nights and notes stay with the extension (export the trip to share those).</p>`;
  box.innerHTML = html;
  box.hidden = false;
  box.querySelector("input").select();
}

// ---- Picture: the trip's stop bubbles in a long PNG, notes on the right ----
const LOCAL_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
// The schedule of every leg, as the map works it out (saved drive times).
function tripSchedules(recs) {
  const parts = recs.map((rec) => ({
    stops: rec.order.map((id) => {
      const r = rec.stops[id] || {};
      return { lat: typeof r.lat === "number" ? r.lat : null, lng: typeof r.lng === "number" ? r.lng : null, nights: r.nights, leave: r.leave };
    }),
    legs: rec.legs && rec.legs.length === rec.order.length - 1 ? rec.legs : null,
    start: rec.start, leave: rec.leave, maxHours: 0, follow: !!rec.follow
  }));
  if (parts.length) parts[0].follow = false;
  return C.chainSchedules(parts, { tzOf: globalThis.tzlookup, fallbackTz: LOCAL_TZ });
}
function driveClass(v) {
  const m = /^(gold|asphalt|gray-road|concrete)/.exec(v || "");
  return m ? " rtp-drive-" + (m[1] === "concrete" ? "gray-road" : m[1]) : "";
}
function pictureHtml(g, recs, driveStyle) {
  const sch = tripSchedules(recs);
  // Dates from the schedule: leaving the first stop to reaching the last one.
  const s0 = sch[0], sN = sch[sch.length - 1];
  const t0 = s0 && s0.dated ? s0.depart[0] : null, tN = sN && sN.dated ? sN.arrive[sN.arrive.length - 1] : null;
  let dates = "No dates yet";
  if (t0 != null && tN != null) {
    const d0 = C.dateIn(t0, s0.tz[0]), dN = C.dateIn(tN, sN.tz[sN.tz.length - 1]);
    dates = `${C.fmtDateStr(d0)} → ${C.fmtDateStr(dN, true)} · ${plural(C.daysBetween(d0, dN) + 1, "day")}`;
  }
  let html = `<div class="x-pic rtp-bubbles${driveClass(driveStyle)}"><div class="x-title">${esc(g.name || "Untitled trip")}</div><div class="x-sub">${esc(dates)}</div>`;
  let carried = []; // notes of a leg's last stop, shown with the next leg's first stop (the same place)
  recs.forEach((rec, k) => {
    const s = sch[k], last = rec.order.length - 1;
    if (last < 0) return;
    if (recs.length > 1) html += `<div class="x-leg">${esc(C.legLabel(rec, k))}</div>`;
    const next = recs[k + 1];
    const nextFollows = !!(next && next.follow);
    let prevArrive = null;
    if (k > 0 && s.follows && !s.blocked) { const p = sch[k - 1]; prevArrive = p.arrive[p.arrive.length - 1]; }
    const have = s.dated && s.arrive[last] != null;
    const stopOf = (i) => rec.stops[rec.order[i]] || {};
    const round = last >= 2 && C.samePlace(stopOf(0), stopOf(last));
    // The next leg starts where this one ends: its first stop shows the whole stay.
    const skipLast = nextFollows && !round && next.order.length && C.samePlace(stopOf(last), next.stops[next.order[0]] || {});
    const legSecs = rec.legs && rec.legs.length === last ? rec.legs : null;
    const driveNote = (i) => (rec.driveNotes || {})[rec.order[i] + ">" + rec.order[i + 1]] || "";
    const icon = (n) => (n ? `<span class="rtp-b-noteic">✎</span>` : "");
    const section = (i, o) => {
      let rows = "", items = [];
      const hasLeave = !o.noLeave && (i < last || s.nights[i] > 0 || nextFollows);
      if (have) {
        const arr = i === 0 ? prevArrive : s.arrive[i];
        if (arr != null) rows += C.whenRowHtml("Arrive", arr, s.tz[i], "rtp-b-arr");
        if (hasLeave) rows += C.whenRowHtml("Leave", s.depart[i], s.tz[i], "rtp-b-lv");
        items = C.stopChartItems(s, i, { prevArrive, hasLeave: i < last || s.nights[i] > 0 || nextFollows, tripStart: i === 0 && prevArrive == null, tripEnd: i === last && (!nextFollows || round) });
      }
      const chart = items.length ? C.weekChartHtml(items, s.tz[i]) : "";
      let drv = "";
      if (i < last) drv = `<div class="rtp-b-drv"><span class="rtp-b-letter rtp-b-route">${C.letter(i)}→${C.letter(i + 1)}</span><span class="rtp-b-dur">${legSecs ? C.fmtDur(legSecs[i].seconds) : "…"}</span>${icon(driveNote(i))}</div>`;
      return `<div class="rtp-b-stopcard${o.cls || ""}"><div class="rtp-b-left"><div class="rtp-b-stoppart"><div class="rtp-b-main"><span class="rtp-b-letter">${C.letter(i)}</span><span class="rtp-b-name">${esc(C.placeLabel(stopOf(i).name || ""))}</span>${icon(stopOf(i).note || (i === 0 && carried.length))}</div>
        ${rows ? `<div class="rtp-b-rows">${rows}</div>` : ""}</div>${drv}</div>${chart}</div>`;
    };
    const note = (label, text) => (text && String(text).trim() ? `<div class="x-note"><b>${esc(label)}</b>${esc(String(text).trim())}</div>` : "");
    const stopNote = (i) => note(`${C.letter(i)} · ${C.placeLabel(stopOf(i).name || "")}`, stopOf(i).note);
    // One bubble per stop, A, B, C… top to bottom (a round trip's start and
    // end are separate here; the end has no Leave row).
    rec.order.forEach((id, i) => {
      if (skipLast && i === last) { const n = stopNote(i); carried = n ? [n] : []; return; }
      const inner = section(i, { noLeave: round && i === last });
      let notes = (i === 0 ? carried.join("") : "") + stopNote(i);
      if (i < last) notes += note(`${C.letter(i)}→${C.letter(i + 1)} drive`, driveNote(i));
      if (i === 0) carried = [];
      html += `<div class="x-row"><div class="rtp-bubble rtp-stop-b"><div class="rtp-b-box"><div class="rtp-b-card">${inner}</div></div></div><div class="x-notes">${notes}</div></div>`;
    });
  });
  return html + `<div class="x-foot">Road Trip Planner for Google Maps</div></div>`;
}
const PICTURE_CSS = `
.x-pic{width:max-content;min-width:560px;padding:18px 20px 12px;background:#f1f3f4;color:#202124;font:13px/1.35 "Google Sans",Roboto,Arial,sans-serif}
.x-pic.rtp-bubbles{position:static;inset:auto;pointer-events:auto;z-index:auto}
.x-title{font-size:19px;font-weight:700}
.x-sub{color:#5f6368;font-size:12px;margin:2px 0 12px}
.x-leg{font-weight:700;font-size:13px;color:#1a73e8;margin:16px 0 8px}
.x-row{display:flex;gap:14px;align-items:flex-start;margin:0 0 12px}
.x-pic .rtp-bubble{position:static;will-change:auto;flex:none}
.x-pic .rtp-b-box{position:static;cursor:default;transition:none}
.x-pic .rtp-b-box::after{display:none}
.x-notes{width:320px;display:flex;flex-direction:column;gap:6px}
.x-note{background:#fff8c5;border-radius:8px;box-shadow:0 1px 4px rgba(0,0,0,.2);padding:6px 9px;font-size:12px;white-space:pre-wrap;overflow-wrap:anywhere}
.x-note b{display:block;font-size:11px;color:#5c4400;margin-bottom:2px}
.x-foot{color:#80868b;font-size:10px;margin-top:6px}
`;
let bubbleCss = null;
async function savePicture(btn) {
  const g = current.groups.find((x) => x.id === btn.dataset.pic);
  const recs = g ? g.legs.map((id) => current.recById[id]).filter(Boolean) : [];
  if (!recs.length) return say("That trip has no legs.", true);
  btn.disabled = true;
  try {
    if (bubbleCss == null) bubbleCss = await (await fetch(chrome.runtime.getURL("content.css"))).text();
    const css = bubbleCss + PICTURE_CSS;
    // Lay it out here (with the same styles) to measure it, then draw it.
    const host = document.createElement("div");
    host.style.cssText = "position:absolute;left:-100000px;top:0";
    host.innerHTML = `<style>${css}</style>` + pictureHtml(g, recs, (await getUi()).driveStyle);
    document.body.appendChild(host);
    await document.fonts.ready;
    const node = host.querySelector(".x-pic");
    const w = Math.ceil(node.offsetWidth), h = Math.ceil(node.offsetHeight);
    const xhtml = new XMLSerializer().serializeToString(node);
    host.remove();
    const xmlCss = css.replace(/&/g, "&amp;").replace(/</g, "&lt;");
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><foreignObject x="0" y="0" width="${w}" height="${h}">` +
      `<div xmlns="http://www.w3.org/1999/xhtml"><style>${xmlCss}</style>${xhtml}</div></foreignObject></svg>`;
    const img = new Image();
    img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
    await img.decode();
    const scale = h * 2 <= 32000 ? 2 : 1; // canvases can't be taller than ~32k px
    const canvas = document.createElement("canvas");
    canvas.width = w * scale;
    canvas.height = h * scale;
    const ctx = canvas.getContext("2d");
    ctx.scale(scale, scale);
    ctx.drawImage(img, 0, 0);
    const blob = await new Promise((res) => canvas.toBlob(res, "image/png"));
    if (!blob) throw new Error("the picture couldn't be made");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `road-trip-${(g.name || "trip").replace(/[^\w\- ]+/g, "").trim().replace(/\s+/g, "-").slice(0, 40) || "trip"}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    say(`Saved a picture of “${g.name || "Untitled trip"}”.`);
  } catch (err) {
    say("Couldn't make the picture: " + (err.message || err), true);
  } finally { btn.disabled = false; }
}

// Open a trip on Google Maps (the leg you looked at last), like the toolbar popup.
$("list").addEventListener("click", async (e) => {
  const lk = e.target.closest("button[data-link]");
  if (lk) return toggleLinks(lk);
  const cp = e.target.closest("button[data-copy]");
  if (cp) {
    try { await navigator.clipboard.writeText(cp.dataset.copy); say("Link copied."); }
    catch { say("Couldn't copy: select the link and copy it yourself.", true); }
    return;
  }
  const pic = e.target.closest("button[data-pic]");
  if (pic) return savePicture(pic);
  const b = e.target.closest("button[data-open]");
  if (!b) return;
  try {
    const g = current.groups.find((x) => x.id === b.dataset.open);
    if (!g || !g.legs.length) throw new Error("That trip has no legs.");
    const leg = g.legs.includes(g.active) ? g.active : g.legs[0];
    const r = await chrome.runtime.sendMessage({ type: "openTrip", tripId: leg });
    if (!r || !r.ok) throw new Error((r && r.error) || "Couldn't open it");
  } catch (err) { say("Couldn't open it: " + (err.message || err), true); }
});

$("list").addEventListener("change", (e) => {
  const b = e.target;
  if (!b.dataset.id) return;
  if (b.checked) unchecked.delete(b.dataset.id); else unchecked.add(b.dataset.id);
  syncSelection();
});
$("all").addEventListener("change", (e) => {
  for (const b of $("list").querySelectorAll("input[type=checkbox]")) {
    b.checked = e.target.checked;
    if (b.checked) unchecked.delete(b.dataset.id); else unchecked.add(b.dataset.id);
  }
  syncSelection();
});

$("export").addEventListener("click", () => {
  const ids = new Set([...$("list").querySelectorAll("input[type=checkbox]:checked")].map((b) => b.dataset.id));
  const groups = current.groups.filter((g) => ids.has(g.id));
  if (!groups.length) return;
  const legs = [];
  for (const g of groups) for (const id of g.legs) if (current.recById[id]) legs.push(current.recById[id]);
  const blob = new Blob([JSON.stringify(C.exportBundle(groups, legs), null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  const one = groups.length === 1 ? "-" + (groups[0].name || "trip").replace(/[^\w\- ]+/g, "").trim().replace(/\s+/g, "-").slice(0, 40) : "";
  a.download = `road-trips${one}-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  say(`Exported ${plural(groups.length, "trip")}.`);
});

async function importFile(f) {
  if (!f) return;
  try {
    if (f.size > 20 * 1024 * 1024) throw new Error("That file is too big to be a trips file.");
    const incoming = C.readImport(await f.text());
    const have = await loadAll();
    const rt = C.mergeImport(have.trips, incoming.trips);
    const rg = C.mergeImport(have.groups, incoming.groups);
    const put = {};
    for (const t of rt.put) put[TRIP + t.id] = Object.assign(t, { writer: "import" });
    for (const g of rg.put) put[GROUP + g.id] = g;
    await chrome.storage.local.set(put);
    // Count trips: groups in a new file, legs-as-trips in an old one.
    const r = incoming.groups.length ? rg : rt;
    const parts = [];
    if (r.added) parts.push(`${r.added} added`);
    if (r.updated) parts.push(`${r.updated} updated`);
    if (r.skipped) parts.push(`${r.skipped} already up to date`);
    // Mark what came in, and say where to open it.
    const ids = incoming.groups.length ? incoming.groups.map((g) => g.id) : incoming.trips.map((t) => t.group || "g" + t.id);
    justImported = new Set(ids);
    say(`Imported “${f.name}”: ` + (parts.join(", ") || "nothing new") + ". Click Open next to a trip (here or in the toolbar menu) to see it on Google Maps.");
    await render();
  } catch (err) {
    say("Couldn't import: " + (err.message || err), true);
  }
}

$("pick").addEventListener("click", () => $("file").click());
$("file").addEventListener("change", (e) => {
  const f = e.target.files && e.target.files[0];
  e.target.value = "";
  importFile(f);
});
const drop = $("drop");
for (const t of ["dragenter", "dragover"]) drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add("over"); });
for (const t of ["dragleave", "drop"]) drop.addEventListener(t, () => drop.classList.remove("over"));
drop.addEventListener("drop", (e) => {
  e.preventDefault();
  importFile(e.dataTransfer.files && e.dataTransfer.files[0]);
});
// Dropping a file anywhere else shouldn't open it in the tab.
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => e.preventDefault());

// ---- Map settings (shared with the planner panel through rtp.ui) ----
async function getUi() { return (await chrome.storage.local.get(UI))[UI] || {}; }
const DRIVE_STYLES = {
  gray: "Gray", gold: "Gold",
  asphalt: "Black road, gold dashes", "asphalt-moving": "Black road, gold dashes (moving)",
  "gray-road": "Gray road, gold dashes", "gray-road-moving": "Gray road, gold dashes (moving)"
};
async function renderUi() {
  const ui = await getUi();
  $("bubbles").checked = !ui.bubblesOff;
  // (v2.8.0's "concrete" is the gray road now; anything unknown is the default)
  const saved = ui.driveStyle === "concrete" ? "gray-road" : ui.driveStyle;
  const style = DRIVE_STYLES[saved] ? saved : "gray";
  for (const r of document.querySelectorAll('input[name="drivestyle"]')) r.checked = r.value === style;
  const legs = OTHER_LEGS[ui.otherLegs] ? ui.otherLegs : "dashed";
  for (const r of document.querySelectorAll('input[name="otherlegs"]')) r.checked = r.value === legs;
}
const OTHER_LEGS = { dashed: "dashed lines", osm: "the roads, from OpenStreetMap", off: "not shown" };
for (const r of document.querySelectorAll('input[name="otherlegs"]')) r.addEventListener("change", async (e) => {
  if (!e.target.checked) return;
  const ui = await getUi();
  if (e.target.value === "dashed") delete ui.otherLegs; else ui.otherLegs = e.target.value;
  await chrome.storage.local.set({ [UI]: ui });
  say(`A saved trip's other legs: ${OTHER_LEGS[e.target.value]}.`);
});
for (const r of document.querySelectorAll('input[name="drivestyle"]')) r.addEventListener("change", async (e) => {
  if (!e.target.checked) return;
  const ui = await getUi();
  if (e.target.value === "gray") delete ui.driveStyle; else ui.driveStyle = e.target.value;
  await chrome.storage.local.set({ [UI]: ui });
  say(`Drive time in the week charts: ${DRIVE_STYLES[e.target.value]}.`);
});
$("bubbles").addEventListener("change", async (e) => {
  const ui = await getUi();
  ui.bubblesOff = !e.target.checked;
  await chrome.storage.local.set({ [UI]: ui });
  say(e.target.checked ? "Bubbles are on." : "Bubbles are off.");
});
$("resetpos").addEventListener("click", async () => {
  const ui = await getUi();
  ui.pos = null;
  ui.size = null;
  await chrome.storage.local.set({ [UI]: ui });
  say("The panel is back to its normal size and will pick its own spot again.");
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (Object.keys(changes).some((k) => k.startsWith(TRIP) || k.startsWith(GROUP))) render();
  if (changes[UI]) renderUi();
});

render();
renderUi();

// ---- On/off switch -----------------------------------------------------------
// Google Maps tabs react at once (content.js watches rtp.off); nothing else changes.
const OFF = "rtp.off";
function showPower(off) {
  $("power").checked = !off;
  $("powertxt").textContent = off ? "The planner is off" : "The planner is on";
  document.body.classList.toggle("off", off);
}
chrome.storage.local.get(OFF).then((o) => showPower(!!o[OFF]));
$("power").addEventListener("change", (e) => {
  showPower(!e.target.checked);
  chrome.storage.local.set({ [OFF]: !e.target.checked });
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes[OFF]) showPower(!!changes[OFF].newValue);
});
