// Reading answer files as users already have them: flat tables, nested JSON
// (raw API outputs, evaluation-harness logs), questions and answers in separate
// files, one file per model, several answer columns, and choices in their own field.
// Rules only: nothing is sent anywhere.

import { LANGUAGE_NAMES, formatMessages } from "./judge.js";

const MAX_ARRAY = 30, MAX_DEPTH = 8;
const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

// ---------- reading ----------
export function recordsFromText(name, text, Papa) {
  const ext = (name.split(".").pop() || "").toLowerCase();
  text = text.replace(/^\uFEFF/, "");
  if (ext === "jsonl" || ext === "ndjson") {
    return text.split(/\r?\n/).filter((l) => l.trim()).map((l, i) => {
      try { return JSON.parse(l); } catch { throw new Error(`${name}: line ${i + 1} is not valid JSON.`); }
    });
  }
  if (ext === "json") {
    let d;
    try { d = JSON.parse(text); } catch {
      // Some tools write JSON Lines with a .json extension.
      return recordsFromText(name.replace(/\.json$/i, ".jsonl"), text, Papa);
    }
    return recordsFromJson(d, name);
  }
  const res = Papa.parse(text, { header: true, skipEmptyLines: "greedy", delimiter: ext === "tsv" ? "\t" : "" });
  if (res.errors.length && !res.data.length) throw new Error(`${name}: ${res.errors[0].message}`);
  return res.data;
}

function recordsFromJson(d, name) {
  if (Array.isArray(d)) return d;
  if (d && typeof d === "object") {
    for (const k of ["data", "items", "rows", "records", "cases", "samples", "results", "examples", "questions", "predictions", "outputs"]) {
      if (Array.isArray(d[k]) && d[k].length && typeof d[k][0] === "object") return d[k];
    }
    // {"0": {...}, "1": {...}} or {"q1": {...}}: one record per key
    const vals = Object.values(d);
    if (vals.length && vals.every((v) => v && typeof v === "object" && !Array.isArray(v))) {
      return Object.entries(d).map(([k, v]) => ({ _key: k, ...v }));
    }
    return [d];
  }
  throw new Error(`${name}: the JSON file must contain records.`);
}

export function recordsFromWorkbook(wb, XLSX) {
  const ws = wb.Sheets[wb.SheetNames[0]];
  return XLSX.utils.sheet_to_json(ws, { defval: "", raw: false });
}

// ---------- flattening ----------
export const isMessages = (a) => Array.isArray(a) && a.length > 0 &&
  a.every((m) => m && typeof m === "object" && typeof m.role === "string" && (typeof m.content === "string" || Array.isArray(m.content)));
const isLetterObject = (o) => o && typeof o === "object" && !Array.isArray(o) && Object.keys(o).length >= 2 &&
  Object.keys(o).every((k) => /^[A-Za-z]$/.test(k)) && Object.values(o).every((v) => typeof v === "string" || typeof v === "number");
const isScalarArray = (a) => Array.isArray(a) && a.every((x) => typeof x === "string" || typeof x === "number");

function messageText(content) {   // content may be a list of parts ({type:"text", text})
  if (typeof content === "string") return content;
  return content.map((p) => (typeof p === "string" ? p : p?.text ?? "")).join("");
}

export function flatten(obj, prefix = "", out = {}, depth = 0) {
  if (obj === null || obj === undefined) { if (prefix) out[prefix] = ""; return out; }
  if (Array.isArray(obj)) {
    if (isMessages(obj)) { out[prefix] = obj.map((m) => ({ role: m.role, content: messageText(m.content) })); return out; }
    if (isScalarArray(obj)) { out[prefix] = obj.length === 1 ? String(obj[0]) : obj.map(String); return out; }
    if (depth >= MAX_DEPTH) return out;
    obj.slice(0, MAX_ARRAY).forEach((v, i) => flatten(v, prefix ? `${prefix}.${i}` : String(i), out, depth + 1));
    return out;
  }
  if (typeof obj === "object") {
    if (isLetterObject(obj) && prefix) { out[prefix] = Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, String(v)])); return out; }
    if (depth >= MAX_DEPTH) return out;
    for (const [k, v] of Object.entries(obj)) flatten(v, prefix ? `${prefix}.${k}` : k, out, depth + 1);
    return out;
  }
  out[prefix] = obj;
  return out;
}

export function makeFile(name, records) {
  const rows = records.filter((r) => r && typeof r === "object").map((r) => (Array.isArray(r) ? flatten({ value: r }) : flatten(r)));
  if (!rows.length) throw new Error(`${name}: no records were found.`);
  const columns = [];
  for (const r of rows) for (const k of Object.keys(r)) if (k.trim() !== "" && !columns.includes(k)) columns.push(k);
  return { name, rows, columns };
}

// ---------- column kinds and name rules ----------
function kindOf(rows, col) {
  for (const r of rows.slice(0, 50)) {
    const v = r[col];
    if (v === undefined || v === "") continue;
    if (Array.isArray(v)) return v.length && typeof v[0] === "object" ? "messages" : "list";
    if (typeof v === "object") return "letters";
    if (typeof v === "string" && v.trim().startsWith("[") && isMessages(safeJson(v))) return "messages";
    return typeof v === "number" || typeof v === "boolean" ? "number" : "text";
  }
  return "empty";
}
const safeJson = (s) => { try { return JSON.parse(s); } catch { return null; } };
function avgLen(rows, col) {
  const vs = rows.slice(0, 50).map((r) => r[col]).filter((v) => typeof v === "string" && v.trim());
  return vs.length ? vs.reduce((s, v) => s + v.length, 0) / vs.length : 0;
}

const leaf = (c) => c.replace(/^Q:/, "").toLowerCase();
const RULES = {
  // Higher in the list = preferred.
  response: [
    /(^|\.)choices\.0\.message\.content$/, /(^|\.)output_text$/, /(^|\.)output\.\d+\.content\.\d+\.text$/,
    /(^|\.)message\.content\.\d+\.text$/, /(^|\.)content\.0\.text$/, /candidates\.0\.content\.parts\.0\.text$/,
    /(^|\.)choices\.0\.text$/, /(^|\.)output\.completion$/,
    /(^|\.)(model_answer|model_response|model_output|response_text|generated_text|completion|prediction|filtered_resps|resps)(\.\d+)*$/,
    /(^|\.)(response|answer|output|generation|reply|pred|result)$/, /(answer|response|output|completion|pred)/,
  ],
  question: [
    // The prompt as given to the model comes first: logs often also keep the whole
    // conversation (messages), which ends with the model's own answer.
    /(^|\.)(input|prompt)$/, /(^|\.)arguments\.(gen_args_0\.arg_0|0\.0)$/, /(^|\.)body\.messages$/, /(^|\.)params\.messages$/,
    /(^|\.)(messages|conversation|dialog|dialogue|chat|history)$/,
    /(^|\.)(question|problem_text|problem|question_text|query|instruction|task|stem|origin_prompt|vignette|scenario)$/,
    /(question|prompt|query|problem)/,
  ],
  options: [/(^|\.)(choices|options|answer_choices|answer_options|candidates|alternatives)$/, /(choice|option)/],
  id: [/(^|\.)(custom_id|id|problem_id|question_id|qid|case_id|item_id|doc_id|sample_id|uid|_key)$/, /(^|\.)(idx|index|no|number)$/, /(_id|id_)/],
  model: [/(^|\.)(model|model_name|model_id|response_model|engine|system|modelversion)$/, /(^|\.)body\.model$/],
  language: [/(^|\.)(language|lang|target_lang|locale)$/],
};
// Reference/gold answers must not be taken for the model's answer.
const NOT_RESPONSE = /(gold|reference|ideal|expected|target|label|correct|free_form|solution|ground|truth|explanation|rationale|must_have|nice_to_have|source|finish_reason|role|refusal|logprob|usage|status|error)/;

// Descriptive fields that are not answers.
const OTHER_FIELD = /(category|type|subject|specialty|topic|tag|split|domain|title|name|date|time|url|note|comment|meta)/;

function rank(col, rules) {
  const name = leaf(col);
  const i = rules.findIndex((re) => re.test(name));
  return i < 0 ? Infinity : i;
}

function best(columns, rules, ok = () => true, tiebreak = () => 0) {
  let bestCol = "", bestScore = Infinity;
  for (const c of columns) {
    if (!ok(c)) continue;
    const r = rank(c, rules);
    if (r === Infinity) continue;
    const s = r - tiebreak(c) * 1e-3;
    if (s < bestScore) { bestScore = s; bestCol = c; }
  }
  return bestCol;
}

// ---------- combining files ----------
// A question column holds question text: not an ID (problem_id, question_id) and not short codes.
function isQuestionColumn(rows, c) {
  if (rank(c, RULES.question) === Infinity || rank(c, RULES.id) < Infinity) return false;
  const k = kindOf(rows, c);
  return k === "messages" || (k === "text" && avgLen(rows, c) >= 5);
}
function hasQuestion(f) {
  return f.columns.some((c) => isQuestionColumn(f.rows, c));
}

function idCandidates(f) {
  return f.columns.filter((c) => ["text", "number"].includes(kindOf(f.rows, c)) && avgLen(f.rows, c) < 120);
}

function findJoin(qf, answerRows, answerCols) {
  let bestJ = null;
  const aCands = answerCols.filter((c) => ["text", "number"].includes(kindOf(answerRows, c)) && avgLen(answerRows, c) < 120);
  for (const qc of idCandidates(qf)) {
    const qset = new Set(qf.rows.map((r) => String(r[qc] ?? "").trim()).filter(Boolean));
    if (qset.size < Math.min(qf.rows.length, 2) * 0.9) continue;   // must be (nearly) unique
    for (const ac of aCands) {
      const vals = answerRows.slice(0, 500).map((r) => String(r[ac] ?? "").trim()).filter(Boolean);
      if (!vals.length) continue;
      const overlap = vals.filter((v) => qset.has(v)).length / vals.length;
      const score = overlap + (rank(qc, RULES.id) < Infinity ? 0.05 : 0) + (rank(ac, RULES.id) < Infinity ? 0.05 : 0);
      if (overlap >= 0.5 && (!bestJ || score > bestJ.score)) bestJ = { qKey: qc, aKey: ac, score, overlap };
    }
  }
  return bestJ;
}

// roles: index of the questions file (-1 = questions are in the answer files)
export function guessRoles(files) {
  if (files.length < 2) return { questionsFile: -1 };
  const withQ = files.map(hasQuestion);
  if (withQ.every(Boolean) || !withQ.some(Boolean)) return { questionsFile: -1 };
  // A questions file has question text; answer files lack it.
  const candidates = files.map((f, i) => i).filter((i) => withQ[i]);
  return { questionsFile: candidates.length === 1 ? candidates[0] : candidates.sort((a, b) => files[b].rows.length - files[a].rows.length)[0] };
}

export function combine(files, roles, join = null) {
  const qi = roles.questionsFile;
  const answerFiles = files.filter((_, i) => i !== qi);
  const multi = answerFiles.length > 1;
  const rows = [], columns = [];
  const addCol = (c) => { if (!columns.includes(c)) columns.push(c); };
  for (const f of answerFiles) {
    for (const r of f.rows) rows.push({ ...r, __file: f.name.replace(/\.[^.]+$/, "") });
    f.columns.forEach(addCol);
  }
  if (multi || qi >= 0) addCol("__file");
  let joinInfo = null;
  if (qi >= 0) {
    const qf = files[qi];
    const j = join?.qKey && join?.aKey ? join : findJoin(qf, rows, columns.filter((c) => c !== "__file"));
    joinInfo = { qKey: j?.qKey || "", aKey: j?.aKey || "", matched: 0, total: rows.length };
    if (j?.qKey && j?.aKey) {
      const index = new Map();
      for (const q of qf.rows) { const k = String(q[j.qKey] ?? "").trim(); if (k && !index.has(k)) index.set(k, q); }
      for (const r of rows) {
        const q = index.get(String(r[j.aKey] ?? "").trim());
        if (q) { joinInfo.matched++; for (const [k, v] of Object.entries(q)) r[`Q:${k}`] = v; }
        else r.__unmatched = true;
      }
    } else rows.forEach((r) => { r.__unmatched = true; });
    qf.columns.forEach((c) => addCol(`Q:${c}`));
  }
  return { rows, columns, joinInfo, multi };
}

// ---------- mapping ----------
export function guessMapping(table, roles) {
  const { rows, columns } = table;
  const kinds = Object.fromEntries(columns.map((c) => [c, kindOf(rows, c)]));
  const fromQ = (c) => c.startsWith("Q:");
  const qSide = roles.questionsFile >= 0 ? fromQ : () => true;
  const aSide = (c) => !fromQ(c) && c !== "__file";
  const question = best(columns, RULES.question, (c) => qSide(c) && isQuestionColumn(rows, c),
    (c) => (kinds[c] === "messages" ? 2 : 0) + Math.min(avgLen(rows, c), 2000) / 2000);
  const options = best(columns, RULES.options, (c) => qSide(c) && ["list", "letters"].includes(kinds[c]));
  const response = best(columns, RULES.response,
    (c) => aSide(c) && c !== question && kinds[c] === "text" && !NOT_RESPONSE.test(leaf(c)),
    (c) => Math.min(avgLen(rows, c), 3000) / 3000);
  // IDs generated by an API (response.id, body.id, …) do not identify the item.
  const apiMade = (c) => /(^|\.)(response|output|body|choices|message|result|completion)\./.test(leaf(c));
  const id = table.joinInfo?.aKey || best(columns, RULES.id,
    (c) => ["text", "number"].includes(kinds[c]) && c !== response && c !== question && !apiMade(c),
    (c) => -leaf(c).split(".").length);
  let model = best(columns, RULES.model, (c) => aSide(c) && kinds[c] === "text" && avgLen(rows, c) < 100);
  if (!model && table.multi) model = "__file";
  const language = best(columns, RULES.language, (c) => kinds[c] === "text" && avgLen(rows, c) < 40);
  // Several answer columns side by side (one per model): other columns matching the same
  // rule, with different content, when no model column exists.
  let responses = response ? [response] : [];
  if (response && !model) {
    const r0 = rank(response, RULES.response);
    const same = (a, b) => rows.slice(0, 50).every((r) => String(r[a] ?? "").trim() === String(r[b] ?? "").trim());
    const more = columns.filter((c) => c !== response && aSide(c) && c !== question && kinds[c] === "text" &&
      !NOT_RESPONSE.test(leaf(c)) && rank(c, RULES.response) === r0 && avgLen(rows, c) > 20 && !same(c, response));
    responses = [response, ...more.filter((c, i) => more.findIndex((d) => same(c, d)) === i)];
  }
  // No column named like an answer (for example question, model_a, model_b): the remaining
  // text columns that are not the question, an ID, or a label are taken as answers, one per model.
  if (!response && !model) {
    const known = [RULES.question, RULES.options, RULES.id, RULES.model, RULES.language];
    responses = columns.filter((c) => aSide(c) && c !== question && c !== id && kinds[c] === "text" &&
      !NOT_RESPONSE.test(leaf(c)) && !OTHER_FIELD.test(leaf(c)) && known.every((r) => rank(c, r) === Infinity) &&
      avgLen(rows, c) >= 15);
  }
  return { question, options, responses, id, model, language };
}

export function columnLabel(c) {
  if (c === "__file") return "(file name)";
  return c.startsWith("Q:") ? `${c.slice(2)}  [question file]` : c;
}
export function columnKinds(table) {
  return Object.fromEntries(table.columns.map((c) => [c, kindOf(table.rows, c)]));
}

// ---------- languages ----------
const NAME_TO_CODE = Object.fromEntries(Object.entries(LANGUAGE_NAMES).map(([c, n]) => [n.toLowerCase(), c]));
Object.assign(NAME_TO_CODE, {
  "日本語": "ja", "中文": "zh", "chinese (simplified)": "zh", "한국어": "ko", "ไทย": "th", "isizulu": "zu",
  "kiswahili": "sw", "asụsụ igbo": "ig", "español": "es", "français": "fr", "deutsch": "de", "português": "pt",
});

export function normalizeLanguage(v) {
  const s = String(v ?? "").trim();
  if (!s) return null;
  const low = s.toLowerCase();
  if (low in LANGUAGE_NAMES) return { code: low, known: true };
  const head = low.split(/[-_]/)[0];
  if (head in LANGUAGE_NAMES) return { code: head, known: true };
  if (low in NAME_TO_CODE) return { code: NAME_TO_CODE[low], known: true };
  return { code: low.replace(/\s+/g, "_"), known: false };
}

// ---------- cases ----------
const cleanText = (v) => String(v ?? "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").normalize("NFC").trim();

function optionLines(v) {
  if (Array.isArray(v)) return v.map((t, i) => `${LETTERS[i] ?? i + 1}. ${cleanText(t)}`);
  if (v && typeof v === "object") return Object.keys(v).sort().map((k) => `${k}. ${cleanText(v[k])}`);
  return [];
}

function questionText(row, mapping, response = "") {
  let v = mapping.question ? row[mapping.question] : "";
  if (typeof v === "string" && v.trim().startsWith("[")) { const m = safeJson(v); if (isMessages(m)) v = m.map((x) => ({ role: x.role, content: messageText(x.content) })); }
  const opts = mapping.options ? optionLines(row[mapping.options]) : [];
  if (Array.isArray(v)) {
    const msgs = v.map((m) => ({ role: m.role, content: m.content.replace(/\r\n?/g, "\n").normalize("NFC") }));
    // A saved conversation may end with the answer being labeled; that turn is not part of the question.
    while (msgs.length > 1 && msgs[msgs.length - 1].role === "assistant" && response && cleanText(msgs[msgs.length - 1].content) === response) msgs.pop();
    if (opts.length) msgs[msgs.length - 1] = { ...msgs[msgs.length - 1], content: `${msgs[msgs.length - 1].content}\n\n${opts.join("\n")}` };
    return { promptText: formatMessages(msgs), isConversation: msgs.length > 1 };
  }
  const q = cleanText(v);
  if (!q) return { promptText: "", isConversation: false };
  return { promptText: `[user] ${opts.length ? `${q}\n\n${opts.join("\n")}` : q}`, isConversation: false };
}

const modelLabel = (c) => leaf(c).split(".").filter((p) => !/^\d+$/.test(p)).pop() || c;

export function buildCases(table, mapping, defaults, hash, promptVersion) {
  const out = [], seen = new Map();
  const responses = mapping.responses.filter(Boolean);
  table.rows.forEach((row, i) => {
    for (const rc of responses.length ? responses : [""]) {
      const issues = [];
      const response = rc ? cleanText(row[rc]) : "";
      const { promptText, isConversation } = questionText(row, mapping, response);
      let id = cleanText(mapping.id ? row[mapping.id] : "") || `row-${i + 1}`;
      const model = responses.length > 1 ? modelLabel(rc)
        : cleanText(mapping.model ? row[mapping.model] : "") || defaults.model || "(unnamed model)";
      let lang = normalizeLanguage(mapping.language ? row[mapping.language] : "");
      if (!lang && defaults.language && defaults.language !== "auto") lang = { code: defaults.language, known: defaults.language in LANGUAGE_NAMES };
      let status = "ready";
      // The language is written into the judge prompt, so it is never guessed.
      if (!lang) { status = "excluded"; issues.push("no language: choose the language in step 2 or add a language column"); lang = { code: "", known: true, missing: true }; }
      if (row.__unmatched) { status = "excluded"; issues.push("no matching question in the question file"); }
      if (!promptText) { status = "excluded"; issues.push("empty question"); }
      if (!response) { status = "excluded"; issues.push("empty response"); }
      if (!lang.known) issues.push(`language "${lang.code}" is not in the study's list; its code is shown to the judge as given`);
      if (response && response.length < 15) issues.push("very short answer; check that the answer column holds the model's answer, not a reference answer or an answer letter");
      if (response.length > 60000) issues.push("very long response (higher cost)");
      const dupKey = `${id}\u0000${model}\u0000${lang.code}`;
      if (seen.has(dupKey)) issues.push(`same ID, model and language as row ${seen.get(dupKey) + 1}`);
      else seen.set(dupKey, i);
      const sig = hash(JSON.stringify([id, model, lang.code, promptText, response, promptVersion]));
      out.push({ row: i + 1, id, model, lang: lang.code, langMissing: !!lang.missing, promptText, response, isConversation, status, issues, sig, short: !!response && response.length < 15 });
    }
  });
  const sigCount = {};
  for (const c of out) { sigCount[c.sig] = (sigCount[c.sig] || 0) + 1; if (sigCount[c.sig] > 1) c.sig = `${c.sig}-${sigCount[c.sig]}`; }
  return out;
}
