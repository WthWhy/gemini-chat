const API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";
const DEFAULT_TITLE = "New chat";
const MAX_IMAGES = 4;
const SUMMARY_AT = 21;     // once this many Gemini replies are unsummarized...
const SUMMARY_COUNT = 20;  // ...the first 20 of them are summarized
const SUMMARY_SYSTEM = "You compress chat transcripts into a compact summary that another AI will read in place of the original messages. Keep names, facts, events, decisions, the user's preferences, the tone, and any open questions or unresolved plot threads. Write plain prose or short bullet points with no preamble, under 350 words.";
const CONTINUE_PROMPT = "Continue exactly where your last message stopped. Do not repeat anything or add an introduction.";

const $ = (id) => document.getElementById(id);
const messagesEl = $("messages");
const form = $("form");
const promptEl = $("prompt");
const sendBtn = $("send");
const regenBtn = $("regen");
const keyEl = $("apiKey");
const modelEl = $("model");
const mdToggle = $("mdToggle");
const sysToggle = $("sysToggle");
const promptsBtn = $("promptsBtn");
const promptsPanel = $("promptsPanel");
const sysCol = $("sysCol");
const aiCharCol = $("aiCharCol");
const userCharCol = $("userCharCol");
const sysText = $("sysText");
const charText = $("charText");
const charToggle = $("charToggle");
const userCharText = $("userCharText");
const cleanBtn = $("cleanClip");
const themeBtn = $("theme");
const sidebar = $("sidebar");
const backdrop = $("backdrop");
const chatList = $("chatList");
const newChatBtn = $("newChat");
const contBtn = $("cont");
const statsEl = $("stats");
const statsSummary = $("statsSummary");
const statsRows = $("statsRows");
const noticeEl = $("notice");
const fileEl = $("file");
const attachBtn = $("attach");
const attachmentsEl = $("attachments");
const genEl = $("gen");
const tempEl = $("temp"), tempOut = $("tempOut");
const topPEl = $("topP"), topPOut = $("topPOut");
const maxTokEl = $("maxTok");
const autoSumEl = $("autoSum");
const fontBox = $("fontBox");
const fontSel = $("fontSel");

// All saved chats, which one is open, and the open chat's messages.
// `history` is the same array object as the open chat's .history, so changing
// it changes the chat. The screen is always drawn from it.
let chats = [];
let activeId = null;
let history = [];
let busy = false;
let abortCtl = null;
let attachments = [];  // images waiting to be sent with the next message
let lastUsage = null;  // token counts Gemini reported for the last request
const openSummaries = new Set(); // summary dropdowns the user has open (by upTo), so they stay open
let lastBody = null;   // the body element of the most recently built message

const store = {
  get(k, d = null) { try { const v = localStorage.getItem(k); return v === null ? d : v; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); return true; } catch { return false; } },
};
const h = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

/* ---------- Storage ---------- */
// Chats live in IndexedDB, which holds far more than localStorage. Small settings stay in
// localStorage. If the browser has no IndexedDB, chats fall back to localStorage.

let idb = null;                 // null = using the localStorage fallback
let library = [];               // saved characters
const dirty = new Set();        // chats changed since the last save
const gone = new Set();         // chats deleted since the last save
const pendingKv = {};           // small values waiting to be saved (open chat, library)
let flushTimer = null;

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") return reject(new Error("no IndexedDB"));
    const r = indexedDB.open("gemini-chat", 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore("chats", { keyPath: "id" });
      r.result.createObjectStore("kv");
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.onblocked = () => reject(new Error("blocked"));
  });
}
const reqP = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const dbAll = () => reqP(idb.transaction("chats").objectStore("chats").getAll());
const dbKvGet = (k) => reqP(idb.transaction("kv").objectStore("kv").get(k));
function dbWrite(put, del, kv) {
  return new Promise((resolve, reject) => {
    const tx = idb.transaction(["chats", "kv"], "readwrite");
    const cs = tx.objectStore("chats"), ks = tx.objectStore("kv");
    put.forEach((c) => cs.put(c));
    del.forEach((id) => cs.delete(id));
    for (const [k, v] of Object.entries(kv || {})) ks.put(v, k);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error("aborted"));
  });
}

const scheduleFlush = (ms = 150) => { clearTimeout(flushTimer); flushTimer = setTimeout(flush, ms); };

// Writes only what changed. Returns true when everything is safely stored.
async function flush() {
  clearTimeout(flushTimer);
  flushTimer = null;
  if (!idb) return true;
  const put = [...dirty].map((id) => chats.find((c) => c.id === id)).filter(Boolean);
  const del = [...gone];
  const kv = { ...pendingKv };
  if (!put.length && !del.length && !Object.keys(kv).length) return true;
  dirty.clear(); gone.clear();
  for (const k of Object.keys(pendingKv)) delete pendingKv[k];
  try {
    await dbWrite(put, del, kv);
    return true;
  } catch {
    put.forEach((c) => dirty.add(c.id));
    del.forEach((id) => gone.add(id));
    Object.assign(pendingKv, kv);
    showNotice("Couldn't save to this browser's storage. Export a backup to be safe.");
    return false;
  }
}

// Fallback mode: everything goes into localStorage in one piece.
function persistLocal() {
  const ok = store.set("gemini_chats", JSON.stringify(chats));
  store.set("gemini_active", activeId || "");
  store.set("gemini_library", JSON.stringify(library));
  if (!ok) showNotice("Couldn't save: browser storage is full. Delete old chats or remove images.");
  return ok;
}

// Call after the open chat changed.
function persist() {
  if (activeId) dirty.add(activeId);
  pendingKv.activeId = activeId || "";
  if (idb) scheduleFlush(); else persistLocal();
}
// Call when only the choice of open chat changed.
function persistMeta() {
  pendingKv.activeId = activeId || "";
  if (idb) scheduleFlush(); else persistLocal();
}
function saveLibrary() {
  pendingKv.library = library;
  if (idb) scheduleFlush(); else persistLocal();
}

const readLocalChats = () => { try { const d = JSON.parse(store.get("gemini_chats", "[]")); return Array.isArray(d) ? d : []; } catch { return []; } };
const readLocalLibrary = () => { try { const d = JSON.parse(store.get("gemini_library", "[]")); return Array.isArray(d) ? d : []; } catch { return []; } };

async function boot() {
  sendBtn.disabled = true;
  let data = [], activeKey = "";
  try {
    idb = await openDb();
    data = await dbAll();
    activeKey = (await dbKvGet("activeId")) || "";
    library = (await dbKvGet("library")) || [];
    if (!(await dbKvGet("migrated"))) {
      // First time with the database: bring over chats saved by older versions.
      const old = readLocalChats();
      if (!data.length && old.length) {
        data = old;
        activeKey = store.get("gemini_active", "");
        library = readLocalLibrary();
        await dbWrite(normalizeChats(old), [], { activeId: activeKey, library, migrated: true });
        for (const k of ["gemini_chats", "gemini_active", "gemini_library"]) { try { localStorage.removeItem(k); } catch {} }
      } else {
        await dbWrite([], [], { migrated: true });
      }
    }
  } catch {
    idb = null;
    data = readLocalChats();
    activeKey = store.get("gemini_active", "");
    library = readLocalLibrary();
    showNotice("IndexedDB isn't available here, so chats are kept in the browser's smaller fallback storage.", "info");
  }
  loadChats(data, activeKey);
  renderLibrary();
  sendBtn.disabled = false;
}

/* ---------- Settings: key, theme, system prompt ---------- */

try { keyEl.value = sessionStorage.getItem("gemini_key") || ""; } catch {}
keyEl.addEventListener("change", () => {
  try { sessionStorage.setItem("gemini_key", keyEl.value.trim()); } catch {}
});

modelEl.value = store.get("gemini_model") || modelEl.value;
modelEl.addEventListener("change", () => store.set("gemini_model", modelEl.value.trim()));

let theme = store.get("gemini_theme") ||
  (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
function applyTheme(t) {
  document.documentElement.dataset.theme = t;
  $("hljs-light").disabled = t === "dark";
  $("hljs-dark").disabled = t !== "dark";
  themeBtn.textContent = t === "dark" ? "Light mode" : "Dark mode";
}
applyTheme(theme);
themeBtn.addEventListener("click", () => {
  theme = theme === "dark" ? "light" : "dark";
  store.set("gemini_theme", theme);
  applyTheme(theme);
});

sysToggle.checked = store.get("gemini_sys_on") === "1";
sysText.value = store.get("gemini_sys_text", "");
charToggle.checked = store.get("gemini_char_on") === "1";

// The two checkboxes stay on or off whether or not the prompt boxes are showing. The
// "Prompts" button only shows or hides the boxes, and a prompt that is off is dimmed.
function syncPromptDim() {
  sysCol.classList.toggle("off", !sysToggle.checked);
  aiCharCol.classList.toggle("off", !charToggle.checked);
  userCharCol.classList.toggle("off", !charToggle.checked);
}
syncPromptDim();
sysToggle.addEventListener("change", () => {
  store.set("gemini_sys_on", sysToggle.checked ? "1" : "0");
  syncPromptDim();
});
charToggle.addEventListener("change", () => {
  store.set("gemini_char_on", charToggle.checked ? "1" : "0");
  syncPromptDim();
});
promptsBtn.addEventListener("click", () => {
  const opening = promptsPanel.hidden;
  promptsPanel.hidden = !opening;
  promptsBtn.textContent = opening ? "Prompts ▴" : "Prompts ▾";
  promptsBtn.setAttribute("aria-expanded", String(opening));
});
sysText.addEventListener("input", () => store.set("gemini_sys_text", sysText.value));

// Gemini's character and your character are saved inside the open chat, so every chat
// has its own. Saving is delayed a moment so typing doesn't rewrite all chats per key.
let charTimer = null;
function bindChatField(el, field) {
  el.addEventListener("input", () => {
    const c = activeChat();
    if (!c) return;
    c[field] = el.value;
    c.updated = Date.now();
    queueChatSave();
  });
}
// Saves the open chat shortly after the last keystroke, so typing doesn't write every time.
function queueChatSave() {
  if (activeId) dirty.add(activeId); // remember which chat was edited, even if you switch chats before the save runs
  clearTimeout(charTimer);
  charTimer = setTimeout(() => { charTimer = null; persist(); }, 400);
}
bindChatField(charText, "character");
bindChatField(userCharText, "userCharacter");
addEventListener("pagehide", () => { if (charTimer) persist(); flush(); });
document.addEventListener("visibilitychange", () => { if (document.hidden) flush(); });

// "Clean": overwrite whatever is on the clipboard (e.g. a pasted API key) with a blank space.
cleanBtn.addEventListener("click", async () => {
  let ok = true;
  try { await navigator.clipboard.writeText(" "); }
  catch {
    try {
      const ta = h("textarea"); ta.value = " "; document.body.append(ta);
      ta.select(); ok = document.execCommand("copy"); ta.remove();
    } catch { ok = false; }
  }
  if (!ok) { showNotice("Couldn't reach the clipboard. Copy any text yourself to replace the key."); return; }
  const old = cleanBtn.textContent;
  cleanBtn.textContent = "Cleaned";
  setTimeout(() => (cleanBtn.textContent = old), 1500);
});

// Generation settings: null means "not touched", so Gemini's own default is used.
const gen = { temperature: null, topP: null, maxOutputTokens: null };
try {
  const g = JSON.parse(store.get("gemini_gen", "{}"));
  for (const k of Object.keys(gen)) if (typeof g[k] === "number") gen[k] = g[k];
} catch {}
function syncGen() {
  tempEl.value = gen.temperature ?? 1;
  tempOut.textContent = gen.temperature ?? "default";
  topPEl.value = gen.topP ?? 0.95;
  topPOut.textContent = gen.topP ?? "default";
  maxTokEl.value = gen.maxOutputTokens ?? "";
}
const saveGen = () => store.set("gemini_gen", JSON.stringify(gen));
tempEl.addEventListener("input", () => { gen.temperature = Number(tempEl.value); tempOut.textContent = gen.temperature; saveGen(); });
topPEl.addEventListener("input", () => { gen.topP = Number(topPEl.value); topPOut.textContent = gen.topP; saveGen(); });
maxTokEl.addEventListener("input", () => {
  const n = parseInt(maxTokEl.value, 10);
  gen.maxOutputTokens = n > 0 ? n : null;
  saveGen();
});
$("genReset").addEventListener("click", () => {
  gen.temperature = gen.topP = gen.maxOutputTokens = null;
  saveGen();
  syncGen();
});
syncGen();

let autoSum = store.get("gemini_autosum") !== "off";
autoSumEl.checked = autoSum;
autoSumEl.addEventListener("change", () => {
  autoSum = autoSumEl.checked;
  store.set("gemini_autosum", autoSum ? "on" : "off");
});

/* ---------- Font ---------- */
// Entries with a `test` list only appear if one of those fonts is installed on this device.
// Entries with a `group` are shown under that heading in the dropdown.

const FONTS = [
  { label: "System default", stack: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif' },
  { label: "Serif", stack: 'Georgia, "Times New Roman", serif' },
  { label: "Monospace", stack: 'ui-monospace, Consolas, Menlo, "Courier New", monospace' },
  // Bundled in ./fonts, always available
  { label: "Open Sans", stack: '"Open Sans", system-ui, sans-serif' },
  { label: "Poppins", stack: "Poppins, system-ui, sans-serif" },
  { label: "Roboto", stack: "Roboto, system-ui, sans-serif" },
  { label: "Noto Sans Cuneiform", group: "Joke", stack: '"Noto Sans Cuneiform", system-ui, sans-serif' },
  { label: "Noto Sans Lisu", group: "Joke", stack: '"Noto Sans Lisu", system-ui, sans-serif' },
  { label: "Arial", test: ["Arial"], stack: 'Arial, "Helvetica Neue", Helvetica, sans-serif' },
  { label: "Verdana", test: ["Verdana"], stack: "Verdana, Geneva, sans-serif" },
  { label: "Tahoma", test: ["Tahoma"], stack: "Tahoma, Geneva, sans-serif" },
  { label: "Trebuchet MS", test: ["Trebuchet MS"], stack: '"Trebuchet MS", sans-serif' },
  { label: "Segoe UI", test: ["Segoe UI"], stack: '"Segoe UI", sans-serif' },
  { label: "Calibri", test: ["Calibri"], stack: "Calibri, Carlito, sans-serif" },
  { label: "Helvetica Neue", test: ["Helvetica Neue"], stack: '"Helvetica Neue", Helvetica, sans-serif' },
  { label: "Georgia", test: ["Georgia"], stack: "Georgia, serif" },
  { label: "Times New Roman", test: ["Times New Roman", "Times"], stack: '"Times New Roman", Times, serif' },
  { label: "Palatino", test: ["Palatino Linotype", "Palatino", "Book Antiqua"], stack: '"Palatino Linotype", Palatino, "Book Antiqua", serif' },
  { label: "Garamond", test: ["Garamond"], stack: "Garamond, serif" },
  { label: "Cambria", test: ["Cambria"], stack: "Cambria, serif" },
  { label: "Courier New", test: ["Courier New", "Courier"], stack: '"Courier New", Courier, monospace' },
  { label: "Consolas", test: ["Consolas"], stack: "Consolas, monospace" },
  { label: "Menlo", test: ["Menlo", "Monaco"], stack: "Menlo, Monaco, monospace" },
  { label: "Comic Sans MS", test: ["Comic Sans MS"], stack: '"Comic Sans MS", "Comic Sans", cursive' },
];

// A font is installed if text measured with it differs from the same text in a plain fallback.
function fontInstalled(names) {
  const g = document.createElement("canvas").getContext?.("2d");
  if (!g) return true; // can't test, so don't hide it
  const text = "mmmmmmmmmmlliWWW@#0123";
  const width = (font) => { g.font = font; return g.measureText(text).width; };
  return names.some((n) =>
    ["monospace", "serif", "sans-serif"].some((base) => width(`72px "${n}", ${base}`) !== width(`72px ${base}`)));
}

let fonts = FONTS.filter((f) => !f.test || fontInstalled(f.test));
if (!fonts.some((f) => f.test)) fonts = FONTS; // browser hides font info: show them all
const jokeGroup = h("optgroup");
jokeGroup.label = "Joke";
for (const f of fonts) {
  const o = h("option", "", f.label);
  o.value = f.label;
  o.style.fontFamily = f.stack;
  (f.group === "Joke" ? jokeGroup : fontSel).append(o);
}
fontSel.append(jokeGroup); // the Joke fonts sit in their own group at the end
function applyFont(label) {
  const f = fonts.find((x) => x.label === label) || fonts[0];
  document.documentElement.style.setProperty("--font", f.stack);
  fontSel.value = f.label;
}
applyFont(store.get("gemini_font"));
fontSel.addEventListener("change", () => { store.set("gemini_font", fontSel.value); applyFont(fontSel.value); });

/* ---------- Saved chats ---------- */

const byNewest = (a, b) => b.updated - a.updated;
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const activeChat = () => chats.find((c) => c.id === activeId);

let noticeTimer;
function showNotice(msg, kind = "error", ms = 7000) {
  noticeEl.textContent = msg;
  noticeEl.className = "notice" + (kind === "info" ? " info" : "");
  noticeEl.hidden = false;
  clearTimeout(noticeTimer);
  if (ms) noticeTimer = setTimeout(() => (noticeEl.hidden = true), ms);
}
function hideNotice() { clearTimeout(noticeTimer); noticeEl.hidden = true; }


// Call after any change to the open chat's messages.
function save() {
  const c = activeChat();
  if (c) {
    if (!c.history.length && c.auto) c.title = DEFAULT_TITLE; // nothing left to name it after
    c.updated = Date.now();
  }
  persist();
  renderChats();
}

// A turn is { role, parts: [{text}, {inlineData}...] }: parts[0] is always the text.
function cleanTurn(t) {
  if (!t || (t.role !== "user" && t.role !== "model") || !Array.isArray(t.parts)) return null;
  const text = typeof t.parts[0]?.text === "string" ? t.parts[0].text : "";
  const imgs = t.parts
    .filter((p) => p?.inlineData?.data && String(p.inlineData.mimeType).startsWith("image/"))
    .map((p) => ({ inlineData: { mimeType: p.inlineData.mimeType, data: p.inlineData.data } }));
  return text || imgs.length ? { role: t.role, parts: [{ text }, ...imgs] } : null;
}
const imagesOf = (turn) => turn.parts.slice(1);

function cleanSummaries(list, max) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((x) => x && Number.isInteger(x.upTo) && x.upTo > 0 && x.upTo <= max && typeof x.text === "string" && x.text)
    .map((x) => ({ upTo: x.upTo, count: Number(x.count) || 0, text: x.text, edited: !!x.edited }))
    .sort((a, b) => a.upTo - b.upTo);
}

function normalizeChats(data) {
  if (!Array.isArray(data)) return [];
  return data
    .filter((c) => c && c.id && Array.isArray(c.history))
    .map((c) => {
      const hist = c.history.map(cleanTurn).filter(Boolean);
      return {
        id: String(c.id),
        title: String(c.title || DEFAULT_TITLE),
        auto: !!c.auto,
        updated: Number(c.updated) || 0,
        history: hist,
        userCharacter: typeof c.userCharacter === "string" ? c.userCharacter : "",
        character: typeof c.character === "string" ? c.character : (typeof c.system === "string" ? c.system : ""),
        // summaries point at message positions, so drop them if any message was discarded
        summaries: hist.length === c.history.length ? cleanSummaries(c.summaries, hist.length) : [],
        lore: Array.isArray(c.lore)
          ? c.lore.filter((e) => e && typeof e.text === "string").map((e) => ({
              id: String(e.id || uid()), title: String(e.title || ""), keys: String(e.keys || ""), text: e.text, on: e.on !== false,
            }))
          : [],
      };
    });
}

function loadChats(data, activeKey) {
  chats = normalizeChats(data);
  const saved = chats.find((c) => c.id === activeKey) || [...chats].sort(byNewest)[0];
  if (saved) openChat(saved.id); else newChat();
}

function openChat(id) {
  const c = chats.find((x) => x.id === id);
  if (!c) return;
  activeId = id;
  history = c.history;
  lastUsage = null;
  attachments = [];
  renderAttachments();
  charText.value = c.character || "";
  userCharText.value = c.userCharacter || "";
  renderLore();
  persistMeta();
  render();
  renderChats();
  closeDrawer();
}

function newChat() {
  const cur = activeChat();
  if (cur && !cur.history.length) { closeDrawer(); promptEl.focus(); return; } // reuse the empty one
  const c = { id: uid(), title: DEFAULT_TITLE, auto: true, updated: Date.now(), history: [], summaries: [], character: "", userCharacter: "", lore: [] };
  chats.push(c);
  dirty.add(c.id);
  openChat(c.id);
  promptEl.focus();
}

function renameChat(id) {
  const c = chats.find((x) => x.id === id);
  if (!c || busy) return;
  const name = prompt("Rename chat", c.title);
  if (name === null || !name.trim()) return;
  c.title = name.trim().slice(0, 80);
  c.auto = false;
  c.updated = Date.now();
  dirty.add(id);
  persist();
  renderChats();
}

function deleteChat(id) {
  const c = chats.find((x) => x.id === id);
  if (!c || busy) return;
  if (!confirm(`Delete "${c.title}"? This can't be undone.`)) return;
  gone.add(id);
  dirty.delete(id);
  chats = chats.filter((x) => x.id !== id);
  if (id !== activeId) { persist(); renderChats(); return; }
  const next = [...chats].sort(byNewest)[0];
  if (next) openChat(next.id);
  else { activeId = null; history = []; newChat(); }
}

// Copies every message BEFORE history[i] into a brand-new chat and opens it.
// The copy is independent: changing either chat afterwards never affects the other.
function branchFrom(i) {
  if (busy || history[i]?.role !== "model") return;
  const src = activeChat();
  const c = {
    id: uid(),
    title: ("Branch: " + (src ? src.title : "chat")).slice(0, 80),
    auto: false,
    updated: Date.now(),
    history: JSON.parse(JSON.stringify(history.slice(0, i))),
    character: src?.character || "",
    userCharacter: src?.userCharacter || "",
    lore: JSON.parse(JSON.stringify(src?.lore || [])),
    summaries: JSON.parse(JSON.stringify((src?.summaries || []).filter((x) => x.upTo <= i))),
  };
  chats.push(c);
  dirty.add(c.id);
  openChat(c.id);
  promptEl.focus();
}

/* ---------- Summaries of older messages ---------- */
// Messages are never removed from view. A summary only replaces the messages it
// covers in what is SENT to Gemini, keeping long chats cheap and fast.

const coveredCount = (c = activeChat()) => (c?.summaries?.length ? c.summaries[c.summaries.length - 1].upTo : 0);

// After a message at position `keep` or later changes, drop summaries that included it.
function trimSummaries(keep) {
  const c = activeChat();
  if (c) c.summaries = c.summaries.filter((x) => x.upTo <= keep);
}

// Once SUMMARY_AT unsummarized replies exist, returns the end (exclusive) of the
// first SUMMARY_COUNT of them; otherwise 0.
function summaryBlockEnd() {
  let replies = 0, end = 0;
  for (let i = coveredCount(); i < history.length; i++) {
    if (history[i].role === "model" && history[i].parts[0].text) {
      replies++;
      if (replies === SUMMARY_COUNT) end = i + 1;
    }
  }
  return replies >= SUMMARY_AT ? end : 0;
}

function transcript(from, to) {
  return history.slice(from, to).map((t) => {
    const imgs = t.parts.length - 1;
    return `${t.role === "user" ? "User" : "Gemini"}: ${t.parts[0].text.trim()}${imgs ? ` [${imgs} image(s) attached]` : ""}`;
  }).join("\n\n");
}

// Asks Gemini to summarize messages [start, end). Earlier summaries are passed as background.
async function requestSummary(start, end, priorSummaries) {
  const key = keyEl.value.trim();
  const model = modelEl.value.trim() || "gemini-3.5-flash-lite";
  const prior = priorSummaries.map((x) => x.text).join("\n\n");
  const prompt = (prior ? `Earlier context, already summarized (for continuity only, do not repeat it):\n${prior}\n\n` : "")
    + `Summarize this part of the conversation:\n\n${transcript(start, end)}`;
  abortCtl = new AbortController();
  try {
    const res = await fetch(`${API_BASE}/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SUMMARY_SYSTEM }] },
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.3 },
      }),
      signal: abortCtl.signal,
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(d.error?.message || `Request failed (${res.status})`);
    const text = d.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("").trim();
    if (!text) throw new Error("Gemini returned an empty summary.");
    return text;
  } finally {
    abortCtl = null;
  }
}

async function maybeSummarize() {
  if (!autoSum) return;
  const end = summaryBlockEnd();
  const c = activeChat();
  if (!end || !c) return;
  showNotice("Summarizing older messages…", "info", 0);
  try {
    const text = await requestSummary(coveredCount(c), end, c.summaries);
    c.summaries.push({ upTo: end, count: SUMMARY_COUNT, text, edited: false });
    hideNotice();
  } catch (err) {
    // Not fatal: it simply tries again after the next reply.
    if (err.name === "AbortError") hideNotice();
    else showNotice("Couldn't summarize older messages: " + err.message);
  }
}

async function regenerateSummary(si) {
  const c = activeChat();
  const s = c?.summaries[si];
  if (busy || !s) return;
  setBusy(true);
  showNotice("Rewriting summary…", "info", 0);
  try {
    s.text = await requestSummary(si > 0 ? c.summaries[si - 1].upTo : 0, s.upTo, c.summaries.slice(0, si));
    s.edited = false;
    hideNotice();
  } catch (err) {
    if (err.name === "AbortError") hideNotice();
    else showNotice("Couldn't rewrite the summary: " + err.message);
  }
  setBusy(false);
  save();
  render();
}

// Summaries cover the chat in order, so deleting one also deletes the ones after it.
function deleteSummary(si) {
  const c = activeChat();
  if (busy || !c?.summaries[si]) return;
  const later = c.summaries.length - si - 1;
  const msg = (later ? `Delete this summary and the ${later} after it?` : "Delete this summary?")
    + " Gemini will receive the original messages again.";
  if (!confirm(msg)) return;
  c.summaries = c.summaries.slice(0, si);
  save();
  render();
}

function buildSummary(s, si, start) {
  const box = h("details", "summary");
  box.open = openSummaries.has(s.upTo);
  box.addEventListener("toggle", () => { if (box.open) openSummaries.add(s.upTo); else openSummaries.delete(s.upTo); });
  box.append(h("summary", "", `Summary of messages ${start + 1}–${s.upTo}${s.edited ? " · edited" : ""}`));

  const content = h("div");
  const guarded = (label, fn) => {
    const b = button(label, fn, "ghost act guarded");
    b.disabled = busy;
    return b;
  };

  const view = () => {
    content.innerHTML = "";
    const body = h("div", "summary-body");
    if (mdOn) { body.classList.add("text", "md"); body.innerHTML = markdown(s.text); }
    else body.textContent = s.text;
    const actions = h("div", "edit-actions");
    actions.append(
      guarded("Edit", edit),
      guarded("Regenerate", () => regenerateSummary(si)),
      guarded("Delete", () => deleteSummary(si)),
    );
    content.append(body, h("p", "summary-note",
      "These messages stay visible above, but Gemini receives this summary in their place. Edit it to change what Gemini remembers."),
      actions);
  };

  const edit = () => {
    if (busy) return;
    content.innerHTML = "";
    const area = h("textarea", "edit-area");
    area.value = s.text;
    area.addEventListener("input", () => fit(area));
    const actions = h("div", "edit-actions");
    actions.append(
      button("Save", () => {
        const t = area.value.trim();
        if (!t) return;
        if (t !== s.text) { s.text = t; s.edited = true; }
        save();
        render();
      }),
      button("Cancel", view, "ghost"),
    );
    content.append(area, actions);
    fit(area);
    area.focus();
  };

  box.append(content);
  view();
  return box;
}

function renderChats() {
  chatList.innerHTML = "";
  if (!chats.length) { chatList.append(h("li", "no-chats", "No chats yet.")); }
  [...chats].sort(byNewest).forEach((c) => {
    const li = h("li", "chat-item" + (c.id === activeId ? " active" : ""));

    const open = h("button", "chat-open", c.title);
    open.type = "button";
    open.title = c.title;
    open.disabled = busy;
    open.addEventListener("click", () => { if (!busy) openChat(c.id); });

    const ren = h("button", "chat-mini", "✎");
    ren.type = "button"; ren.title = "Rename"; ren.setAttribute("aria-label", "Rename chat");
    ren.disabled = busy;
    ren.addEventListener("click", () => renameChat(c.id));

    const del = h("button", "chat-mini", "✕");
    del.type = "button"; del.title = "Delete"; del.setAttribute("aria-label", "Delete chat");
    del.disabled = busy;
    del.addEventListener("click", () => deleteChat(c.id));

    li.append(open, ren, del);
    chatList.append(li);
  });
  newChatBtn.disabled = busy;
}

newChatBtn.addEventListener("click", () => { if (!busy) newChat(); });
$("menu").addEventListener("click", () => { sidebar.classList.add("open"); backdrop.classList.add("show"); });
backdrop.addEventListener("click", closeDrawer);
function closeDrawer() { sidebar.classList.remove("open"); backdrop.classList.remove("show"); }

/* ---------- Markdown (built-in) ---------- */
// Text is HTML-escaped first, so model output can never inject markup.

let mdOn = store.get("gemini_md") !== "off";
mdToggle.checked = mdOn;
mdToggle.addEventListener("change", () => {
  mdOn = mdToggle.checked;
  store.set("gemini_md", mdOn ? "on" : "off");
  render();
});

const esc = (s) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function inline(s) {
  const codes = [];
  s = s.replace(/`([^`\n]+)`/g, (_, c) => { codes.push(c); return "\u0000" + (codes.length - 1) + "\u0000"; });
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
    '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  s = s.replace(/\*\*(.+?)\*\*|__(.+?)__/g, (_, a, b) => "<strong>" + (a ?? b) + "</strong>");
  s = s.replace(/(^|[^*])\*([^*\s][^*]*?)\*(?!\*)/g, "$1<em>$2</em>");
  s = s.replace(/~~(.+?)~~/g, "<del>$1</del>");
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => "<code>" + codes[i] + "</code>");
}

function markdown(src) {
  const blocks = [];
  // An unclosed fence (while streaming) is treated as code up to the end.
  src = src.replace(/```([^\n]*)\n?([\s\S]*?)(?:```|$)/g, (_, info, code) => {
    const lang = (info.trim().split(/\s+/)[0] || "").replace(/[^\w+-]/g, "");
    blocks.push(`<pre><code${lang ? ` class="language-${lang}"` : ""}>` + esc(code.replace(/\n$/, "")) + "</code></pre>");
    return "\u0001" + (blocks.length - 1) + "\u0001";
  });

  const lines = esc(src).split("\n");
  const out = [];
  let para = [];
  const flush = () => { if (para.length) out.push("<p>" + inline(para.join("<br>")) + "</p>"); para = []; };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m;
    if (!line.trim()) { flush(); continue; }
    if ((m = line.match(/^\u0001(\d+)\u0001$/))) { flush(); out.push(blocks[m[1]]); continue; }
    if ((m = line.match(/^(#{1,6})\s+(.*)$/))) { flush(); out.push(`<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`); continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { flush(); out.push("<hr>"); continue; }
    if (/^&gt;\s?/.test(line)) {
      flush();
      const q = [];
      while (i < lines.length && /^&gt;\s?/.test(lines[i])) q.push(lines[i++].replace(/^&gt;\s?/, ""));
      i--;
      out.push("<blockquote>" + inline(q.join("<br>")) + "</blockquote>");
      continue;
    }
    if ((m = line.match(/^\s*([-*+]|\d+\.)\s+(.*)$/))) {
      flush();
      const ordered = /\d/.test(m[1]);
      const items = [];
      while (i < lines.length && (m = lines[i].match(/^\s*([-*+]|\d+\.)\s+(.*)$/))) {
        items.push("<li>" + inline(m[2]) + "</li>");
        i++;
      }
      i--;
      out.push(ordered ? "<ol>" + items.join("") + "</ol>" : "<ul>" + items.join("") + "</ul>");
      continue;
    }
    para.push(line);
  }
  flush();
  return out.join("");
}

/* ---------- Copy ---------- */

async function copyText(text, btn) {
  try { await navigator.clipboard.writeText(text); }
  catch {
    const ta = h("textarea"); ta.value = text; document.body.append(ta);
    ta.select(); document.execCommand("copy"); ta.remove();
  }
  const old = btn.textContent;
  btn.textContent = "Copied";
  setTimeout(() => (btn.textContent = old), 1200);
}

/* ---------- Rendering ---------- */

function render() {
  messagesEl.innerHTML = history.length ? "" : '<p class="empty">Add your API key, then ask something.</p>';
  const sums = activeChat()?.summaries || [];
  history.forEach((turn, i) => {
    messagesEl.appendChild(buildMessage(turn, i));
    const si = sums.findIndex((x) => x.upTo === i + 1);
    if (si >= 0) messagesEl.appendChild(buildSummary(sums[si], si, si > 0 ? sums[si - 1].upTo : 0));
  });
  messagesEl.scrollTop = messagesEl.scrollHeight;
  updateButtons();
  updateStats();
  renderLoreStatus();
}

function updateButtons() {
  regenBtn.disabled = busy || !history.length;
  const last = history[history.length - 1];
  contBtn.disabled = busy || !last || last.role !== "model" || !last.parts[0].text;
}

const fmt = (n) => (n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n));

function updateStats() {
  let chars = 0, words = 0, you = 0, bot = 0, imgs = 0;
  for (const t of history) {
    const x = t.parts[0].text.trim();
    chars += t.parts[0].text.length;
    words += x ? x.split(/\s+/).length : 0;
    t.role === "user" ? you++ : bot++;
    imgs += t.parts.length - 1;
  }
  const tokens = Math.ceil(chars / 4);
  statsSummary.textContent = `~${fmt(tokens)} tokens`;

  const covered = coveredCount();
  let ctxChars = (activeChat()?.summaries || []).reduce((n, x) => n + x.text.length, 0);
  for (const t of history.slice(covered)) ctxChars += t.parts[0].text.length;

  let last = "-";
  if (lastUsage) {
    last = `${fmt(lastUsage.promptTokenCount || 0)} in · ${fmt(lastUsage.candidatesTokenCount || 0)} out`;
    if (lastUsage.thoughtsTokenCount) last += ` · ${fmt(lastUsage.thoughtsTokenCount)} thinking`;
  }
  const rows = [
    ["Messages", `${you + bot} (${you} yours, ${bot} Gemini)`],
    ["Words", words.toLocaleString()],
    ["Characters", chars.toLocaleString()],
    ["Est. tokens", "~" + tokens.toLocaleString()],
    ...(covered ? [["Summarized", `${covered} messages`], ["Est. context sent", "~" + Math.ceil(ctxChars / 4).toLocaleString()]] : []),
    ...(imgs ? [["Images", String(imgs)]] : []),
    ["Last request", last],
  ];
  statsRows.innerHTML = "";
  for (const [k, v] of rows) statsRows.append(h("dt", "", k), h("dd", "", v));
}

document.addEventListener("click", (e) => {
  for (const d of [statsEl, genEl, fontBox, $("dataBox")]) if (d.open && !d.contains(e.target)) d.open = false;
});

// Fills a message body: Markdown (with highlighted code + copy buttons) or plain text.
function fillBody(body, turn) {
  const text = turn.parts[0].text;
  body.className = "text";
  if (turn.role === "model" && mdOn) {
    body.classList.add("md");
    body.innerHTML = markdown(text); // safe: markdown() escapes HTML first
    body.querySelectorAll("pre").forEach((pre) => {
      const code = pre.querySelector("code");
      if (window.hljs) {
        const m = code.className.match(/language-([\w+-]+)/);
        if (m && !hljs.getLanguage(m[1])) code.className = "";
        hljs.highlightElement(code);
      }
      const b = h("button", "codecopy", "Copy");
      b.type = "button";
      b.addEventListener("click", () => copyText(code.textContent, b));
      pre.append(b);
    });
  } else {
    body.textContent = text;
  }
}

function actBtn(label, onClick, guarded) {
  const b = h("button", "act" + (guarded ? " guarded" : ""), label);
  b.type = "button";
  if (guarded) b.disabled = busy;
  b.addEventListener("click", () => onClick(b));
  return b;
}

function buildMessage(turn, i) {
  const wrap = h("div", "msg " + turn.role);
  const body = h("div");
  fillBody(body, turn);
  lastBody = body;
  const acts = h("div", "actions");
  acts.append(
    actBtn("Copy", (b) => copyText(turn.parts[0].text, b), false),
    actBtn("Edit", () => startEdit(wrap, i), true),
    actBtn("Delete", () => startDelete(wrap, i), true),
  );
  if (turn.role === "model") acts.append(actBtn("Branch", () => branchFrom(i), true));
  const imgs = imagesOf(turn);
  if (imgs.length) {
    const box = h("div", "msg-images");
    for (const p of imgs) {
      const img = h("img");
      img.src = `data:${p.inlineData.mimeType};base64,${p.inlineData.data}`;
      img.alt = "Attached image";
      box.append(img);
    }
    wrap.append(box);
  }
  wrap.append(body, acts);
  return wrap;
}

function button(label, onClick, cls = "") {
  const b = h("button", cls, label);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
}

function fit(el) {
  el.style.height = "auto";
  el.style.height = Math.min(el.scrollHeight, 320) + "px";
}

/* ---------- Edit & delete messages ---------- */

function startEdit(wrap, i) {
  if (busy) return;
  const turn = history[i];
  wrap.classList.add("editing");
  wrap.innerHTML = "";

  const area = h("textarea", "edit-area");
  area.value = turn.parts[0].text;
  area.addEventListener("input", () => fit(area));

  const actions = h("div", "edit-actions");
  actions.append(button("Save", () => commitEdit(i, area.value, false)));
  if (turn.role === "user") {
    actions.append(button("Save & resend", () => commitEdit(i, area.value, true)));
  }
  actions.append(button("Cancel", render, "ghost"));

  wrap.append(area, actions);
  fit(area);
  area.focus();
}

async function commitEdit(i, text, resend) {
  text = text.trim();
  if (!text && !imagesOf(history[i]).length) return;
  history[i].parts[0].text = text;
  trimSummaries(i); // a summary that included this message is now out of date
  if (resend) {
    history.length = i + 1; // later turns answered the old wording
    save();
    render();
    await generate();
  } else {
    save();
    render();
  }
}

function startDelete(wrap, i) {
  if (busy) return;
  wrap.classList.add("editing");
  wrap.innerHTML = "";
  const after = history.length - i - 1;
  const actions = h("div", "edit-actions");
  actions.append(
    button(after ? `Delete this + ${after} after` : "Delete this", () => { history.length = i; trimSummaries(i); save(); render(); }),
    button("Delete only this", () => { history.splice(i, 1); trimSummaries(i); save(); render(); }, "ghost"),
    button("Cancel", render, "ghost"),
  );
  wrap.append(h("p", "", "Delete this message?"), actions);
}

/* ---------- API (streaming) ---------- */

// Gemini wants alternating turns starting with "user", so merge neighbours of the
// same role and skip empty ones. This only affects the request, not what you see.
function buildContents(extra) {
  const out = [];
  const live = history.slice(coveredCount()); // summarized messages are replaced by their summary
  const turns = extra ? [...live, { role: "user", parts: [{ text: extra }] }] : live;
  for (const t of turns) {
    const parts = [];
    if (t.parts[0].text) parts.push({ text: t.parts[0].text });
    parts.push(...t.parts.slice(1));
    if (!parts.length) continue;
    const last = out[out.length - 1];
    if (last && last.role === t.role) last.parts.push(...parts);
    else out.push({ role: t.role, parts });
  }
  while (out.length && out[0].role !== "user") out.shift();
  return out;
}

async function streamGemini(signal, onText, cont) {
  const key = keyEl.value.trim();
  const model = modelEl.value.trim() || "gemini-3.5-flash-lite";
  if (!key) throw new Error("Add your Gemini API key first.");

  const body = { contents: buildContents(cont ? CONTINUE_PROMPT : null) };
  const sysParts = [];
  const sys = sysText.value.trim();
  if (sysToggle.checked && sys) sysParts.push(sys);
  const aiChar = (activeChat()?.character || "").trim();
  const myChar = (activeChat()?.userCharacter || "").trim();
  if (charToggle.checked && aiChar) sysParts.push("Gemini's character in this chat (you play this character):\n\n" + aiChar);
  if (charToggle.checked && myChar) sysParts.push("The user's character in this chat (the user plays this character):\n\n" + myChar);
  const sums = activeChat()?.summaries || [];
  const lore = activeLore();
  if (lore.length) {
    sysParts.push("Story notes (facts about this story's world; treat them as established canon):\n\n"
      + lore.map((e) => (e.title.trim() ? e.title.trim() + ": " : "") + e.text.trim()).join("\n\n"));
  }
  if (sums.length) {
    sysParts.push("Summary of the earlier part of this conversation (those messages are no longer included):\n\n"
      + sums.map((x) => x.text).join("\n\n"));
  }
  if (sysParts.length) body.systemInstruction = { parts: [{ text: sysParts.join("\n\n") }] };

  const cfg = {};
  for (const k of Object.keys(gen)) if (gen[k] !== null) cfg[k] = gen[k];
  if (Object.keys(cfg).length) body.generationConfig = cfg;

  const res = await fetch(`${API_BASE}/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const d = await res.json().catch(() => ({}));
    throw new Error(d.error?.message || `Request failed (${res.status})`);
  }

  let got = false, reason = "";
  const handle = (evt) => {
    for (const line of evt.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      let d;
      try { d = JSON.parse(line.slice(5)); } catch { continue; }
      if (d.error) throw new Error(d.error.message || "Stream error");
      if (d.usageMetadata) lastUsage = d.usageMetadata;
      reason = d.promptFeedback?.blockReason || d.candidates?.[0]?.finishReason || reason;
      const t = d.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
      if (t) { got = true; onText(t); }
    }
  };

  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let m;
    while ((m = buf.match(/\r?\n\r?\n/))) {
      handle(buf.slice(0, m.index));
      buf = buf.slice(m.index + m[0].length);
    }
  }
  if (buf.trim()) handle(buf);
  if (!got) throw new Error("No response returned" + (reason ? ` (${reason})` : "."));
}

// Streams a reply for the current history (which must end with a user turn).
// With cont=true it instead extends the last Gemini reply.
async function generate(cont = false) {
  setBusy(true);
  let turn, base = "";
  if (cont) {
    turn = history[history.length - 1];
    base = turn.parts[0].text;
  } else {
    turn = { role: "model", parts: [{ text: "" }] };
    history.push(turn);
  }
  render();
  const body = lastBody; // render() just built the last message, which is this reply

  abortCtl = new AbortController();
  let queued = false, error = null, first = true;
  const paint = () => {
    queued = false;
    fillBody(body, turn);
    messagesEl.scrollTop = messagesEl.scrollHeight;
  };

  try {
    await streamGemini(abortCtl.signal, (t) => {
      if (cont && first) { // keep a sentence break between the old text and the new
        first = false;
        if (/[.!?:"”)]$/.test(base) && /^[A-Za-z0-9]/.test(t)) t = " " + t;
      }
      turn.parts[0].text += t;
      if (!queued) { queued = true; requestAnimationFrame(paint); }
    }, cont);
  } catch (err) {
    if (err.name !== "AbortError") error = err; // AbortError = the Stop button
  }
  abortCtl = null;

  if (!cont && !turn.parts[0].text) {
    history.pop(); // nothing came back: drop the empty reply
    const last = history.pop();
    trimSummaries(history.length);
    if (last?.role === "user") { // give the question (and images) back to the input
      promptEl.value = last.parts[0].text;
      attachments = imagesOf(last).map((p) => ({ ...p.inlineData }));
      renderAttachments();
      fit(promptEl);
    }
  }
  if (!cont && !error && turn.parts[0].text) await maybeSummarize();
  setBusy(false);
  save();
  render();
  if (error) {
    messagesEl.appendChild(h("div", "msg error", error.message));
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }
  promptEl.focus();
}

function setBusy(v) {
  busy = v;
  sendBtn.textContent = v ? "Stop" : "Send";
  sendBtn.classList.toggle("stop", v);
  updateButtons();
  messagesEl.querySelectorAll(".act.guarded").forEach((b) => (b.disabled = v));
  renderChats(); // locks or unlocks the chat list
}

/* ---------- Input ---------- */

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (busy) { abortCtl?.abort(); return; } // the button reads "Stop" while busy
  const text = promptEl.value.trim();
  if (!text && !attachments.length) return;
  promptEl.value = "";
  promptEl.style.height = "auto";
  const images = attachments.map((a) => ({ inlineData: { mimeType: a.mimeType, data: a.data } }));
  attachments = [];
  renderAttachments();
  history.push({ role: "user", parts: [{ text }, ...images] });

  const c = activeChat();
  if (c && c.title === DEFAULT_TITLE) { // name a new chat after its first message
    const first = text.split("\n")[0] || "Image";
    c.title = first.length > 40 ? first.slice(0, 40) + "…" : first;
    c.auto = true;
  }
  save();
  render();
  await generate();
});

regenBtn.addEventListener("click", async () => {
  if (busy || !history.length) return;
  if (history[history.length - 1].role === "model") history.pop();
  trimSummaries(history.length);
  save();
  if (history[history.length - 1]?.role !== "user") { render(); return; }
  render();
  await generate();
});

contBtn.addEventListener("click", async () => {
  if (contBtn.disabled) return;
  await generate(true);
});

/* ---------- Image attachments ---------- */

// Shrinks to at most 1024px and re-encodes as JPEG so saved chats stay small.
async function toJpeg(file) {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, 1024 / Math.max(bmp.width, bmp.height));
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(bmp.width * scale));
  c.height = Math.max(1, Math.round(bmp.height * scale));
  const g = c.getContext("2d");
  g.fillStyle = "#fff"; // JPEG has no transparency
  g.fillRect(0, 0, c.width, c.height);
  g.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close?.();
  return { mimeType: "image/jpeg", data: c.toDataURL("image/jpeg", 0.82).split(",")[1] };
}

async function addFiles(files) {
  for (const f of files) {
    if (!f.type.startsWith("image/")) continue;
    if (attachments.length >= MAX_IMAGES) { showNotice(`You can attach up to ${MAX_IMAGES} images per message.`); break; }
    try { attachments.push(await toJpeg(f)); }
    catch { showNotice(`Couldn't read "${f.name || "image"}".`); }
  }
  renderAttachments();
}

function renderAttachments() {
  attachmentsEl.innerHTML = "";
  attachmentsEl.hidden = !attachments.length;
  attachments.forEach((a, i) => {
    const box = h("div", "thumb");
    const img = h("img");
    img.src = `data:${a.mimeType};base64,${a.data}`;
    img.alt = "Attachment";
    const x = h("button", "", "✕");
    x.type = "button"; x.title = "Remove"; x.setAttribute("aria-label", "Remove image");
    x.addEventListener("click", () => { attachments.splice(i, 1); renderAttachments(); });
    box.append(img, x);
    attachmentsEl.append(box);
  });
}

attachBtn.addEventListener("click", () => fileEl.click());
fileEl.addEventListener("change", async () => { await addFiles([...fileEl.files]); fileEl.value = ""; });
promptEl.addEventListener("paste", (e) => {
  const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith("image/"));
  if (files.length) { e.preventDefault(); addFiles(files); }
});

promptEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); if (!busy) form.requestSubmit(); }
});
promptEl.addEventListener("input", () => fit(promptEl));

$("clear").addEventListener("click", () => {
  if (busy || !history.length) return;
  if (!confirm("Clear all messages in this chat?")) return;
  history.length = 0;
  activeChat().summaries = [];
  save();
  render();
});

/* ---------- Character library ---------- */
// Saved characters can be copied into any chat. A copy is independent: changing the
// library later doesn't change chats that already use it.

const libList = $("libList"), libCount = $("libCount");

function renderLibrary() {
  libList.innerHTML = "";
  libCount.textContent = library.length ? `(${library.length})` : "";
  if (!library.length) libList.append(h("li", "lib-empty", "No saved characters yet. Write one above, then press “Save to library”."));
  [...library].sort((a, b) => a.name.localeCompare(b.name)).forEach((e) => {
    const li = h("li", "lib-row");
    const info = h("div", "lib-info");
    info.append(h("strong", "", e.name), h("span", "", e.text.replace(/\s+/g, " ").slice(0, 70) + (e.text.length > 70 ? "…" : "")));
    const acts = h("div", "lib-actions");
    const use1 = button("Gemini", () => useCharacter(e, "character"), "ghost");
    use1.title = "Use as Gemini's character in this chat";
    const use2 = button("Me", () => useCharacter(e, "userCharacter"), "ghost");
    use2.title = "Use as my character in this chat";
    acts.append(use1, use2, button("Rename", () => renameCharacter(e), "ghost"), button("Delete", () => deleteCharacter(e), "ghost"));
    li.append(info, acts);
    libList.append(li);
  });
}

function saveToLibrary(field) {
  const text = (field === "character" ? charText : userCharText).value.trim();
  if (!text) { showNotice("Write a character first, then save it."); return; }
  const name = (prompt("Name for this character", text.split(/[.\n,;:]/)[0].slice(0, 30).trim()) || "").trim().slice(0, 60);
  if (!name) return;
  const existing = library.find((l) => l.name.toLowerCase() === name.toLowerCase());
  if (existing) {
    if (!confirm(`“${existing.name}” is already in the library. Replace it?`)) return;
    existing.text = text;
    existing.updated = Date.now();
  } else {
    library.push({ id: uid(), name, text, updated: Date.now() });
  }
  saveLibrary();
  renderLibrary();
  showNotice(`Saved “${name}” to the library.`, "info");
}

function useCharacter(entry, field) {
  const c = activeChat();
  if (!c) return;
  const el = field === "character" ? charText : userCharText;
  if (el.value.trim() && el.value.trim() !== entry.text.trim()
      && !confirm(`Replace the current text with “${entry.name}”?`)) return;
  el.value = entry.text;
  c[field] = entry.text;
  c.updated = Date.now();
  queueChatSave();
  showNotice(`“${entry.name}” is now ${field === "character" ? "Gemini's" : "your"} character in this chat.`
    + (charToggle.checked ? "" : " Switch Character on in the header to send it."), "info");
}

function renameCharacter(entry) {
  const name = (prompt("Rename character", entry.name) || "").trim().slice(0, 60);
  if (!name || name === entry.name) return;
  if (library.some((l) => l !== entry && l.name.toLowerCase() === name.toLowerCase())) { showNotice("There's already a character with that name."); return; }
  entry.name = name;
  entry.updated = Date.now();
  saveLibrary();
  renderLibrary();
}

function deleteCharacter(entry) {
  if (!confirm(`Delete “${entry.name}” from the library? Chats that already use it keep their copy.`)) return;
  library = library.filter((l) => l !== entry);
  saveLibrary();
  renderLibrary();
}

function mergeLibrary(mine, theirs) {
  const map = new Map(mine.map((e) => [e.id, e]));
  for (const e of Array.isArray(theirs) ? theirs : []) {
    if (!e || typeof e.text !== "string" || !e.name) continue;
    const x = { id: String(e.id || uid()), name: String(e.name).slice(0, 60), text: e.text, updated: Number(e.updated) || 0 };
    const cur = map.get(x.id);
    if (!cur || x.updated > cur.updated) map.set(x.id, x);
  }
  return [...map.values()];
}

$("saveAiChar").addEventListener("click", () => saveToLibrary("character"));
$("saveUserChar").addEventListener("click", () => saveToLibrary("userCharacter"));

/* ---------- Lorebook ---------- */
// Notes about the story's world, kept per chat. Entries with trigger words are only sent
// while one of the words shows up in the last few messages; the rest are always sent.

const loreBtn = $("loreBtn"), lorePanel = $("lorePanel"), loreList = $("loreList"), loreStatus = $("loreStatus");

loreBtn.addEventListener("click", () => {
  const opening = lorePanel.hidden;
  lorePanel.hidden = !opening;
  loreBtn.textContent = opening ? "Lorebook ▴" : "Lorebook ▾";
  loreBtn.setAttribute("aria-expanded", String(opening));
});

function activeLore() {
  const c = activeChat();
  if (!c || !c.lore) return [];
  const recent = history.slice(-8).map((t) => t.parts[0].text).join("\n").toLowerCase();
  return c.lore.filter((e) => {
    if (!e.on || !e.text.trim()) return false;
    const keys = e.keys.split(",").map((k) => k.trim().toLowerCase()).filter(Boolean);
    return !keys.length || keys.some((k) => recent.includes(k));
  });
}

function renderLoreStatus() {
  const c = activeChat();
  const total = (c?.lore || []).filter((e) => e.on && e.text.trim()).length;
  loreStatus.textContent = (c?.lore || []).length
    ? `${activeLore().length} of ${total} switched-on entries are being sent right now`
    : "No entries yet";
}

function loreChanged() {
  const c = activeChat();
  if (c) { c.updated = Date.now(); queueChatSave(); }
  renderLoreStatus();
}

function renderLore() {
  loreList.innerHTML = "";
  const c = activeChat();
  for (const e of c?.lore || []) {
    const row = h("div", "lore-entry" + (e.on ? "" : " off"));

    const title = h("input");
    title.type = "text"; title.placeholder = "Title (e.g. Captain Reyes)"; title.value = e.title;
    title.addEventListener("input", () => { e.title = title.value; loreChanged(); });

    const sw = h("label", "toggle");
    const cb = h("input");
    cb.type = "checkbox"; cb.checked = e.on;
    cb.addEventListener("change", () => { e.on = cb.checked; row.classList.toggle("off", !e.on); loreChanged(); });
    sw.append(cb, " On");

    const del = button("✕", () => {
      if (!confirm(`Delete the entry “${e.title || "untitled"}”?`)) return;
      c.lore = c.lore.filter((x) => x !== e);
      loreChanged();
      renderLore();
    }, "ghost");
    del.title = "Delete entry";

    const top = h("div", "lore-top");
    top.append(title, sw, del);

    const keys = h("input");
    keys.type = "text"; keys.placeholder = "Trigger words, comma-separated (empty = always sent)"; keys.value = e.keys;
    keys.addEventListener("input", () => { e.keys = keys.value; loreChanged(); });

    const text = h("textarea");
    text.rows = 3; text.placeholder = "What Gemini should know…"; text.value = e.text;
    text.addEventListener("input", () => { e.text = text.value; loreChanged(); });

    row.append(top, keys, text);
    loreList.append(row);
  }
  renderLoreStatus();
}

$("loreAdd").addEventListener("click", () => {
  const c = activeChat();
  if (!c) return;
  c.lore.push({ id: uid(), title: "", keys: "", text: "", on: true });
  loreChanged();
  renderLore();
  loreList.lastElementChild?.querySelector("input")?.focus();
});

/* ---------- Download this chat: text, Markdown, PDF ---------- */

const todayStr = () => new Date().toISOString().slice(0, 10);
const safeName = (s) => s.replace(/[\\/:*?"<>|\u0000-\u001f…]+/g, "").trim().slice(0, 40) || "chat"; // keeps accented and non-Latin letters
const who = (t) => (t.role === "user" ? "You" : "Gemini");
const imgNote = (t) => (t.parts.length > 1 ? `[${t.parts.length - 1} image${t.parts.length > 2 ? "s" : ""} attached]` : "");

function downloadFile(name, data, type) {
  const a = h("a");
  a.href = URL.createObjectURL(new Blob([data], { type }));
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function chatAsText(c) {
  const out = [c.title, `Exported ${todayStr()}`, ""];
  for (const t of c.history) {
    out.push(who(t) + ":");
    if (imgNote(t)) out.push(imgNote(t));
    if (t.parts[0].text.trim()) out.push(t.parts[0].text.trim());
    out.push("");
  }
  return out.join("\n");
}

function chatAsMarkdown(c) {
  const out = [`# ${c.title}`, "", `_Exported ${todayStr()}_`, ""];
  for (const t of c.history) {
    out.push(`### ${who(t)}`, "");
    if (imgNote(t)) out.push(`_${imgNote(t)}_`, "");
    if (t.parts[0].text.trim()) out.push(t.parts[0].text.trim(), "");
    out.push("---", "");
  }
  return out.join("\n");
}

// A small PDF writer: A4 pages, built-in Helvetica and Courier, no libraries. Those fonts
// cover Western European text. Anything else (emoji, other scripts) shows as "?".
const W_REG = [278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584,761,556,556,222,556,333,1000,556,556,333,1000,667,333,1000,556,611,556,556,222,222,333,333,350,556,1000,333,1000,500,333,944,556,500,667,278,333,556,556,556,556,260,556,333,737,370,556,584,333,737,333,400,584,333,333,333,556,537,278,333,333,365,556,834,834,834,611,667,667,667,667,667,667,1000,722,667,667,667,667,278,278,278,278,722,722,778,778,778,778,778,584,778,722,722,722,722,667,667,611,556,556,556,556,556,556,889,500,556,556,556,556,278,278,278,278,556,556,556,556,556,556,556,584,611,556,556,556,556,500,556,500];
const W_BOLD = [278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,389,280,389,584,761,556,556,278,556,500,1000,556,556,333,1000,667,333,1000,556,611,556,556,278,278,500,500,350,556,1000,333,1000,556,333,944,556,500,667,278,333,556,556,556,556,280,556,333,737,370,556,584,333,737,333,400,584,333,333,333,611,556,278,333,333,365,556,834,834,834,611,722,722,722,722,722,722,1000,722,667,667,667,667,278,278,278,278,722,722,778,778,778,778,778,584,778,722,722,722,722,667,667,611,556,556,556,556,556,556,889,556,556,556,556,556,278,278,278,278,611,611,611,611,611,611,611,584,611,611,611,611,611,556,611,556];
const PDF_EXTRA = "€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ"; // Windows-1252 bytes 0x80-0x9F
let pdfLost = 0;

// Text to a string whose character codes are Windows-1252 bytes.
function winBytes(s) {
  let out = "";
  for (const ch of s.replace(/\t/g, "    ").replace(/\u00a0/g, " ").replace(/→/g, "->").replace(/←/g, "<-")) {
    const c = ch.codePointAt(0);
    if ((c >= 32 && c <= 126) || (c >= 160 && c <= 255)) out += ch;
    else if (ch.length === 1 && PDF_EXTRA.includes(ch)) out += String.fromCharCode(128 + PDF_EXTRA.indexOf(ch));
    else if (c === 0x200b || c === 0x200c || c === 0x200d || c === 0xfe0f || c === 10 || c === 13) continue;
    else { out += "?"; pdfLost++; }
  }
  return out;
}
const utf16hex = (s) => { let x = "FEFF"; for (let i = 0; i < s.length; i++) x += s.charCodeAt(i).toString(16).padStart(4, "0").toUpperCase(); return x; };
const pdfStr = (s) => s.replace(/[\\()]/g, "\\$&").replace(/[^\x20-\x7e]/g, (m) => "\\" + m.charCodeAt(0).toString(8).padStart(3, "0"));
const charW = (code, font) => (font === 3 ? 600 : code < 32 ? 0 : (font === 2 ? W_BOLD : W_REG)[code - 32] ?? 556);
const strW = (s, font, size) => { let w = 0; for (let i = 0; i < s.length; i++) w += charW(s.charCodeAt(i), font); return (w * size) / 1000; };
const plainInline = (s) => s
  .replace(/\*\*(.+?)\*\*|__(.+?)__/g, (_, a, b) => a ?? b)
  .replace(/`([^`]+)`/g, "$1")
  .replace(/(^|[^*])\*([^*\s][^*]*?)\*(?!\*)/g, "$1$2")
  .replace(/~~(.+?)~~/g, "$1")
  .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, "$1 ($2)");

function wrapLine(s, font, size, width) {
  const out = [];
  let cur = "";
  for (let w of s.split(" ")) {
    while (strW(w, font, size) > width) { // a single word wider than the line
      let i = 1;
      while (i < w.length && strW(w.slice(0, i + 1), font, size) <= width) i++;
      if (cur) { out.push(cur); cur = ""; }
      out.push(w.slice(0, i));
      w = w.slice(i);
    }
    const t = cur ? cur + " " + w : w;
    if (!cur || strW(t, font, size) <= width) cur = t; else { out.push(cur); cur = w; }
  }
  out.push(cur);
  return out;
}

function buildPdf(c) {
  pdfLost = 0;
  const PW = 595.28, PH = 841.89, M = 56, W = PW - 2 * M;
  const pages = [];
  let ops = [], y = PH - M;
  const newPage = () => { pages.push(ops); ops = []; y = PH - M; };
  const gap = (n) => { y -= n; };

  // parts: [[text, font, size, x], ...] drawn on one line
  function put(parts) {
    const lead = parts[0][2] * 1.35;
    if (y - lead < M) newPage();
    y -= lead;
    for (const [s, font, size, x] of parts) ops.push(`BT /F${font} ${size} Tf ${x.toFixed(2)} ${y.toFixed(2)} Td (${pdfStr(s)}) Tj ET`);
  }
  function block(text, font, size, indent, bullet) {
    const hang = bullet ? 16 : 0;
    wrapLine(winBytes(text), font, size, (W - indent - hang) * 0.98).forEach((ln, i) => {
      const parts = [[ln, font, size, M + indent + hang]];
      if (i === 0 && bullet) parts.unshift([winBytes(bullet), font, size, M + indent]);
      put(parts);
    });
  }
  function codeLine(raw) {
    const s = winBytes(raw), max = Math.floor((W - 12) / (0.6 * 9));
    for (let i = 0; i === 0 || i < s.length; i += max) put([[s.slice(i, i + max), 3, 9, M + 12]]);
  }
  function modelBody(text) {
    let inCode = false;
    for (const raw of text.replace(/\r/g, "").split("\n")) {
      let m;
      if (/^\s*```/.test(raw)) { inCode = !inCode; gap(2); continue; }
      if (inCode) { codeLine(raw); continue; }
      if (!raw.trim()) { gap(5); continue; }
      if ((m = raw.match(/^(#{1,6})\s+(.*)$/))) { gap(4); block(plainInline(m[2]), 2, m[1].length === 1 ? 14 : m[1].length === 2 ? 13 : 11.5, 0); continue; }
      if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(raw)) { gap(4); continue; }
      if ((m = raw.match(/^(\s*)[-*+]\s+(.*)$/))) { block(plainInline(m[2]), 1, 10.5, 8 + Math.min(m[1].length, 8) * 2, "•"); continue; }
      if ((m = raw.match(/^(\s*)(\d+\.)\s+(.*)$/))) { block(plainInline(m[3]), 1, 10.5, 8 + Math.min(m[1].length, 8) * 2, m[2]); continue; }
      if ((m = raw.match(/^>\s?(.*)$/))) { block(plainInline(m[1]), 1, 10.5, 14); continue; }
      block(plainInline(raw), 1, 10.5, 0);
    }
  }
  function userBody(text) {
    for (const ln of text.replace(/\r/g, "").split("\n")) { if (ln.trim()) block(ln, 1, 10.5, 0); else gap(5); }
  }

  put([[winBytes(c.title), 2, 18, M]]);
  put([[`Exported ${todayStr()}`, 1, 9, M]]);
  gap(6);
  for (const t of c.history) {
    if (y - 70 < M) newPage(); // don't leave a speaker's name alone at the bottom of a page
    gap(9);
    put([[who(t).toUpperCase(), 2, 8.5, M]]);
    if (imgNote(t)) block(imgNote(t), 1, 9, 0);
    if (t.parts[0].text.trim()) (t.role === "user" ? userBody : modelBody)(t.parts[0].text.trim());
  }
  pages.push(ops);

  // page numbers
  pages.forEach((p, i) => {
    const label = `${i + 1} / ${pages.length}`;
    p.push(`BT /F1 8 Tf ${((PW - strW(label, 1, 8)) / 2).toFixed(2)} 30 Td (${label}) Tj ET`);
  });

  // objects: 1 catalog, 2 page list, 3-5 fonts, then a page + its content for each page
  const font = (n) => `<< /Type /Font /Subtype /Type1 /BaseFont /${n} /Encoding /WinAnsiEncoding >>`;
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pages.map((_, i) => `${6 + 2 * i} 0 R`).join(" ")}] /Count ${pages.length} >>`,
    font("Helvetica"), font("Helvetica-Bold"), font("Courier"),
  ];
  pages.forEach((p, i) => {
    const content = p.join("\n");
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PW} ${PH}] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> >> /Contents ${7 + 2 * i} 0 R >>`);
    objs.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  });
  let out = "%PDF-1.4\n";
  const offsets = [];
  objs.forEach((o, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offsets.map((o) => String(o).padStart(10, "0") + " 00000 n \n").join("");
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R /Info << /Title <${utf16hex(c.title)}> >> >>\nstartxref\n${xref}\n%%EOF`;
  return Uint8Array.from(out, (ch) => ch.charCodeAt(0));
}

function downloadChat(kind) {
  const c = activeChat();
  if (!c || !c.history.length) { showNotice("This chat has no messages yet."); return; }
  const name = safeName(c.title);
  if (kind === "txt") downloadFile(`${name}.txt`, chatAsText(c), "text/plain;charset=utf-8");
  else if (kind === "md") downloadFile(`${name}.md`, chatAsMarkdown(c), "text/markdown;charset=utf-8");
  else {
    downloadFile(`${name}.pdf`, buildPdf(c), "application/pdf");
    if (pdfLost) showNotice(`PDF saved. ${pdfLost} character${pdfLost === 1 ? "" : "s"} (emoji or non-Latin letters) can't be shown in a PDF and appear as "?". Text and Markdown keep everything.`, "info");
  }
}
$("dlTxt").addEventListener("click", () => downloadChat("txt"));
$("dlMd").addEventListener("click", () => downloadChat("md"));
$("dlPdf").addEventListener("click", () => downloadChat("pdf"));

/* ---------- Export / Import ---------- */
// The file is the chat data as JSON, scrambled byte by byte with the key below (XOR).
// This only keeps the file from being readable at a glance: the key is part of this
// page's code, so anyone who has the page can unscramble the file.

const BACKUP_KEY = "JERUKBALI";
const BACKUP_MAGIC = [0x47, 0x43, 0x42, 0x31]; // "GCB1": marks the file as one of ours
const BACKUP_HEADER = BACKUP_MAGIC.length + 4;  // marker + a 4-byte checksum that catches damaged files
const BACKUP_SETTINGS = ["gemini_md", "gemini_sys_on", "gemini_sys_text", "gemini_char_on",
  "gemini_gen", "gemini_autosum", "gemini_model"]; // never the API key, theme or font

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(bytes) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function xorBytes(bytes, key) {
  const k = new TextEncoder().encode(key);
  const out = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) out[i] = bytes[i] ^ k[i % k.length];
  return out;
}

$("exportBtn").addEventListener("click", () => {
  const settings = {};
  for (const k of BACKUP_SETTINGS) { const v = store.get(k); if (v !== null) settings[k] = v; }
  const data = { app: "gemini-chat", v: 1, exportedAt: new Date().toISOString(), chats, library, settings };
  const plain = new TextEncoder().encode(JSON.stringify(data));
  const file = new Uint8Array(BACKUP_HEADER + plain.length);
  file.set(BACKUP_MAGIC, 0);
  new DataView(file.buffer).setUint32(BACKUP_MAGIC.length, crc32(plain)); // checksum of the original data
  file.set(xorBytes(plain, BACKUP_KEY), BACKUP_HEADER);

  const a = h("a");
  a.href = URL.createObjectURL(new Blob([file], { type: "application/octet-stream" }));
  a.download = `gemini-chats-${new Date().toISOString().slice(0, 10)}.gcbak`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  showNotice(`Exported ${chats.length} chat${chats.length === 1 ? "" : "s"}.`, "info");
});

$("importBtn").addEventListener("click", () => { if (!busy) $("importFile").click(); });
$("importFile").addEventListener("change", async () => {
  const input = $("importFile");
  const f = input.files && input.files[0];
  input.value = "";
  if (!f) return;
  if (busy) { showNotice("Wait for the current reply to finish, then import."); return; }
  try {
    const buf = new Uint8Array(await f.arrayBuffer());
    if (buf.length <= BACKUP_HEADER || BACKUP_MAGIC.some((b, i) => buf[i] !== b)) throw new Error("That isn't a backup file from this app.");
    const plain = xorBytes(buf.slice(BACKUP_HEADER), BACKUP_KEY);
    if (crc32(plain) !== new DataView(buf.buffer, buf.byteOffset).getUint32(BACKUP_MAGIC.length)) {
      throw new Error("Couldn't unscramble that file. It may be damaged.");
    }
    let data;
    try { data = JSON.parse(new TextDecoder().decode(plain)); }
    catch { throw new Error("Couldn't read that file. It may be damaged."); }
    const incoming = normalizeChats(data.chats);
    const settings = data.settings && typeof data.settings === "object" ? data.settings : {};
    const hasSettings = BACKUP_SETTINGS.some((k) => typeof settings[k] === "string");
    const hasLibrary = Array.isArray(data.library) && data.library.length > 0;
    if (!incoming.length && !hasSettings && !hasLibrary) throw new Error("That file has nothing to import.");

    const n = incoming.length;
    if (!confirm(`Import ${n} chat${n === 1 ? "" : "s"} from this file? Chats are merged, and the newer copy of any chat that exists in both is kept.`
      + (hasSettings ? " Your system prompt and generation settings will be replaced by the ones in the file." : "")
      + " The page will reload.")) return;

    const merged = new Map(chats.map((c) => [c.id, c]));
    for (const c of incoming) {
      const cur = merged.get(c.id);
      if (!cur || c.updated > cur.updated) merged.set(c.id, c);
    }
    const before = chats, beforeLibrary = library;
    chats = [...merged.values()];
    library = mergeLibrary(library, data.library);
    chats.forEach((c) => dirty.add(c.id));
    pendingKv.activeId = activeId || "";
    pendingKv.library = library;
    if (!(idb ? await flush() : persistLocal())) {
      chats = before;
      library = beforeLibrary;
      throw new Error("Couldn't import: this browser's storage would be full.");
    }
    for (const k of BACKUP_SETTINGS) if (typeof settings[k] === "string") store.set(k, settings[k]);
    location.reload();
  } catch (err) {
    showNotice(err.message);
  }
});

// Phones: the header controls live behind a Settings button.
$("settingsBtn").addEventListener("click", () => {
  const open = $("bar").classList.toggle("open");
  $("settingsBtn").setAttribute("aria-expanded", String(open));
});

/* ---------- Install as an app (PWA) ---------- */

// Chrome and Edge offer "Install app" through this event; the button appears when it can.
let installEvent = null;
addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  installEvent = e;
  $("installBtn").hidden = false;
});
addEventListener("appinstalled", () => { installEvent = null; $("installBtn").hidden = true; });
$("installBtn").addEventListener("click", async () => {
  if (!installEvent) return;
  installEvent.prompt();
  try { await installEvent.userChoice; } catch {}
  installEvent = null;
  $("installBtn").hidden = true;
});

// Works offline after the first visit. Only on http(s): opening the file directly skips this.
if ("serviceWorker" in navigator && /^https?:$/.test(location.protocol)) {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}
// Asks the browser not to clear your chats when it needs space (installed apps are usually granted this).
try { navigator.storage?.persist?.()?.catch?.(() => {}); } catch {}

boot();
