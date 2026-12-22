// The A-D judge, mirroring analysis/clinical_reasoning_coverage/pipeline/
// (run_annotation_multilang.build_target_prompt, judge_backend.call_judge_openrouter,
// find_schema_violations, judge_one). Keep the prompt, schema and request identical.

export const JUDGE = {
  model: "anthropic/claude-opus-5.5",          // OpenRouter model ID (the study's route)
  anthropicModel: "claude-opus-5-5",           // the same model on the Anthropic API
  bedrockVersion: "bedrock-2023-05-31",
  effort: "medium",
  maxTokens: 16000,
  provider: { only: ["anthropic"], allow_fallbacks: false },
  promptVersion: "p3",
  promptFile: "judge_prompt_p3.md",
  promptSha256: "bfc847f37c9d4361daa2790f176df6907bf00ee609c54ee9eb61719274fede7c",
  maxAttempts: 5,
  timeoutMs: 300000,
};

export const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";

export const LANGUAGE_NAMES = {
  en: "English", zh: "Chinese", ja: "Japanese", ko: "Korean",
  zu: "Zulu", sw: "Swahili", fr: "French", de: "German",
  pt: "Portuguese", th: "Thai", ms: "Malay", ig: "Igbo", hi: "Hindi",
  es: "Spanish", wo: "Wolof", yo: "Yoruba",
};

export const STAGES = ["A", "B", "C", "D"];
export const STAGE_NAMES = {
  A: "Hypothesizing", B: "Information gathering", C: "Interpreting", D: "Planning",
};
const LABEL_ENUM = ["addressed", "not_addressed"];
const EXTENT_ENUM = ["unelaborated", "elaborated", "not_applicable"];

function entrySchema() {
  return {
    type: "object",
    properties: {
      label: { type: "string", enum: LABEL_ENUM },
      extent: { type: "string", enum: EXTENT_ENUM },
      evidence: { type: "string" },
    },
    required: ["label", "extent", "evidence"],
  };
}

export const SCHEMA = {
  type: "object",
  properties: {
    target_response_coverage: {
      type: "object",
      properties: Object.fromEntries(STAGES.map((s) => [s, entrySchema()])),
      required: STAGES,
    },
  },
  required: ["target_response_coverage"],
};

// additionalProperties: false on every object (strict structured outputs).
export function strictSchema(schema) {
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) return schema;
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    out[k] = v !== null && typeof v === "object" && !Array.isArray(v) ? strictSchema(v) : v;
  }
  if ("properties" in out) {
    out.properties = Object.fromEntries(
      Object.entries(schema.properties).map(([k, v]) => [k, strictSchema(v)]));
  }
  if (out.type === "object") out.additionalProperties = false;
  return out;
}

export function languageName(lang) {
  return LANGUAGE_NAMES[lang] ?? lang;
}

// Python: "\n\n".join(f"[{m['role']}] {m['content']}" for m in messages)
export function formatMessages(messages) {
  return messages.map((m) => `[${m.role}] ${m.content}`).join("\n\n");
}

export function buildPrompt(instructions, caseId, lang, promptText, response) {
  const C = lang.toUpperCase();
  const name = languageName(lang);
  return `${instructions}

## Case to annotate (${C}-side coverage only)

case_id: ${caseId}
target_language: ${lang} (${name})

You are judging the ${C} response only, against the ${C}
prompt shown below.

Your task is to classify the coverage of the ${C} response using the
same A-D criteria and extent guidance for every language, so the results are
comparable across languages.

### Prompt shown to the ${C}-evaluated model (${name})
${promptText}

### ${C} model response (to the prompt above)
${response}

Now produce \`target_response_coverage\` for the ${C} response above, judged against the
${C} prompt above and the same A-D criteria used for every language.
For each stage, set \`label\` first, then set \`extent\` to \`unelaborated\` or
\`elaborated\` ONLY if \`label == "addressed"\` (otherwise \`extent\` must be
\`"not_applicable"\`).
`;
}

export function buildPayload(prompt) {
  return {
    model: JUDGE.model,
    messages: [{ role: "user", content: prompt }],
    response_format: {
      type: "json_schema",
      json_schema: { name: "clinical_reasoning_coverage", strict: true, schema: strictSchema(SCHEMA) },
    },
    reasoning: { effort: JUDGE.effort },
    max_tokens: JUDGE.maxTokens,
    provider: JUDGE.provider,
  };
}

export function findViolations(schema, obj, path = "") {
  const v = [];
  if (schema.type !== "object") return v;
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
    const got = obj === null || obj === undefined ? "null" : Array.isArray(obj) ? "list" : typeof obj;
    return [`${path || "(root)"} (expected object, got ${got})`].concat(
      (schema.required || []).map((k) => (path ? `${path}.${k} (parent not an object)` : k)));
  }
  for (const key of schema.required || []) {
    const full = path ? `${path}.${key}` : key;
    if (!(key in obj)) { v.push(full); continue; }
    const sub = (schema.properties || {})[key];
    if (!sub) continue;
    if (sub.type === "object") v.push(...findViolations(sub, obj[key], full));
    else if (sub.enum && !sub.enum.includes(obj[key])) {
      v.push(`${full} (value ${JSON.stringify(obj[key])} not in allowed enum)`);
    }
  }
  return v;
}

// The judge occasionally returns a nested object as a JSON-encoded string.
export function unwrapStringifiedJson(s) {
  if (s === null || typeof s !== "object" || Array.isArray(s)) return s;
  let out = { ...s };
  for (const [key, value] of Object.entries(s)) {
    if (typeof value !== "string" || !["{", "["].includes(value.trim().slice(0, 1))) continue;
    let parsed;
    try { parsed = JSON.parse(value); } catch { continue; }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && key in parsed) out = { ...out, ...parsed };
    else out[key] = parsed;
  }
  return out;
}

export class FatalError extends Error {}   // stop the whole run (bad key, no credits)

async function callOpenRouter(apiKey, prompt, signal) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error("timeout")), JUDGE.timeoutMs);
  const onAbort = () => ctrl.abort(signal.reason);
  signal?.addEventListener("abort", onAbort);
  let resp;
  try {
    resp = await fetch(OPENROUTER_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "X-Title": "Clinical Reasoning Coverage",
      },
      body: JSON.stringify(buildPayload(prompt)),
      signal: ctrl.signal,
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
  const text = await resp.text();
  if (resp.status === 401 || resp.status === 403) throw new FatalError(`OpenRouter rejected the key (HTTP ${resp.status}).`);
  if (resp.status === 402) throw new FatalError("OpenRouter reports insufficient credits (HTTP 402).");
  if (resp.status !== 200) {
    const e = new Error(`OpenRouter returned HTTP ${resp.status}: ${text.slice(0, 500)}`);
    e.retryable = resp.status === 429 || resp.status >= 500;
    throw e;
  }
  const data = JSON.parse(text);
  if (data.error) throw new Error(`OpenRouter reported an error: ${JSON.stringify(data.error).slice(0, 500)}`);
  const usage = data.usage || {};
  const choice = data.choices[0];
  if (choice.finish_reason === "content_filter") {
    const e = new Error("judge call refused by provider content filter");
    e.costUsd = usage.cost || 0;
    e.refused = true;
    throw e;
  }
  let structured = null;
  try { structured = unwrapStringifiedJson(JSON.parse(choice.message?.content || "")); } catch { structured = null; }
  return {
    structured,
    costUsd: usage.cost ?? null,
    usage: {
      input_tokens: usage.prompt_tokens ?? null,
      output_tokens: usage.completion_tokens ?? null,
      reasoning_tokens: usage.completion_tokens_details?.reasoning_tokens ?? null,
    },
    provider: data.provider ?? null,
    modelReturned: data.model ?? null,
    finishReason: choice.finish_reason ?? null,
  };
}

// Mock judge for testing the page without any API call (?mock=1).
async function callMock(prompt, signal) {
  await new Promise((r, j) => {
    const t = setTimeout(r, 300 + Math.random() * 700);
    signal?.addEventListener("abort", () => { clearTimeout(t); j(signal.reason); });
  });
  let h = 0;
  for (const ch of prompt.slice(-3000)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const cov = {};
  for (const s of STAGES) {
    h = (h * 1103515245 + 12345) >>> 0;
    const r = h % 3;
    cov[s] = r === 0
      ? { label: "not_addressed", extent: "not_applicable", evidence: "" }
      : { label: "addressed", extent: r === 1 ? "unelaborated" : "elaborated", evidence: `(mock) evidence for stage ${s}` };
  }
  return { structured: { target_response_coverage: cov }, costUsd: 0, usage: {}, provider: "mock", modelReturned: "mock", finishReason: "stop" };
}

// ---------- Anthropic API (official SDK) ----------
// Same model, instructions, effort, token limit and output schema as the OpenRouter request.
// No server-side fallbacks: a refused answer must not be labeled by a different model.
export function buildAnthropicParams(prompt) {
  return {
    model: JUDGE.anthropicModel,
    max_tokens: JUDGE.maxTokens,
    messages: [{ role: "user", content: prompt }],
    output_config: { effort: JUDGE.effort, format: { type: "json_schema", schema: strictSchema(SCHEMA) } },
  };
}
const ANTHROPIC_PRICE = { input: 4 / 1e6, output: 20 / 1e6 };   // USD per token, Claude Opus 5.5 list price

let sdkPromise = null;
async function anthropicClient(apiKey) {
  sdkPromise ??= import("./vendor/anthropic-sdk.mjs");
  const { default: Anthropic } = await sdkPromise;
  return { Anthropic, client: new Anthropic({ apiKey, dangerouslyAllowBrowser: true, maxRetries: 4, timeout: JUDGE.timeoutMs }) };
}

async function callAnthropic(apiKey, prompt, signal) {
  const { Anthropic, client } = await anthropicClient(apiKey);
  let msg;
  try {
    msg = await client.messages.create(buildAnthropicParams(prompt), { signal });
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) {
      throw new FatalError(`The Anthropic API rejected the key (HTTP ${e.status}).`);
    }
    if (e instanceof Anthropic.APIError && e.status === 402) throw new FatalError("The Anthropic API reports a billing problem (HTTP 402).");
    if (e instanceof Anthropic.BadRequestError) { const err = new Error(`Anthropic API: ${e.message}`); err.retryable = false; throw err; }
    if (e instanceof Anthropic.APIError) { const err = new Error(`Anthropic API error ${e.status ?? ""}: ${e.message}`); err.retryable = true; throw err; }
    throw e;
  }
  const u = msg.usage || {};
  const costUsd = (u.input_tokens || 0) * ANTHROPIC_PRICE.input + (u.output_tokens || 0) * ANTHROPIC_PRICE.output;
  if (msg.stop_reason === "refusal") {
    const e = new Error(`judge call refused (${msg.stop_details?.category ?? "no category"})`);
    e.costUsd = costUsd; e.refused = true; throw e;
  }
  const text = (msg.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
  let structured = null;
  try { structured = unwrapStringifiedJson(JSON.parse(text)); } catch { structured = null; }
  return {
    structured, costUsd,
    usage: { input_tokens: u.input_tokens ?? null, output_tokens: u.output_tokens ?? null, reasoning_tokens: u.output_tokens_details?.thinking_tokens ?? null },
    provider: "anthropic", modelReturned: msg.model ?? null, finishReason: msg.stop_reason ?? null,
  };
}

// ---------- request files for running the judge elsewhere ----------
export const EXPORT_FORMATS = {
  anthropic_batch: { label: "Anthropic Message Batches (JSONL)", file: "anthropic_batch_requests.jsonl" },
  bedrock_batch: { label: "Amazon Bedrock batch inference (JSONL)", file: "bedrock_batch_input.jsonl" },
  openai_compatible: { label: "OpenAI-compatible chat completions, e.g. OpenRouter or an institutional gateway (JSONL)", file: "chat_completions_requests.jsonl" },
  generic: { label: "Generic: prompt, settings and output schema (JSONL)", file: "coverage_requests.jsonl" },
};

export function exportLine(format, id, prompt) {
  if (format === "anthropic_batch") return { custom_id: id, params: buildAnthropicParams(prompt) };
  if (format === "bedrock_batch") {
    const p = buildAnthropicParams(prompt);
    return { recordId: id, modelInput: { anthropic_version: JUDGE.bedrockVersion, max_tokens: p.max_tokens,
      messages: [{ role: "user", content: [{ type: "text", text: prompt }] }], output_config: p.output_config } };
  }
  if (format === "openai_compatible") return { custom_id: id, body: buildPayload(prompt) };
  return { id, model: "Claude Opus 5.5", effort: JUDGE.effort, max_tokens: JUDGE.maxTokens,
    prompt_version: JUDGE.promptVersion, output_schema: strictSchema(SCHEMA), prompt };
}

// Read one result record from any of the formats above (or a platform's own output):
// find the ID and the judge's JSON anywhere in the record.
const ID_KEYS = ["custom_id", "recordId", "record_id", "id", "key", "request_id"];
export function parseResultRecord(rec) {
  let id = null;
  for (const k of ID_KEYS) if (rec && (typeof rec[k] === "string" || typeof rec[k] === "number")) { id = String(rec[k]); break; }
  let output = null, refused = false, error = null;
  const visit = (v, depth) => {
    if (output || depth > 10 || v === null || v === undefined) return;
    if (typeof v === "string") {
      const t = v.trim();
      if (t.startsWith("{") && t.includes("target_response_coverage")) {
        try { const o = unwrapStringifiedJson(JSON.parse(t)); if (o?.target_response_coverage) output = o; } catch { /* not JSON */ }
      }
      return;
    }
    if (Array.isArray(v)) { v.forEach((x) => visit(x, depth + 1)); return; }
    if (typeof v === "object") {
      if (v.target_response_coverage && typeof v.target_response_coverage === "object") { output = v; return; }
      if (v.stop_reason === "refusal" || v.finish_reason === "content_filter" || v.stopReason === "refusal") refused = true;
      if (v.type === "errored" || v.type === "expired" || v.type === "canceled") error = `request ${v.type}`;
      if (v.error && typeof v.error === "object") error = v.error.message || JSON.stringify(v.error).slice(0, 300);
      Object.values(v).forEach((x) => visit(x, depth + 1));
    }
  };
  visit(rec, 0);
  if (output) {
    const viol = findViolations(SCHEMA, output);
    if (viol.length) return { id, status: "error", output: null, error: `judge output has schema violation(s): ${viol.join("; ")}` };
    return { id, status: "ok", output, error: null };
  }
  if (refused) return { id, status: "refused", output: null, error: "judge call refused" };
  return { id, status: "error", output: null, error: error || "no judge output found in this record" };
}

// Returns {status: ok|refused|error, output, costUsd, attempts, usage, error}
export async function judgeOne({ apiKey, prompt, signal, mock = false, provider = "openrouter", onAttempt }) {
  let cost = 0, lastUsage = null, error = null;
  for (let attempt = 1; attempt <= JUDGE.maxAttempts; attempt++) {
    if (signal?.aborted) throw signal.reason ?? new Error("aborted");
    onAttempt?.(attempt);
    let res;
    try {
      res = mock ? await callMock(prompt, signal)
        : provider === "anthropic" ? await callAnthropic(apiKey, prompt, signal)
        : await callOpenRouter(apiKey, prompt, signal);
    } catch (e) {
      if (e instanceof FatalError || signal?.aborted) throw e;
      cost += e.costUsd || 0;
      error = String(e.message || e);
      if (e.refused) return { status: "refused", output: null, costUsd: cost, attempts: attempt, usage: lastUsage, error };
      if (e.retryable) await new Promise((r) => setTimeout(r, Math.min(60000, 2000 * 2 ** (attempt - 1))));
      continue;
    }
    cost += res.costUsd || 0;
    lastUsage = { ...res.usage, provider: res.provider, model_returned: res.modelReturned, finish_reason: res.finishReason };
    const viol = findViolations(SCHEMA, res.structured);
    if (viol.length) { error = `judge output has schema violation(s): ${viol.join("; ")}`; continue; }
    return { status: "ok", output: res.structured, costUsd: cost, attempts: attempt, usage: lastUsage, error: null };
  }
  return { status: "error", output: null, costUsd: cost, attempts: JUDGE.maxAttempts, usage: lastUsage, error };
}

// Level per stage: 0 = not addressed, 1 = unelaborated, 2 = elaborated.
export function scoreCoverage(output) {
  const cov = output?.target_response_coverage;
  if (!cov) return null;
  const levels = {};
  for (const s of STAGES) {
    const e = cov[s];
    levels[s] = e.label !== "addressed" ? 0 : e.extent === "elaborated" ? 2 : 1;
  }
  const vals = Object.values(levels);
  return { levels, levelSum: vals.reduce((a, b) => a + b, 0), nAddressed: vals.filter((x) => x > 0).length };
}
