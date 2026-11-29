/**
 * Bounded continuation for the Qwen landing page that hit `num_predict`.
 *
 * Keeps the single-call baseline untouched (`index.html`, `metrics.json`) and
 * writes a reviewable `index_continued.html` by asking the same model to resume
 * exactly where the stream stopped.
 *
 * Usage:
 *   node tests/e2e/complete_landing_continuation.mjs
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { askAgent } from "../../src/agent.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MODEL_DIR = path.join(REPO_ROOT, "tests/e2e/resultados_por_modelo/landing_comparison/qwen3-5-4b");

const MODEL = "qwen3.5:4b";
const MAX_TOKENS = 3_072;
const TIMEOUT_MS = 1_200_000;

const CAPABILITIES = Object.freeze({
  terminal: false,
  web: false,
  mcp: false,
  documents: false,
  artifacts: false,
  filesystem: false,
});

function normalizeCombined(partial, continuation) {
  return `${partial}${continuation}`
    .replace(/^\s*```[a-z0-9-]*\s*\n/i, "")
    .replace(/\n?```\s*$/, "")
    .trim();
}

async function main() {
  const partial = (await fs.readFile(path.join(MODEL_DIR, "partial.txt"), "utf8")).trimEnd();
  const brief = (await fs.readFile(path.join(MODEL_DIR, "brief.txt"), "utf8")).trim();

  const provider = {
    provider: "ollama-native",
    model: MODEL,
    baseUrl: "http://127.0.0.1:11434",
    temperature: 0.2,
    top_p: 0.9,
    seed: 42,
    num_predict: MAX_TOKENS,
    num_ctx: 16_384,
    think: false,
    keep_alive: "10m",
    timeout: TIMEOUT_MS,
    responseTimeout: TIMEOUT_MS,
  };

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error(`Continuation timeout after ${TIMEOUT_MS}ms`)),
    TIMEOUT_MS + 5_000,
  );
  const startedAt = Date.now();
  const textDeltas = [];
  let result;
  let error = null;
  try {
    result = await askAgent({
      provider,
      messages: [
        { role: "user", content: brief },
        { role: "assistant", content: partial },
        {
          role: "user",
          content: [
            "The previous answer was cut in the middle of an HTML attribute.",
            "Continue EXACTLY from the last character, without repeating any of it.",
            "Do not open a Markdown fence and do not add explanations.",
            "Finish the document through </html>, including the testimonial author,",
            "work models, accessible contact form, footer and the minimal JavaScript.",
          ].join(" "),
        },
      ],
      capabilities: CAPABILITIES,
      preSearch: false,
      postProcess: { repair: false },
      onTextDelta: (delta) => { textDeltas.push(delta); },
      signal: controller.signal,
      includeDiagnostics: true,
    });
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
  } finally {
    clearTimeout(timer);
  }

  const wallMs = Date.now() - startedAt;
  const continuation = String(result?.text || "").trim();
  const html = normalizeCombined(partial, continuation);
  await fs.writeFile(path.join(MODEL_DIR, "index_continued.html"), `${html}\n`);
  await fs.writeFile(path.join(MODEL_DIR, "continuation.json"), `${JSON.stringify({
    date: new Date().toISOString(),
    model: MODEL,
    ok: !error,
    error,
    wallMs,
    partialChars: partial.length,
    continuationChars: continuation.length,
    finalChars: html.length,
    usage: result?.usage ?? null,
    closesHtml: /<\/html>\s*$/i.test(html),
  }, null, 2)}\n`);

  process.stdout.write(
    error
      ? `Continuación fallida: ${error}\n`
      : `Continuación lista: ${wallMs} ms, ${continuation.length} chars, cierra </html>: ${/<\/html>\s*$/i.test(html)}\n`,
  );
  if (error) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
