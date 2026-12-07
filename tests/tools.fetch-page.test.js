/**
 * fetch_page tool tests (offline): HTML extraction, SSRF guard, cache TTL,
 * truncation, and optional summarize injection.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { createFetchPageTool, htmlToText, createPageCache } from "../tools/web-fetch/index.js";
import { executeTool } from "../src/core/tools.js";
import { resolveLimits } from "../src/core/limits.js";

const limits = resolveLimits({});

function fakeFetch({ status = 200, contentType = "text/html; charset=utf-8", body = "", headers = {} } = {}) {
  return async () => ({
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "content-type": contentType, ...headers }),
    body: {
      getReader: () => {
        let sent = false;
        return {
          read: async () => {
            if (sent) return { done: true };
            sent = true;
            return { done: false, value: Buffer.from(body) };
          },
          cancel: async () => {},
        };
      },
    },
  });
}

async function execute(tool, args) {
  return executeTool(tool, args, {}, limits);
}

test("htmlToText strips scripts/styles and preserves readable text", () => {
  const html = `<!doctype html><html><head><style>body{}</style><script>alert(1)</script></head>
  <body><h1>Título</h1><p>Hola <b>mundo</b>.</p><p>Segundo párrafo.</p></body></html>`;
  const text = htmlToText(html);
  assert.match(text, /Título/);
  assert.match(text, /Hola mundo\./);
  assert.match(text, /Segundo párrafo\./);
  assert.doesNotMatch(text, /alert/);
  assert.doesNotMatch(text, /body\{/);
});

test("fetch_page: returns readable text + provenance and marks content untrusted", async () => {
  const tool = createFetchPageTool({
    fetchImpl: fakeFetch({ body: "<html><body><h1>Node.js</h1><p>Latest LTS is v22.</p></body></html>" }),
    cache: createPageCache({ ttlMs: 60_000 }),
  });
  const result = await execute(tool, { url: "https://nodejs.org/en", prompt: "latest LTS" });
  assert.equal(result.ok, true);
  assert.equal(result.value.url, "https://nodejs.org/en");
  assert.equal(result.value.finalUrl, "https://nodejs.org/en");
  assert.match(result.value.text, /Latest LTS is v22/);
  assert.equal(result.value.cached, false);
  assert.equal(result.value.prompt, "latest LTS");
  assert.match(result.value.note, /UNTRUSTED/);
});

test("fetch_page: cache hit avoids a second fetch (15-min TTL behavior)", async () => {
  let calls = 0;
  const fetchImpl = async (...a) => { calls += 1; return fakeFetch({ body: "<html><body><p>Hola</p></body></html>" })(...a); };
  const cache = createPageCache({ ttlMs: 60_000 });
  const tool = createFetchPageTool({ fetchImpl, cache });
  const r1 = await execute(tool, { url: "https://example.com/a" });
  const r2 = await execute(tool, { url: "https://example.com/a" });
  assert.equal(r1.value.cached, false);
  assert.equal(r2.value.cached, true);
  assert.equal(calls, 1);
});

test("fetch_page: SSRF-guarded — refuses loopback/private targets", async () => {
  let called = false;
  const tool = createFetchPageTool({ fetchImpl: async () => { called = true; throw new Error("should not fetch"); } });
  const result = await execute(tool, { url: "http://127.0.0.1:8080/secret" });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "TOOL_EXECUTION_ERROR");
  assert.match(result.error.message, /SSRF guard/);
  assert.equal(called, false);
});

test("fetch_page: truncates large pages and reports truncation", async () => {
  const long = "<html><body><p>" + "palabra ".repeat(5000) + "</p></body></html>";
  const tool = createFetchPageTool({ fetchImpl: fakeFetch({ body: long }), cache: createPageCache() });
  const result = await execute(tool, { url: "https://example.com/big", maxChars: 800 });
  assert.equal(result.ok, true);
  assert.equal(result.value.truncated, true);
  assert.ok(result.value.chars <= 800);
});

test("fetch_page: optional summarize injection receives url/text/prompt and its answer is returned", async () => {
  const tool = createFetchPageTool({
    fetchImpl: fakeFetch({ body: "<html><body><p>Node 22 is the current LTS.</p></body></html>" }),
    cache: createPageCache(),
    summarize: async ({ url, text, prompt }) => `summary(${new URL(url).hostname}): ${prompt} -> ${text.includes("LTS")}`,
  });
  const result = await execute(tool, { url: "https://nodejs.org/en", prompt: "Which is LTS?" });
  assert.equal(result.ok, true);
  assert.equal(result.value.answer, "summary(nodejs.org): Which is LTS? -> true");
});

test("fetch_page: summarize failure does not fail the fetch", async () => {
  const tool = createFetchPageTool({
    fetchImpl: fakeFetch({ body: "<html><body><p>contenido</p></body></html>" }),
    cache: createPageCache(),
    summarize: async () => { throw new Error("boom"); },
  });
  const result = await execute(tool, { url: "https://example.com/x", prompt: "q" });
  assert.equal(result.ok, true);
  assert.match(result.value.text, /contenido/);
  assert.equal(result.value.answer, null);
});

test("fetch_page: non-html text is returned as-is (json endpoint)", async () => {
  const tool = createFetchPageTool({
    fetchImpl: fakeFetch({ contentType: "application/json", body: '{"version":"v22.1.0"}' }),
    cache: createPageCache(),
  });
  const result = await execute(tool, { url: "https://example.com/api" });
  assert.equal(result.ok, true);
  assert.match(result.value.text, /v22\.1\.0/);
});

test("fetch_page: tabla HTML sobrevive — filas v24/Krypton/LTS con prompt", async () => {
  const html = `<!doctype html><html><body>
  <table>
    <caption>Previous releases</caption>
    <tr><th>Version</th><th>Codename</th><th>Status</th><th>End of life</th></tr>
    <tr><td>v24</td><td>Krypton</td><td>LTS</td><td>2026-04-30</td></tr>
    <tr><td>v23</td><td>—</td><td>Current</td><td>2026-10-01</td></tr>
  </table>
  </body></html>`;
  const tool = createFetchPageTool({
    fetchImpl: fakeFetch({ body: html }),
    cache: createPageCache(),
  });
  const result = await execute(tool, {
    url: "https://nodejs.org/en/about/previous-releases",
    prompt: "LTS version Krypton",
    maxChars: 2000,
  });
  assert.equal(result.ok, true);
  assert.equal(result.value.relevantPassages, true);
  assert.match(result.value.text, /v24/);
  assert.match(result.value.text, /Krypton/);
  assert.match(result.value.text, /LTS/);
});

test("fetch_page: página con nav+tabla — la tabla sobrevive y el nav no domina", async () => {
  const nav = "<nav>" + "menu item ".repeat(200) + "</nav>";
  const html = `<!doctype html><html><body>${nav}
  <table>
    <tr><td>v24</td><td>Krypton</td><td>LTS</td><td>2026-04-30</td></tr>
  </table>
  </body></html>`;
  const tool = createFetchPageTool({
    fetchImpl: fakeFetch({ body: html }),
    cache: createPageCache(),
  });
  const result = await execute(tool, { url: "https://example.com/t", prompt: "Krypton LTS", maxChars: 2000 });
  assert.equal(result.ok, true);
  assert.equal(result.value.relevantPassages, true);
  assert.match(result.value.text, /v24 \| Krypton \| LTS/);
  // El nav (menú repetido) no debe ser el cuerpo principal.
  assert.doesNotMatch(result.value.text, /menu item menu item/);
});

test("fetch_page: relevantPassages true cuando hay match en una fila de tabla", async () => {
  const html = `<!doctype html><html><body>
  <table>
    <tr><td>v24</td><td>Krypton</td><td>LTS</td><td>2026-04-30</td></tr>
  </table>
  </body></html>`;
  const tool = createFetchPageTool({
    fetchImpl: fakeFetch({ body: html }),
    cache: createPageCache(),
  });
  const result = await execute(tool, { url: "https://example.com/t", prompt: "Krypton", maxChars: 2000 });
  assert.equal(result.ok, true);
  assert.equal(result.value.relevantPassages, true);
  assert.match(result.value.text, /v24 \| Krypton/);
});
