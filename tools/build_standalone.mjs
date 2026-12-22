// Builds standalone/clinical-reasoning-coverage.html: the whole site in one file that can be
// downloaded and opened directly in a browser (file://), with no server.
//   node website/tools/build_standalone.mjs
// Needs Node.js; esbuild is fetched by npx on first use.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const SITE = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(SITE, "standalone", "clinical-reasoning-coverage.html");
const ESBUILD = "esbuild@0.28.2";

const read = (p) => readFileSync(join(SITE, p), "utf8");
// Text placed inside <script> must not close the element early.
const inlineJs = (s) => s.replace(/<\/(script)/gi, "<\\/$1").replace(/<!--/g, "<\\!--");

const bundle = execFileSync("npx", ["--yes", ESBUILD, "app.js", "--bundle", "--format=iife", "--platform=browser",
  "--minify", "--log-level=warning"], { cwd: SITE, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

const prompt = read("judge_prompt_p3.md");
const expected = /promptSha256: "([0-9a-f]{64})"/.exec(read("judge.js"))[1];
if (createHash("sha256").update(prompt, "utf8").digest("hex") !== expected) throw new Error("judge_prompt_p3.md does not match judge.js");

let html = read("index.html");
const swap = (from, to) => {
  if (!html.includes(from)) throw new Error(`index.html: cannot find ${from}`);
  html = html.replace(from, () => to);
};
// Only inline code runs, and the page may connect only to OpenRouter and the Anthropic API.
html = html.replace(/<meta http-equiv="Content-Security-Policy" content="[^"]*">/, () =>
  `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src https://openrouter.ai https://api.anthropic.com; base-uri 'none'; form-action 'none'; object-src 'none'">`);
swap('<link rel="stylesheet" href="style.css">', `<style>\n${read("style.css")}</style>`);
swap('<script src="vendor/papaparse.min.js"></script>', `<script>${inlineJs(read("vendor/papaparse.min.js"))}</script>`);
swap('<script src="vendor/xlsx.full.min.js"></script>', `<script>${inlineJs(read("vendor/xlsx.full.min.js"))}</script>`);
swap('<script type="module" src="app.js"></script>',
  `<script>window.__CRC_STANDALONE__ = true; window.__CRC_PROMPT__ = ${inlineJs(JSON.stringify(prompt))};</script>\n<script>${inlineJs(bundle)}</script>`);

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, html);
console.log(`wrote ${OUT} (${(html.length / 1e6).toFixed(1)} MB)`);
