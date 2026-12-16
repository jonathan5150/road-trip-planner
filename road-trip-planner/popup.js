// Toolbar popup: lists saved trips (Open, Rename, Delete) and backs them up
// (Export all / Import). The same page opens in a tab for importing, because a
// file picker opened from a popup closes the popup.

const C = globalThis.RTPCore;
const TRIP = "rtp.trip.";   // one Google route (a leg)
const GROUP = "rtp.group."; // a saved trip: its name and legs
const asPage = new URLSearchParams(location.search).has("page");
if (asPage) document.body.classList.add("page");

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

async function loadAll() {
  const all = await chrome.storage.local.get(null);
  const pick = (pre, ok) => Object.keys(all).filter((k) => k.startsWith(pre)).map((k) => all[k]).filter(ok);
  return {
    trips: pick(TRIP, (t) => t && t.id && t.order),
    groups: pick(GROUP, (g) => g && g.id && Array.isArray(g.legs))
  };
}

// Saved trips (groups of legs), newest first, after fixing any loose ends
// (trips saved before legs existed become one-leg trips).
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
  const live = groups.filter((g) => g.legs.length);
  const lastChange = (g) => Math.max(g.updatedAt || 0, ...g.legs.map((id) => (recById[id] && recById[id].updatedAt) || 0));
  live.sort((a, b) => lastChange(b) - lastChange(a));
  return { groups: live, recById };
}

function say(text, isError) {
  const m = $("msg");
  m.textContent = text;
  m.classList.toggle("error", !!isError);
  m.hidden = !text;
}

function datesLine(s) {
  if (!s.startDate || !s.endDate) return `<div class="t-dates none">No dates yet</div>`;
  const nights = s.nights ? ` · ${s.nights} night${s.nights === 1 ? "" : "s"}` : "";
  return `<div class="t-dates">${esc(C.fmtDateStr(s.startDate))} → ${esc(C.fmtDateStr(s.endDate, true))} · ${s.days} day${s.days === 1 ? "" : "s"}${nights}</div>`;
}

async function render() {
  const { groups, recById } = await savedTrips();
  $("empty").hidden = groups.length > 0;
  $("export").disabled = !groups.length;
  $("list").innerHTML = groups.map((t) => {
    const sum = C.groupSummary(t, recById);
    const legs = sum.legs.length === 1
      ? `<div class="t-stops">${esc(C.stopsLine(sum.legs[0].stops))}</div>`
      : `<ol class="t-legs">${sum.legs.map((l) =>
          `<li><button class="link" data-act="leg" data-leg="${esc(l.id)}" title="Open this leg in a new tab">${esc(l.name)}</button> ${esc(C.stopsLine(l.stops, 4))}</li>`).join("")}</ol>`;
    return `<li data-id="${esc(t.id)}">
      <div class="t-name">${esc(t.name || "Untitled trip")}${sum.legs.length > 1 ? ` <span class="t-count">${sum.legs.length} legs</span>` : ""}</div>
      ${legs}
      ${datesLine(sum)}
      <div class="t-actions">
        <button class="primary" data-act="open">Open</button>
        <button data-act="rename">Rename</button>
        <button class="danger" data-act="delete">Delete</button>
      </div>
      <form class="t-rename" hidden>
        <input maxlength="80" aria-label="New name" value="${esc(t.name || "")}">
        <button class="primary" type="submit">Save</button>
        <button type="button" data-act="cancel">Cancel</button>
      </form>
      <div class="t-confirm" hidden>
        <span>Delete “${esc(t.name || "Untitled trip")}”? ${t.legs.length > 1 ? `This deletes all ${t.legs.length} legs and` : "This"} can't be undone (unless you exported it).</span>
        <button class="danger primary" data-act="yes">Delete</button>
        <button data-act="cancel">Cancel</button>
      </div>
    </li>`;
  }).join("");
}

$("list").addEventListener("click", async (e) => {
  const b = e.target.closest("button[data-act]");
  if (!b) return;
  const li = b.closest("li[data-id]"), id = li.dataset.id;
  const act = b.dataset.act;
  const actions = li.querySelector(".t-actions"), form = li.querySelector(".t-rename"), confirmBox = li.querySelector(".t-confirm");
  if (act === "open" || act === "leg") {
    try {
      const g = (await chrome.storage.local.get(GROUP + id))[GROUP + id];
      if (!g || !g.legs.length) throw new Error("That trip has no legs.");
      // The leg you clicked, else the one you looked at last.
      const leg = act === "leg" ? b.dataset.leg : g.legs.includes(g.active) ? g.active : g.legs[0];
      await chrome.runtime.sendMessage({ type: "openTrip", tripId: leg }).then((r) => { if (!r || !r.ok) throw new Error((r && r.error) || "Couldn't open it"); });
      if (!asPage) window.close();
    } catch (err) { say(String(err.message || err), true); }
  } else if (act === "rename") {
    actions.hidden = true; form.hidden = false;
    const inp = form.querySelector("input");
    inp.focus(); inp.select();
  } else if (act === "delete") {
    actions.hidden = true; confirmBox.hidden = false;
  } else if (act === "cancel") {
    form.hidden = true; confirmBox.hidden = true; actions.hidden = false;
  } else if (act === "yes") {
    // The trip and all of its legs.
    const g = (await chrome.storage.local.get(GROUP + id))[GROUP + id];
    await chrome.storage.local.remove([GROUP + id].concat(g ? g.legs.map((l) => TRIP + l) : []));
    say("Trip deleted.");
    render();
  }
});

$("list").addEventListener("submit", async (e) => {
  e.preventDefault();
  const li = e.target.closest("li[data-id]"), id = li.dataset.id;
  const name = e.target.querySelector("input").value.trim().slice(0, 80);
  if (!name) return;
  const key = GROUP + id;
  const t = (await chrome.storage.local.get(key))[key];
  if (!t) return render();
  t.name = name;
  t.updatedAt = Date.now();
  t.rev = (t.rev || 0) + 1;
  t.writer = "popup";
  await chrome.storage.local.set({ [key]: t });
  say("Renamed.");
  render();
});

$("export").addEventListener("click", async () => {
  const { groups: trips, recById } = await savedTrips();
  const legs = [];
  for (const g of trips) for (const id of g.legs) if (recById[id]) legs.push(recById[id]);
  const blob = new Blob([JSON.stringify(C.exportBundle(trips, legs), null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `road-trips-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  say(`Exported ${trips.length} trip${trips.length === 1 ? "" : "s"}.`);
});

$("import").addEventListener("click", () => {
  if (asPage) $("file").click();
  else chrome.tabs.create({ url: chrome.runtime.getURL("popup.html?page=1") });
});

$("file").addEventListener("change", async (e) => {
  const f = e.target.files && e.target.files[0];
  e.target.value = "";
  if (!f) return;
  try {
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
    say("Import done: " + parts.join(", ") + ".");
    render();
  } catch (err) {
    say("Couldn't import: " + (err.message || err), true);
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && Object.keys(changes).some((k) => k.startsWith(TRIP) || k.startsWith(GROUP))) render();
});

render();
