// Settings page: export the trips you pick, import trips from a file, and a
// couple of map settings. Everything stays in chrome.storage.local.

const C = globalThis.RTPCore;
const TRIP = "rtp.trip.";   // one Google route (a leg)
const GROUP = "rtp.group."; // a saved trip: its name and legs
const UI = "rtp.ui";        // { pos, size, collapsed, bubblesOff, autosaveOff, driveStyle }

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
    </label><button class="t-open" data-open="${esc(g.id)}" title="Open this trip on Google Maps in a new tab">Open</button></li>`;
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

// Open a trip on Google Maps (the leg you looked at last), like the toolbar popup.
$("list").addEventListener("click", async (e) => {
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
}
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
