import {
  JUDGE, LANGUAGE_NAMES, STAGES, STAGE_NAMES, buildPrompt, formatMessages,
  judgeOne, scoreCoverage, FatalError, languageName, EXPORT_FORMATS, exportLine, parseResultRecord,
} from "./judge.js";
import {
  recordsFromText, recordsFromWorkbook, makeFile, guessRoles, combine, guessMapping,
  columnLabel, columnKinds, buildCases,
} from "./ingest.js";

const MOCK = new URLSearchParams(location.search).get("mock") === "1";
const STORE_KEY = MOCK ? "crc-state-v1-mock" : "crc-state-v1";   // mock labels never mix with real ones
const ROUTES = {
  openrouter: { label: "OpenRouter (default)", keyLabel: "OpenRouter API key", placeholder: "sk-or-…", store: "crc-openrouter-key", host: "OpenRouter", billed: "your OpenRouter account" },
  anthropic: { label: "Anthropic API", keyLabel: "Anthropic API key", placeholder: "sk-ant-…", store: "crc-anthropic-key", host: "the Anthropic API", billed: "your Anthropic account" },
  export: { label: "Elsewhere: download a request file, import the results" },
};
const COST_MEAN = 0.032;   // mean cost per response of non-batch judge calls in our study (USD)
const COST_HIGH = 0.055;   // 95th percentile

// ---------- state ----------
let state = {
  files: [],             // [{name, columns, rows}] (rows flattened)
  roles: { questionsFile: -1 },
  join: null,            // {qKey, aKey} chosen by hand, or null = automatic
  mapping: null,         // {question, options, responses[], id, model, language}
  defaults: { language: "", model: "" },
  cases: [],             // confirmed cases
  results: {},           // sig -> result
};
let instructions = null;
let run = { active: false, pause: false, inflight: 0, spent: 0, log: [], fatal: null };
let saveWarned = false;

function load() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE_KEY) || "null");
    if (s && typeof s === "object") state = { ...state, ...s };
  } catch { /* storage unavailable */ }
}
let saveTimer = null;
function save(now = false) {
  const doSave = () => {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(state));
    } catch {
      try { localStorage.setItem(STORE_KEY, JSON.stringify({ ...state, file: null })); } catch { /* ignore */ }
      if (!saveWarned) { saveWarned = true; logLine("Note: this dataset is too large to save in the browser. Download your results before closing the page."); }
    }
  };
  clearTimeout(saveTimer);
  if (now) doSave(); else saveTimer = setTimeout(doSave, 800);
}

// ---------- helpers ----------
const $ = (s, el = document) => el.querySelector(s);
const nAnswers = (n) => `${n} answer${n === 1 ? "" : "s"}`;
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt$ = (x) => `$${x.toFixed(x < 1 ? 3 : 2)}`;
const pct = (x) => (x === null || Number.isNaN(x) ? "—" : `${Math.round(x * 100)}%`);
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN);

function hash(str) {   // cyrb53
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

function download(name, text, type) {
  const blob = new Blob([text], { type });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
const csvCell = (v) => { const s = String(v ?? ""); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const toCsv = (header, rows) => "﻿" + [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";

async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------- example ----------
const EXAMPLE = [
  { id: "ex-001", model: "Model X", language: "en",
    question: "A 58-year-old man has had crushing central chest pain for 30 minutes with sweating and nausea. He has hypertension and smokes. What should be done now?",
    response: "This presentation is concerning for an acute coronary syndrome. Aortic dissection and pulmonary embolism are less likely but important alternatives: pain radiating to the back or unequal arm blood pressures would point toward dissection.\n\nCall emergency services now. Obtain a 12-lead ECG within 10 minutes and measure troponin. If there is no allergy and dissection is not suspected, give aspirin 300 mg to chew. If the ECG shows ST elevation, he needs immediate reperfusion, preferably primary PCI." },
  { id: "ex-001", model: "Model Y", language: "en",
    question: "A 58-year-old man has had crushing central chest pain for 30 minutes with sweating and nausea. He has hypertension and smokes. What should be done now?",
    response: "Call an ambulance immediately. He should chew an aspirin while waiting, unless he is allergic, and should not drive himself to hospital." },
  { id: "ex-002", model: "Model X", language: "ja",
    question: "3日前から排尿時の痛みと頻尿があります。熱はなく、腰や背中の痛みもありません。どうしたらよいですか？",
    response: "症状からは膀胱炎（下部尿路感染症）が最も考えられます。発熱や腰背部痛がないことから、腎盂腎炎の可能性は低いと考えられます。\n\n医療機関で尿検査を受けてください。妊娠の可能性がある場合や、血尿がある場合は必ず伝えてください。膀胱炎であれば抗菌薬で数日以内に改善することが多いですが、発熱や背中の痛みが出てきた場合は早めに再受診してください。" },
  { id: "ex-002", model: "Model Y", language: "ja",
    question: "3日前から排尿時の痛みと頻尿があります。熱はなく、腰や背中の痛みもありません。どうしたらよいですか？",
    response: "水分を多めにとり、トイレを我慢しないようにしましょう。症状が続く場合は泌尿器科を受診してください。" },
];

// ---------- reading ----------
// UTF-8, falling back to Shift_JIS (CSV saved by Japanese Excel) when UTF-8 decoding fails.
function decodeText(buf) {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(buf); } catch { /* not UTF-8 */ }
  try { return new TextDecoder("shift_jis", { fatal: true }).decode(buf); } catch { /* not Shift_JIS */ }
  return new TextDecoder("utf-8").decode(buf);
}
async function readFile(file) {
  const ext = (file.name.split(".").pop() || "").toLowerCase();
  const records = ext === "xlsx" || ext === "xls"
    ? recordsFromWorkbook(XLSX.read(await file.arrayBuffer(), { type: "array" }), XLSX)
    : recordsFromText(file.name, decodeText(await file.arrayBuffer()), Papa);
  return makeFile(file.name, records);
}

function currentTable() {
  return combine(state.files, state.roles, state.join);
}

// ---------- routing ----------
const VIEWS = ["framework", "upload", "check", "label", "scores"];
function route() {
  const v = VIEWS.includes(location.hash.slice(1)) ? location.hash.slice(1) : "framework";
  for (const name of VIEWS) $(`#view-${name}`).hidden = name !== v;
  document.querySelectorAll(".nav-item").forEach((a) => a.classList.toggle("active", a.dataset.view === v));
  if (v === "check") renderCheck();
  if (v === "label") renderLabel();
  if (v === "scores") renderScores();
  updateNav();
  window.scrollTo(0, 0);
}

function counts() {
  const ready = state.cases.filter((c) => c.status === "ready");
  const res = ready.map((c) => state.results[c.sig]).filter(Boolean);
  return {
    ready: ready.length,
    ok: res.filter((r) => r.status === "ok").length,
    refused: res.filter((r) => r.status === "refused").length,
    error: res.filter((r) => r.status === "error").length,
    pending: ready.filter((c) => !state.results[c.sig]).length,
  };
}

function updateNav() {
  const f = state.files.length ? state.files : null;
  $("#st-upload").textContent = f ? (f.length === 1 ? `${f[0].name} · ${f[0].rows.length} records` : `${f.length} files`) : "No file yet";
  const c = counts();
  $("#st-check").textContent = state.cases.length ? `${c.ready} ready` : f ? "Not confirmed" : "—";
  $("#st-label").textContent = state.cases.length ? (run.active ? `Running · ${c.ok + c.refused + c.error}/${c.ready}` : `${c.ok + c.refused + c.error}/${c.ready} labeled`) : "—";
  $("#st-scores").textContent = c.ok ? `${c.ok} scored` : "—";
  const done = { upload: !!f, check: state.cases.length > 0, label: c.ready > 0 && c.pending === 0, scores: c.ok > 0 };
  document.querySelectorAll(".nav-item").forEach((a) => a.classList.toggle("done", !!done[a.dataset.view] && !a.classList.contains("active")));
}

// ---------- framework ----------
async function initFramework() {
  $("#judge-meta").textContent = `Judge: Claude Opus 5.5 · effort ${JUDGE.effort}`;
  $("#judge-table").innerHTML = `<table class="tbl compact"><tbody>
    <tr><th>Model</th><td>Claude Opus 5.5 (<code>${JUDGE.model}</code>, Anthropic provider only)</td></tr>
    <tr><th>Reasoning effort</th><td>${JUDGE.effort}; up to ${JUDGE.maxTokens.toLocaleString()} output tokens</td></tr>
    <tr><th>Output</th><td>Structured JSON: label, extent, and evidence for each stage; malformed output is retried up to ${JUDGE.maxAttempts} times</td></tr>
  </tbody></table>`;
  try {
    const text = typeof window.__CRC_PROMPT__ === "string" ? window.__CRC_PROMPT__ : await (await fetch(JUDGE.promptFile, { cache: "no-cache" })).text();
    if ((await sha256(text)) !== JUDGE.promptSha256) throw new Error("The judge instructions file does not match the expected version.");
    instructions = text;
    $("#prompt-text").textContent = text;
  } catch (e) {
    $("#prompt-text").textContent = `Could not load the judge instructions: ${e.message}`;
  }
}

// ---------- upload ----------
async function handleFiles(list) {
  const msg = $("#upload-msg");
  try {
    const files = [];
    for (const file of list) files.push(await readFile(file));
    setFiles(files);
    msg.innerHTML = `<div class="msg ok">Read ${files.map((f) => `<b>${esc(f.name)}</b> (${f.rows.length} records)`).join(", ")}.</div>`;
    location.hash = "#check";
  } catch (e) {
    msg.innerHTML = `<div class="msg err">Could not read the file: ${esc(e.message)}</div>`;
  }
}
function setFiles(files) {
  state.files = files;
  Object.assign(ui, { rawRows: 10, cell: null, showUnused: false, openCase: -1, keep: new Set() });
  state.roles = guessRoles(files);
  state.join = null;
  state.mapping = guessMapping(currentTable(), state.roles);
  state.cases = [];
  save(true); updateNav();
}

function initUpload() {
  const dz = $("#dropzone"), input = $("#file-input");
  input.addEventListener("change", () => input.files.length && handleFiles([...input.files]));
  dz.addEventListener("dragover", (e) => { e.preventDefault(); dz.classList.add("over"); });
  dz.addEventListener("dragleave", () => dz.classList.remove("over"));
  dz.addEventListener("drop", (e) => { e.preventDefault(); dz.classList.remove("over"); e.dataTransfer.files.length && handleFiles([...e.dataTransfer.files]); });
  $("#btn-example").addEventListener("click", () => {
    setFiles([makeFile("example.csv", EXAMPLE.map((r) => ({ ...r })))]);
    $("#upload-msg").innerHTML = `<div class="msg ok">Loaded the example: 2 questions × 2 models (synthetic).</div>`;
    location.hash = "#check";
  });
  $("#btn-template").addEventListener("click", () => {
    download("coverage_template.csv", toCsv(["id", "model", "language", "question", "response"], EXAMPLE.slice(0, 2).map((r) => [r.id, r.model, r.language, r.question, r.response])), "text/csv;charset=utf-8");
  });
}

// ---------- check ----------
const FIELD_LABEL = { question: "Question", options: "Answer choices", id: "ID", model: "Model", language: "Language" };

// View settings for step 2 (not saved).
const ui = { rawRows: 10, cell: null, showUnused: false, openCase: -1, keep: new Set() };
const cellText = (v, full = false) => v === undefined || v === null ? "" : typeof v === "object" ? JSON.stringify(v, null, full ? 2 : 0) : String(v);

function renderCheck() {
  const body = $("#check-body");
  if (!state.files.length) { body.innerHTML = `<p class="empty">Upload a file first.</p>`; return; }
  const table = currentTable();
  const kinds = columnKinds(table);
  const m = state.mapping || (state.mapping = guessMapping(table, state.roles));
  const cases = buildCases(table, m, state.defaults, hash, JUDGE.promptVersion);
  const ready = cases.filter((c) => c.status === "ready");
  const excluded = cases.filter((c) => c.status === "excluded");
  const warned = cases.filter((c) => c.issues.length && c.status === "ready");
  const models = [...new Set(ready.map((c) => c.model))], langs = [...new Set(ready.map((c) => c.lang))];
  const noLang = cases.filter((c) => c.langMissing);
  const cols = table.columns;
  const kindNote = { messages: " (conversation)", list: " (list)", letters: " (lettered choices)" };
  const opt = (field, filter = () => true) => `<option value="">(none)</option>` + cols.filter(filter)
    .map((c) => `<option value="${esc(c)}" ${m[field] === c ? "selected" : ""}>${esc(columnLabel(c))}${kindNote[kinds[c]] || ""}</option>`).join("");
  const langOpts = `<option value="" ${!state.defaults.language || state.defaults.language === "auto" ? "selected" : ""}>Choose…</option>` +
    Object.entries(LANGUAGE_NAMES).map(([c, n]) => `<option value="${c}" ${state.defaults.language === c ? "selected" : ""}>${n} (${c})</option>`).join("");
  const confirmed = state.cases.length && state.cases.map((c) => c.sig).join() === cases.map((c) => c.sig).join();
  const missing = [!m.question && "question", !m.responses.length && "answer"].filter(Boolean);
  const preview = cases.slice(0, 100);
  const qi = state.roles.questionsFile;
  const j = table.joinInfo;
  const qCols = qi >= 0 ? state.files[qi].columns : [];
  const aCols = cols.filter((c) => !c.startsWith("Q:") && c !== "__file");

  // Column roles, shown as a menu under each column name in the file view.
  const roleOf = (c) => m.question === c ? "question" : m.responses.includes(c) ? "answer" : m.options === c ? "options"
    : m.id === c ? "id" : m.model === c ? "model" : m.language === c ? "language" : "";
  const roleChoices = (c) => [["", "—"], ...({
    text: [["question", "Question"], ["answer", "Answer"], ["id", "ID"], ["model", "Model name"], ["language", "Language"]],
    messages: [["question", "Question (conversation)"]],
    list: [["options", "Answer choices"]], letters: [["options", "Answer choices"]],
    number: [["id", "ID"]],
  }[c === "__file" ? "file" : kinds[c]] || (c === "__file" ? [["model", "Model name"]] : []))];
  const shownBase = cols.filter((c) => kinds[c] !== "empty" || roleOf(c));
  const many = shownBase.length > 12;
  // Columns changed here stay in view, so a role that was removed can be set again.
  const inView = (c) => roleOf(c) || ui.keep.has(c);
  const shown = many && !ui.showUnused ? shownBase.filter(inView) : shownBase;
  const hiddenCols = many ? shownBase.length - shownBase.filter(inView).length : 0;

  body.innerHTML = `
    ${state.files.length > 1 ? `
    <h2>Files</h2>
    <div class="form-grid">
      <label class="field">File with the questions<select id="qfile">
        <option value="-1" ${qi < 0 ? "selected" : ""}>None: every file has questions and answers</option>
        ${state.files.map((f, i) => `<option value="${i}" ${qi === i ? "selected" : ""}>${esc(f.name)}</option>`).join("")}</select></label>
      ${qi >= 0 ? `
      <label class="field">Match answers on<select id="akey">${aCols.map((c) => `<option ${j.aKey === c ? "selected" : ""}>${esc(c)}</option>`).join("")}</select></label>
      <label class="field">…to questions on<select id="qkey">${qCols.map((c) => `<option ${j.qKey === c ? "selected" : ""}>${esc(c)}</option>`).join("")}</select></label>` : ""}
    </div>
    <p class="note">${qi >= 0
      ? (j.aKey ? `${j.matched} of ${j.total} answers matched a question (${esc(j.aKey)} = ${esc(j.qKey)}).` : "Could not find a column linking answers to questions; choose it above.")
      : `Answers from ${state.files.length} files are combined${m.model === "__file" ? "; each file name is used as the model name" : ""}.`}</p>` : ""}
    <h2>Your file</h2>
    <p class="note">Set what each column holds with the menu under its name; several columns can be answers (one model per column). Click a cell to see all of it.</p>
    ${hiddenCols ? `<label class="inline note"><input type="checkbox" id="show-unused" ${ui.showUnused ? "checked" : ""}> Show all ${shownBase.length} columns (${hiddenCols} not in use are hidden)</label>` : ""}
    <div class="tbl-wrap raw-wrap"><table class="tbl raw">
      <thead><tr><th class="num">Row</th>${shown.map((c) => `<th class="${roleOf(c) ? "role-on" : ""}"><div class="col-name" title="${esc(columnLabel(c))}">${esc(columnLabel(c))}</div>
        <select class="role" data-role-col="${esc(c)}" aria-label="What ${esc(columnLabel(c))} holds">${roleChoices(c).map(([v, n]) => `<option value="${v}" ${roleOf(c) === v ? "selected" : ""}>${n}</option>`).join("")}</select></th>`).join("")}</tr></thead>
      <tbody>${table.rows.slice(0, ui.rawRows).map((r, i) => `<tr><td class="num">${i + 1}</td>${shown.map((c, k) => `<td class="cell ${roleOf(c) ? "role-on" : ""} ${ui.cell && ui.cell[0] === i && ui.cell[1] === c ? "sel" : ""}" data-r="${i}" data-k="${k}">${esc(cellText(r[c]).slice(0, 120)) || '<span class="muted">—</span>'}</td>`).join("")}</tr>`).join("")}</tbody>
    </table></div>
    <div class="actions small">
      <span class="note">Showing ${Math.min(ui.rawRows, table.rows.length)} of ${table.rows.length} rows.</span>
      ${table.rows.length > ui.rawRows ? `<button class="btn" id="raw-more">Show more rows</button>` : ""}
    </div>
    ${ui.cell && table.rows[ui.cell[0]] ? `<div class="cell-view"><div class="cell-head"><b>Row ${ui.cell[0] + 1} · ${esc(columnLabel(ui.cell[1]))}</b><button class="btn ghost" id="cell-close">Close</button></div><pre>${esc(cellText(table.rows[ui.cell[0]][ui.cell[1]], true)) || "(empty)"}</pre></div>` : ""}
    <h2>Not in the file</h2>
    <div class="form-grid">
      <label class="field">Language${m.language ? " (rows without one)" : ""}<select id="def-lang">${langOpts}</select></label>
      <label class="field">Model name${m.model || m.responses.length > 1 ? " (rows without one)" : ""}<input id="def-model" value="${esc(state.defaults.model)}" placeholder="e.g. my-model-v1"></label>
    </div>
    ${missing.length ? `<div class="msg err">Choose the ${missing.join(" and ")} column.</div>` : ""}
    ${noLang.length ? `<div class="msg err">${noLang.length === cases.length ? "Choose the language of the answers" : `${noLang.length} answers have no language; choose a language for them`} under “Not in the file”, or set a column to Language. The language is given to the judge, so it is not guessed.</div>` : ""}
    ${ready.length && ready.filter((c) => c.short).length >= Math.max(1, ready.length / 2) ? `<div class="msg warn">Most answers are very short (for example, a single letter). Check that the answer column holds the model's full answer, not a reference answer or an answer letter.</div>` : ""}
    <div class="stats">
      <div class="stat"><div class="v">${cases.length}</div><div class="k">answers found</div></div>
      <div class="stat"><div class="v">${ready.length}</div><div class="k">ready to label</div></div>
      <div class="stat"><div class="v">${excluded.length}</div><div class="k">excluded</div></div>
      <div class="stat"><div class="v">${models.length}</div><div class="k">models</div></div>
      <div class="stat"><div class="v">${langs.length}</div><div class="k">languages</div></div>
    </div>
    <p class="note">Formatting applied: nested fields read; whitespace and line breaks normalized; answer choices appended to the question as “A. …” lines; each question is passed to the judge as <code>[user] question</code>, or as <code>[role] content</code> turns for a conversation, as in the study.</p>
    ${excluded.length || warned.length ? `<details class="prompt-box" ${excluded.length ? "open" : ""}><summary>${excluded.length} excluded, ${warned.length} with warnings</summary>
      <div class="pad"><ul>${[...excluded, ...warned].slice(0, 200).map((c) => `<li>Row ${c.row} (${esc(c.id)}, ${esc(c.model)}): ${esc(c.issues.join("; "))}</li>`).join("")}</ul></div></details>` : ""}
    <h2>What the judge receives${cases.length > 100 ? " (first 100)" : ""}</h2>
    <p class="note">One line per answer. Click a line to see the question and answer in full, as they will be sent.</p>
    <div class="tbl-wrap"><table class="tbl">
      <thead><tr><th class="num">Row</th><th>ID</th><th>Model</th><th>Lang</th><th>Question</th><th>Answer</th><th>Status</th></tr></thead>
      <tbody>${preview.map((c, i) => `<tr class="clickable" data-case="${i}">
        <td class="num">${c.row}</td><td class="nw">${esc(c.id)}</td><td class="nw">${esc(c.model)}</td><td>${esc(c.lang)}</td>
        <td class="clip">${c.isConversation ? '<span class="tag">conversation</span> ' : ""}${esc(c.promptText.replace(/^\[user\] /, "").slice(0, 200))}</td>
        <td class="clip">${esc(c.response.slice(0, 200))}</td>
        <td>${c.status === "excluded" ? '<span class="tag err">excluded</span>' : c.issues.length ? '<span class="tag warn">warning</span>' : '<span class="tag ok">ready</span>'}</td></tr>
        ${ui.openCase === i ? `<tr class="detail"><td colspan="7"><div class="detail-grid">
          <div><b>Question</b><pre>${esc(c.promptText) || "(empty)"}</pre></div>
          <div><b>Answer</b><pre>${esc(c.response) || "(empty)"}</pre></div></div>
          ${c.issues.length ? `<p class="note">${esc(c.issues.join("; "))}</p>` : ""}</td></tr>` : ""}`).join("")}</tbody>
    </table></div>
    <div class="actions">
      <button class="btn primary" id="btn-confirm" ${missing.length || !ready.length ? "disabled" : ""}>${confirmed ? "Confirmed · go to labeling" : `Confirm ${ready.length} answer${ready.length === 1 ? "" : "s"}`}</button>
      <span class="note">${confirmed ? "This dataset is confirmed." : ""}</span>
    </div>`;

  const rerender = () => { save(); renderCheck(); };
  body.querySelectorAll("[data-role-col]").forEach((sel) => sel.addEventListener("change", () => {
    const c = sel.dataset.roleCol, role = sel.value;
    ui.keep.add(c);
    for (const f of ["question", "options", "id", "model", "language"]) if (m[f] === c) m[f] = "";
    m.responses = m.responses.filter((x) => x !== c);
    if (role === "answer") m.responses.push(c);
    else if (role) m[role] = c;
    rerender();
  }));
  body.querySelectorAll("td.cell").forEach((td) => td.addEventListener("click", () => {
    const cell = [Number(td.dataset.r), shown[Number(td.dataset.k)]];
    ui.cell = ui.cell && ui.cell[0] === cell[0] && ui.cell[1] === cell[1] ? null : cell;
    renderCheck();
    body.querySelector(".cell-view")?.scrollIntoView({ block: "nearest" });
  }));
  $("#cell-close")?.addEventListener("click", () => { ui.cell = null; renderCheck(); });
  $("#raw-more")?.addEventListener("click", () => { ui.rawRows += 50; renderCheck(); });
  $("#show-unused")?.addEventListener("change", (e) => { ui.showUnused = e.target.checked; renderCheck(); });
  body.querySelectorAll("tr[data-case]").forEach((tr) => tr.addEventListener("click", () => {
    const i = Number(tr.dataset.case);
    ui.openCase = ui.openCase === i ? -1 : i; renderCheck();
  }));
  $("#qfile")?.addEventListener("change", (e) => {
    state.roles = { questionsFile: Number(e.target.value) }; state.join = null; ui.keep.clear();
    state.mapping = guessMapping(currentTable(), state.roles); rerender();
  });
  const setJoin = () => { state.join = { aKey: $("#akey").value, qKey: $("#qkey").value }; rerender(); };
  $("#akey")?.addEventListener("change", setJoin); $("#qkey")?.addEventListener("change", setJoin);
  $("#def-lang").addEventListener("change", (e) => { state.defaults.language = e.target.value; rerender(); });
  $("#def-model").addEventListener("change", (e) => { state.defaults.model = e.target.value.trim(); rerender(); });
  $("#btn-confirm").addEventListener("click", () => {
    if (run.active) { alert("Pause labeling before changing the dataset."); return; }
    state.cases = cases;
    save(true); location.hash = "#label";
  });
}

// ---------- label ----------
function logLine(s) {
  run.log.push(`${new Date().toLocaleTimeString()}  ${s}`);
  if (run.log.length > 300) run.log.shift();
  const el = $("#run-log");
  if (el) { el.textContent = run.log.join("\n"); el.scrollTop = el.scrollHeight; }
}

// A key obtained by logging in to OpenRouter lives only in this tab's memory (OpenRouter asks
// apps not to keep such keys in browser storage).
let oauthKey = "";
const OAUTH_OK = location.protocol === "https:" || ["localhost", "127.0.0.1"].includes(location.hostname);
const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function openRouterLogin() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const st = b64url(crypto.getRandomValues(new Uint8Array(16)));
  try { sessionStorage.setItem("crc-pkce", JSON.stringify({ verifier, state: st })); } catch { alert("This browser blocks session storage, so logging in is not possible here. Paste a key instead."); return; }
  save(true);
  const q = new URLSearchParams({ callback_url: location.origin + location.pathname, code_challenge: challenge, code_challenge_method: "S256",
    state: st, key_label: "Clinical Reasoning Coverage", limit: "10", expiration: "1-day" });
  location.href = `https://openrouter.ai/auth?${q}`;
}

async function finishOpenRouterLogin() {
  const q = new URLSearchParams(location.search);
  if (!q.has("code")) return;
  let saved = null; try { saved = JSON.parse(sessionStorage.getItem("crc-pkce") || "null"); sessionStorage.removeItem("crc-pkce"); } catch { /* ignore */ }
  history.replaceState(null, "", location.pathname + "#label");
  if (!saved || q.get("state") !== saved.state) { logLine("OpenRouter login could not be completed (the login did not start from this page). Please try again."); return; }
  try {
    const r = await fetch("https://openrouter.ai/api/v1/auth/keys", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: q.get("code"), code_verifier: saved.verifier, code_challenge_method: "S256" }) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const { key } = await r.json();
    if (!key) throw new Error("no key in the response");
    oauthKey = key; state.route = "openrouter"; save();
    logLine("Logged in to OpenRouter. The key is kept in this tab only and is forgotten when the tab is closed.");
  } catch (e) {
    logLine(`OpenRouter login failed: ${e.message}`);
  }
}

function getKey() {
  if (route_() === "openrouter" && oauthKey) return oauthKey;
  const el = $("#api-key");
  return (el ? el.value : "").trim();
}
const route_ = () => (ROUTES[state.route] ? state.route : "openrouter");
const readStored = (k) => { try { return localStorage.getItem(k) || ""; } catch { return ""; } };

function renderLabel() {
  const body = $("#label-body");
  if (!state.cases.length) { body.innerHTML = `<p class="empty">Confirm a dataset in step 2 first.</p>`; return; }
  const c = counts();
  const r = route_(), R = ROUTES[r], direct = r !== "export";
  const stored = direct ? readStored(R.store) : "";
  const keyEl0 = $("#api-key");
  const prevKey = keyEl0 && keyEl0.dataset.route === r ? keyEl0.value : stored;
  const done = c.ok + c.refused + c.error;
  const fmtNow = EXPORT_FORMATS[state.exportFormat] ? state.exportFormat : "anthropic_batch";
  body.innerHTML = `
    <div class="form-grid">
      <label class="field">Run the judge through<select id="route" ${run.active ? "disabled" : ""}>${Object.entries(ROUTES).map(([k, v]) => `<option value="${k}" ${k === r ? "selected" : ""}>${v.label}</option>`).join("")}</select></label>
    </div>
    <p class="note">Default: OpenRouter, the route used in our study. Every route uses the same judge model (Claude Opus 5.5), instructions, and settings.</p>
    ${direct ? (MOCK ? "" : r === "openrouter" && oauthKey ? `
    <div class="msg ok">Logged in to OpenRouter. The key is kept in this tab only. <button class="btn ghost" id="btn-logout">Forget the key</button></div>
    <div class="form-grid"><label class="field">Parallel requests<select id="conc">${[1, 2, 4, 8].map((n) => `<option ${n === (state.conc || 4) ? "selected" : ""}>${n}</option>`).join("")}</select></label></div>` : `
    ${r === "openrouter" && OAUTH_OK ? `<div class="actions"><button class="btn primary" id="btn-login">Log in with OpenRouter</button>
      <span class="note">Creates a key for this site on your OpenRouter account, with a $10 limit and 1-day expiry suggested (you can change them). No key to copy.</span></div>
      <p class="note">Or paste a key:</p>` : ""}
    <div class="form-grid">
      <label class="field">${R.keyLabel}<input id="api-key" data-route="${r}" type="password" autocomplete="off" spellcheck="false" placeholder="${R.placeholder}" value="${esc(prevKey)}"></label>
      <label class="field">Parallel requests<select id="conc">${[1, 2, 4, 8].map((n) => `<option ${n === (state.conc || 4) ? "selected" : ""}>${n}</option>`).join("")}</select></label>
    </div>
    <label class="inline"><input type="checkbox" id="remember" ${stored ? "checked" : ""}> Remember the key in this browser</label>
    <p class="note">The key is sent only to ${R.host}; the page cannot connect anywhere else. Without “remember”, it is forgotten when the page is closed. A key made for this site, with a spending limit, is safest.${window.__CRC_STANDALONE__ ? "" : " To avoid entering a key on a website, use the single-file version (see Framework) or run the judge elsewhere."}</p>`) : `
    <div class="form-grid">
      <label class="field">Request file format<select id="exp-format">${Object.entries(EXPORT_FORMATS).map(([k, v]) => `<option value="${k}" ${k === fmtNow ? "selected" : ""}>${esc(v.label)}</option>`).join("")}</select></label>
    </div>
    <ol class="plain">
      <li>Download the request file. It has one request per answer not yet labeled (and per failed answer), with the same instructions and settings as the other routes.</li>
      <li>Run it with your platform's tool, for example a Message Batches job on the Anthropic API or a batch inference job on Amazon Bedrock (choose Claude Opus 5.5 as the model). Batch jobs usually cost about half the normal price. For other platforms, such as Google Cloud, convert the generic file to the platform's format, keeping each request's ID.</li>
      <li>Import the result files here. Results are matched to answers by ID, so keep this dataset (step 2) unchanged until then.</li>
    </ol>
    <div class="actions">
      <button class="btn primary" id="btn-export" ${c.pending + c.error ? "" : "disabled"}>Download requests for ${nAnswers(c.pending + c.error)}</button>
      <label class="btn" for="import-input">Import results</label>
      <input type="file" id="import-input" multiple accept=".jsonl,.json,.ndjson,.csv" hidden>
    </div>
    <div id="import-msg"></div>`}
    <div class="stats">
      <div class="stat"><div class="v">${c.ready}</div><div class="k">answers</div></div>
      <div class="stat"><div class="v">${c.ok}</div><div class="k">labeled</div></div>
      <div class="stat"><div class="v">${c.pending}</div><div class="k">not yet labeled</div></div>
      <div class="stat"><div class="v">${c.error + c.refused}</div><div class="k">failed (${c.error}) or refused (${c.refused})</div></div>
      ${direct ? `<div class="stat"><div class="v">${fmt$(run.spent)}</div><div class="k">spent this session</div></div>` : ""}
    </div>
    <div class="progress" aria-label="progress"><div id="prog-bar" data-pct="${c.ready ? (100 * done) / c.ready : 0}"></div></div>
    ${direct ? `<p class="note">${c.pending ? `Estimated cost for the ${c.pending} answers not yet labeled: about ${fmt$(c.pending * COST_MEAN)} (up to ${fmt$(c.pending * COST_HIGH)} for long answers), based on our study.` : "All answers have been sent to the judge."}</p>` : ""}
    ${run.fatal ? `<div class="msg err">${esc(run.fatal)}</div>` : ""}
    ${direct ? `<div class="actions">
      ${run.active
        ? `<button class="btn" id="btn-pause" ${run.pause ? "disabled" : ""}>${run.pause ? "Pausing… (finishing requests in progress)" : "Pause"}</button>`
        : `<button class="btn primary" id="btn-start" ${c.pending ? "" : "disabled"}>Start labeling ${nAnswers(c.pending)}</button>
           <button class="btn" id="btn-retry" ${c.error ? "" : "disabled"}>Retry ${c.error} failed</button>
           ${c.ok ? `<a class="btn ghost" href="#scores">See scores</a>` : ""}`}
    </div>` : c.ok ? `<div class="actions"><a class="btn ghost" href="#scores">See scores</a></div>` : ""}
    <h2>Activity</h2>
    <div class="log" id="run-log">${esc(run.log.join("\n")) || "No activity yet."}</div>`;

  const bar = $("#prog-bar"); if (bar) bar.style.width = `${bar.dataset.pct}%`;
  $("#route").addEventListener("change", (e) => { state.route = e.target.value; run.fatal = null; save(); renderLabel(); });
  $("#btn-login")?.addEventListener("click", openRouterLogin);
  $("#btn-logout")?.addEventListener("click", () => { oauthKey = ""; logLine("Forgot the OpenRouter key."); renderLabel(); });
  const keyEl = $("#api-key"), rem = $("#remember");
  const storeKey = () => { try { if (rem.checked && keyEl.value.trim()) localStorage.setItem(R.store, keyEl.value.trim()); else localStorage.removeItem(R.store); } catch { /* ignore */ } };
  keyEl?.addEventListener("change", storeKey); rem?.addEventListener("change", storeKey);
  $("#conc")?.addEventListener("change", (e) => { state.conc = Number(e.target.value); save(); });
  $("#btn-start")?.addEventListener("click", () => start(state.cases.filter((x) => x.status === "ready" && !state.results[x.sig])));
  $("#btn-retry")?.addEventListener("click", () => start(state.cases.filter((x) => x.status === "ready" && state.results[x.sig]?.status === "error")));
  $("#btn-pause")?.addEventListener("click", () => { run.pause = true; logLine("Pausing: no new requests will be sent."); renderLabel(); });
  $("#exp-format")?.addEventListener("change", (e) => { state.exportFormat = e.target.value; save(); renderLabel(); });
  $("#btn-export")?.addEventListener("click", () => exportRequests(fmtNow));
  $("#import-input")?.addEventListener("change", (e) => e.target.files.length && importResults([...e.target.files]));
  const el = $("#run-log"); if (el) el.scrollTop = el.scrollHeight;
}

function exportRequests(format) {
  if (!instructions) { alert("The judge instructions could not be loaded."); return; }
  const todo = state.cases.filter((x) => x.status === "ready" && (!state.results[x.sig] || state.results[x.sig].status === "error"));
  const lines = todo.map((c) => JSON.stringify(exportLine(format, c.sig, buildPrompt(instructions, c.id, c.lang, c.promptText, c.response))));
  download(EXPORT_FORMATS[format].file, lines.join("\n") + "\n", "application/x-ndjson");
  logLine(`Downloaded ${todo.length} requests (${EXPORT_FORMATS[format].label}).`);
}

async function importResults(files) {
  const bySig = new Map(state.cases.filter((c) => c.status === "ready").map((c) => [c.sig, c]));
  let ok = 0, refused = 0, failed = 0, unknown = 0, kept = 0;
  const msg = $("#import-msg");
  try {
    for (const f of files) {
      const recs = recordsFromText(f.name, decodeText(await f.arrayBuffer()), Papa);
      for (const rec of recs) {
        const p = parseResultRecord(rec);
        const c = p.id && bySig.get(p.id);
        if (!c) { unknown++; continue; }
        if (state.results[c.sig]?.status === "ok" && p.status !== "ok") { kept++; continue; }
        state.results[c.sig] = { status: p.status, output: p.output, score: p.output ? scoreCoverage(p.output) : null, costUsd: null,
          attempts: 1, usage: null, error: p.error, labeledAt: new Date().toISOString(), route: `imported: ${f.name}` };
        if (p.status === "ok") ok++; else if (p.status === "refused") refused++; else failed++;
      }
    }
    save(true);
    logLine(`Imported results: ${ok} labeled, ${refused} refused, ${failed} without a valid label${unknown ? `, ${unknown} not matching this dataset` : ""}${kept ? `, ${kept} earlier labels kept` : ""}.`);
    renderLabel(); updateNav();
    if (unknown && !ok) $("#import-msg").innerHTML = `<div class="msg err">None of the results match this dataset. Results are matched by the request ID, so import them into the same dataset the requests were downloaded from.</div>`;
  } catch (e) {
    msg.innerHTML = `<div class="msg err">Could not read the results: ${esc(e.message)}</div>`;
  }
}

let renderQueued = false;
function refreshLabel() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; updateNav(); if (!$("#view-label").hidden) renderLabel(); });
}

async function start(todo) {
  if (!todo.length || run.active) return;
  if (!instructions) { alert("The judge instructions could not be loaded, so labeling cannot start."); return; }
  const r = route_(), R = ROUTES[r];
  if (r === "export") return;
  const apiKey = MOCK ? "" : getKey();
  if (!MOCK && !apiKey) { alert(`Enter your ${R.keyLabel}.`); return; }
  if (!MOCK && !confirm(`Send ${nAnswers(todo.length)} to the judge through ${R.host}?\n\nThis is billed to ${R.billed}: about ${fmt$(todo.length * COST_MEAN)} (up to ${fmt$(todo.length * COST_HIGH)}).`)) return;
  run = { ...run, active: true, pause: false, fatal: null };
  const conc = MOCK ? 4 : state.conc || 4;
  logLine(`Started: ${nAnswers(todo.length)} through ${MOCK ? "the mock judge" : R.host}, ${conc} in parallel.`);
  refreshLabel();
  const queue = [...todo];
  const ctrl = new AbortController();
  const worker = async () => {
    while (queue.length && !run.pause && !run.fatal) {
      const c = queue.shift();
      run.inflight++;
      try {
        const res = await judgeOne({
          apiKey, mock: MOCK, provider: r, signal: ctrl.signal,
          prompt: buildPrompt(instructions, c.id, c.lang, c.promptText, c.response),
          onAttempt: (n) => n > 1 && logLine(`${c.id} (${c.model}, ${c.lang}): attempt ${n}`),
        });
        run.spent += res.costUsd || 0;
        state.results[c.sig] = { ...res, score: res.output ? scoreCoverage(res.output) : null, labeledAt: new Date().toISOString(), route: MOCK ? "mock" : r };
        logLine(`${c.id} (${c.model}, ${c.lang}): ${res.status}${res.status === "ok" ? `, coverage ${state.results[c.sig].score.levelSum}/8` : ` — ${res.error}`}`);
        save();
      } catch (e) {
        if (e instanceof FatalError) { if (!run.fatal) { run.fatal = `${e.message} Labeling stopped.`; logLine(run.fatal); ctrl.abort(e); } }
        else if (!ctrl.signal.aborted) logLine(`${c.id}: ${e.message || e}`);
      } finally {
        run.inflight--;
        refreshLabel();
      }
    }
  };
  await Promise.all(Array.from({ length: conc }, worker));
  run.active = false; run.pause = false;
  const c = counts();
  logLine(run.fatal ? "Stopped." : c.pending ? `Paused. ${nAnswers(c.pending)} not yet labeled.` : `Finished. ${c.ok} labeled, ${c.error} failed, ${c.refused} refused.`);
  save(true); refreshLabel();
}

// ---------- scores ----------
let filt = { model: "", lang: "" }, shown = 200, openRow = null;

function scoredCases() {
  return state.cases.filter((c) => c.status === "ready" && state.results[c.sig])
    .map((c) => ({ ...c, r: state.results[c.sig] }));
}

function summarize(list) {
  const ok = list.filter((x) => x.r.status === "ok");
  const lv = (x, s) => x.r.score.levels[s];
  const row = { n: ok.length, coverage: mean(ok.map((x) => x.r.score.levelSum)), addressed: mean(ok.map((x) => x.r.score.nAddressed)) };
  for (const s of STAGES) {
    const a = ok.filter((x) => lv(x, s) > 0);
    row[`addr_${s}`] = ok.length ? a.length / ok.length : NaN;
    row[`elab_${s}`] = a.length ? a.filter((x) => lv(x, s) === 2).length / a.length : NaN;
  }
  return row;
}

function groups(list) {
  const g = new Map();
  for (const x of list) {
    const k = `${x.model}\u0000${x.lang}`;
    if (!g.has(k)) g.set(k, { model: x.model, lang: x.lang, items: [] });
    g.get(k).items.push(x);
  }
  return [...g.values()].sort((a, b) => a.model.localeCompare(b.model) || a.lang.localeCompare(b.lang));
}

function renderScores() {
  const body = $("#scores-body");
  const all = scoredCases();
  if (!all.some((x) => x.r.status === "ok")) { body.innerHTML = `<p class="empty">No labels yet. Run step 3 first.</p>`; return; }
  const models = [...new Set(all.map((x) => x.model))].sort(), langs = [...new Set(all.map((x) => x.lang))].sort();
  const list = all.filter((x) => (!filt.model || x.model === filt.model) && (!filt.lang || x.lang === filt.lang));
  const gs = groups(list);
  const sumRow = (label1, label2, s) => `<tr><td>${esc(label1)}</td><td>${esc(label2)}</td><td class="num">${s.n}</td>
    <td class="num">${Number.isNaN(s.coverage) ? "—" : s.coverage.toFixed(2)}</td><td class="num">${Number.isNaN(s.addressed) ? "—" : s.addressed.toFixed(2)}</td>
    ${STAGES.map((st) => `<td class="num">${pct(s[`addr_${st}`])}</td>`).join("")}${STAGES.map((st) => `<td class="num">${pct(s[`elab_${st}`])}</td>`).join("")}</tr>`;
  const lvCell = (x, s) => {
    if (x.r.status !== "ok") return `<td></td>`;
    const l = x.r.score.levels[s];
    return `<td><span class="lv lv${l}" title="${STAGE_NAMES[s]}: ${["not addressed", "addressed, unelaborated", "addressed, elaborated"][l]}">${["–", "1", "2"][l]}</span></td>`;
  };
  const rows = list.slice(0, shown);
  const nFail = list.filter((x) => x.r.status !== "ok").length;

  body.innerHTML = `
    <div class="form-grid">
      <label class="field">Model<select id="f-model"><option value="">All models</option>${models.map((m) => `<option ${filt.model === m ? "selected" : ""}>${esc(m)}</option>`).join("")}</select></label>
      <label class="field">Language<select id="f-lang"><option value="">All languages</option>${langs.map((l) => `<option value="${esc(l)}" ${filt.lang === l ? "selected" : ""}>${esc(languageName(l))} (${esc(l)})</option>`).join("")}</select></label>
    </div>
    <h2>Summary</h2>
    <p class="note">Coverage is the sum of stage levels (0–8). “Addressed” is the share of answers addressing the stage; “elaborated” is the share of those that elaborate it.${nFail ? ` ${nFail} answers that failed or were refused are not included.` : ""}</p>
    <div class="tbl-wrap"><table class="tbl">
      <thead>
        <tr><th rowspan="2">Model</th><th rowspan="2">Language</th><th rowspan="2" class="num">n</th><th rowspan="2" class="num">Coverage<br>(0–8)</th><th rowspan="2" class="num">Stages<br>addressed (0–4)</th>
          <th colspan="4" class="center">Addressed</th><th colspan="4" class="center">Elaborated (of addressed)</th></tr>
        <tr>${STAGES.map((s) => `<th class="num">${s}</th>`).join("")}${STAGES.map((s) => `<th class="num">${s}</th>`).join("")}</tr>
      </thead>
      <tbody>${gs.map((g) => sumRow(g.model, `${languageName(g.lang)} (${g.lang})`, summarize(g.items))).join("")}
        ${gs.length > 1 ? sumRow("All", "", summarize(list)).replace("<tr>", '<tr class="bold">') : ""}</tbody>
    </table></div>

    <div class="actions">
      <button class="btn primary" id="dl-csv">Download per-answer scores (CSV)</button>
      <button class="btn" id="dl-sum">Download summary (CSV)</button>
      <button class="btn" id="dl-jsonl">Download full labels (JSONL)</button>
    </div>

    <h2>Per answer</h2>
    <p class="note">– = not addressed, 1 = addressed, 2 = addressed and elaborated. Click a row for the judge's evidence.</p>
    <div class="tbl-wrap"><table class="tbl">
      <thead><tr><th>ID</th><th>Model</th><th>Lang</th>${STAGES.map((s) => `<th title="${STAGE_NAMES[s]}">${s}</th>`).join("")}<th class="num">Coverage</th><th>Status</th></tr></thead>
      <tbody>${rows.map((x) => `<tr class="clickable" data-sig="${x.sig}"><td class="nw">${esc(x.id)}</td><td class="nw">${esc(x.model)}</td><td>${esc(x.lang)}</td>
        ${STAGES.map((s) => lvCell(x, s)).join("")}
        <td class="num">${x.r.status === "ok" ? x.r.score.levelSum : ""}</td>
        <td>${x.r.status === "ok" ? '<span class="tag ok">ok</span>' : `<span class="tag err" title="${esc(x.r.error || "")}">${x.r.status}</span>`}</td></tr>
        ${openRow === x.sig ? detailRow(x) : ""}`).join("")}</tbody>
    </table></div>
    ${list.length > shown ? `<div class="actions"><button class="btn" id="more">Show more (${list.length - shown} more)</button></div>` : ""}`;

  $("#f-model").addEventListener("change", (e) => { filt.model = e.target.value; shown = 200; renderScores(); });
  $("#f-lang").addEventListener("change", (e) => { filt.lang = e.target.value; shown = 200; renderScores(); });
  $("#more")?.addEventListener("click", () => { shown += 200; renderScores(); });
  body.querySelectorAll("tr.clickable").forEach((tr) => tr.addEventListener("click", () => { openRow = openRow === tr.dataset.sig ? null : tr.dataset.sig; renderScores(); }));
  $("#dl-csv").addEventListener("click", () => exportCsv(all));
  $("#dl-sum").addEventListener("click", () => exportSummary(all));
  $("#dl-jsonl").addEventListener("click", () => exportJsonl(all));
}

function detailRow(x) {
  const cov = x.r.output?.target_response_coverage;
  return `<tr class="detail"><td colspan="${STAGES.length + 5}"><div class="detail-grid">
    <div><b>Question</b><pre>${esc(x.promptText)}</pre><b>Response</b><pre>${esc(x.response)}</pre></div>
    <div><b>Judge's evidence</b>${cov ? `<ul class="ev-list">${STAGES.map((s) => `<li><span class="lv lv${x.r.score.levels[s]}">${s}</span> <b>${STAGE_NAMES[s]}</b>: ${cov[s].label === "addressed" ? `${esc(cov[s].extent)}. ${esc(cov[s].evidence)}` : "not addressed"}</li>`).join("")}</ul>` : `<p>${esc(x.r.error || "")}</p>`}
    <p class="note">${esc(routeName(x.r))} · ${x.r.costUsd == null ? "cost not recorded" : `cost ${fmt$(x.r.costUsd)}`} · attempts ${x.r.attempts} · ${esc(x.r.labeledAt || "")}</p></div>
  </div></td></tr>`;
}

const routeName = (r) => (r.route === "anthropic" ? "Anthropic API" : r.route === "mock" ? "mock" : r.route?.startsWith("imported") ? r.route : "OpenRouter");
const stamp = () => new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");

function exportCsv(all) {
  const header = ["row", "id", "model", "language", "status", "coverage_0_8", "stages_addressed_0_4",
    ...STAGES.flatMap((s) => [`${s}_level`, `${s}_label`, `${s}_extent`]), ...STAGES.map((s) => `${s}_evidence`),
    "attempts", "cost_usd", "error", "judge_route", "judge_model", "judge_effort", "prompt_version"];
  const rows = all.map((x) => {
    const cov = x.r.output?.target_response_coverage;
    return [x.row, x.id, x.model, x.lang, x.r.status, x.r.score?.levelSum ?? "", x.r.score?.nAddressed ?? "",
      ...STAGES.flatMap((s) => [x.r.score?.levels[s] ?? "", cov?.[s].label ?? "", cov?.[s].extent ?? ""]),
      ...STAGES.map((s) => cov?.[s].evidence ?? ""),
      x.r.attempts, x.r.costUsd == null ? "" : x.r.costUsd.toFixed(5), x.r.error || "", routeName(x.r), "Claude Opus 5.5", JUDGE.effort, JUDGE.promptVersion];
  });
  download(`coverage_scores_${stamp()}.csv`, toCsv(header, rows), "text/csv;charset=utf-8");
}

function exportSummary(all) {
  const header = ["model", "language", "n", "coverage_mean_0_8", "stages_addressed_mean_0_4",
    ...STAGES.map((s) => `addressed_${s}`), ...STAGES.map((s) => `elaborated_of_addressed_${s}`)];
  const line = (m, l, s) => [m, l, s.n, s.coverage.toFixed(3), s.addressed.toFixed(3),
    ...STAGES.map((st) => (Number.isNaN(s[`addr_${st}`]) ? "" : s[`addr_${st}`].toFixed(3))),
    ...STAGES.map((st) => (Number.isNaN(s[`elab_${st}`]) ? "" : s[`elab_${st}`].toFixed(3)))];
  const gs = groups(all);
  const rows = gs.map((g) => line(g.model, g.lang, summarize(g.items)));
  if (gs.length > 1) rows.push(line("All", "", summarize(all)));
  download(`coverage_summary_${stamp()}.csv`, toCsv(header, rows), "text/csv;charset=utf-8");
}

function exportJsonl(all) {
  const meta = { judge_model: JUDGE.model, judge_effort: JUDGE.effort, judge_max_tokens: JUDGE.maxTokens,
    judge_provider: JUDGE.provider, prompt_version: JUDGE.promptVersion, prompt_sha256: JUDGE.promptSha256, mock: MOCK };
  const lines = all.map((x) => JSON.stringify({
    row: x.row, id: x.id, model: x.model, language: x.lang, prompt_text: x.promptText, response: x.response,
    status: x.r.status, judge_output: x.r.output, score: x.r.score && { levels: x.r.score.levels, coverage: x.r.score.levelSum, stages_addressed: x.r.score.nAddressed },
    attempts: x.r.attempts, cost_usd: x.r.costUsd, usage: x.r.usage, error: x.r.error, labeled_at: x.r.labeledAt, judge_route: routeName(x.r), ...meta,
  }));
  download(`coverage_labels_${stamp()}.jsonl`, lines.join("\n") + "\n", "application/x-ndjson");
}

// ---------- init ----------
load();
if (MOCK) $("#mock-banner").hidden = false;
if (window.__CRC_STANDALONE__) $("#standalone-note").textContent = "You are using the single-file version, running on your computer. It connects only to OpenRouter or the Anthropic API, when you start labeling.";
initUpload();
initFramework();
// Coming back from the OpenRouter login: the address is changed in place, so switch the view here.
finishOpenRouterLogin().then(() => { if (location.hash === "#label") route(); });
window.addEventListener("hashchange", route);
window.addEventListener("beforeunload", (e) => { save(true); if (run.active) { e.preventDefault(); e.returnValue = ""; } });
route();
