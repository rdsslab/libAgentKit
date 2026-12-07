import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";

import {
  createWebSearchTool,
  duckDuckGoSearch,
  httpJsonSearch,
  guardedFetch,
  isPrivateHost,
  isPublicHttpUrl,
} from "../tools/web-search/index.js";
import { executeTool } from "../src/core/tools.js";
import { resolveLimits } from "../src/core/limits.js";

const limits = resolveLimits({});

test("ssrf-guard: literal hosts and IP tricks are refused", () => {
  assert.equal(isPrivateHost("127.0.0.1"), true);
  assert.equal(isPrivateHost("localhost"), true);
  assert.equal(isPrivateHost("169.254.169.254"), true); // cloud metadata
  assert.equal(isPrivateHost("10.0.0.5"), true);
  assert.equal(isPrivateHost("192.168.1.10"), true);
  assert.equal(isPrivateHost("::1"), true);
  assert.equal(isPrivateHost("::ffff:127.0.0.1"), true);
  assert.equal(isPrivateHost("metadata.google.internal"), true);
  assert.equal(isPrivateHost("2130706433"), true); // decimal form of 127.0.0.1
  assert.equal(isPrivateHost("0x7f000001"), true); // hex form
  assert.equal(isPrivateHost("example.com"), false);
  assert.equal(isPublicHttpUrl("http://example.com/x"), true);
  assert.equal(isPublicHttpUrl("file:///etc/passwd"), false);
  assert.equal(isPublicHttpUrl("http://127.0.0.1/"), false);
});

test("ssrf-guard: guardedFetch refuses private targets even via redirects", async () => {
  await assert.rejects(
    () => guardedFetch("http://127.0.0.1:9/x", { timeoutMs: 1000 }),
    /SSRF guard/,
  );
  // Redirect chain public → private: blocked at the SECOND hop (scripted fetch).
  let hop = 0;
  const fetchImpl = async (url) => {
    hop += 1;
    return {
      ok: true,
      status: 302,
      headers: new Headers({ location: hop === 1 ? "http://127.0.0.1:9/steal" : "http://x.example/" }),
      body: null,
    };
  };
  await assert.rejects(
    () => guardedFetch("http://public.example/redir", { fetchImpl, timeoutMs: 2000 }),
    /SSRF guard/,
  );
});

test("ssrf-guard: response size and content type are capped", async () => {
  const big = createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end("<html>" + "x".repeat(3 * 1024 * 1024) + "</html>");
  });
  await new Promise((resolve) => big.listen(0, "127.0.0.1", resolve));
  try {
    await assert.rejects(
      () => guardedFetch(`http://127.0.0.1:${big.address().port}/`, { allowPrivateNetwork: true, maxBytes: 1024 }),
      /exceeds/,
    );
  } finally {
    big.close();
  }
  const binary = createServer((request, response) => {
    response.writeHead(200, { "content-type": "application/octet-stream" });
    response.end(Buffer.alloc(16));
  });
  await new Promise((resolve) => binary.listen(0, "127.0.0.1", resolve));
  try {
    await assert.rejects(
      () => guardedFetch(`http://127.0.0.1:${binary.address().port}/`, { allowPrivateNetwork: true }),
      /non-textual/,
    );
  } finally {
    binary.close();
  }
});

const DDG_HTML = `<html><body>
<div class="result results_links">
  <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fpage&amp;rut=x">Resultado <b>uno</b></a>
  <a class="result__snippet" href="#">Fragmento de la p&#225;gina uno</a>
</div>
<div class="result">
  <a rel="nofollow" class="result__a" href="https://example.net/two">Resultado dos</a>
  <a class="result__snippet" href="#">Fragmento dos</a>
</div>
</body></html>`;

test("duckduckgo extractor: wrapped URLs decode; snippets attach in order", async () => {
  const bytes = Buffer.from(DDG_HTML);
  let sent = false;
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "text/html" }),
    body: {
      getReader: () => ({
        read: async () => {
          if (sent) return { done: true };
          sent = true;
          return { done: false, value: bytes };
        },
      }),
    },
  });
  const outcome = await duckDuckGoSearch({ query: "test", maxResults: 5, fetchImpl });
  assert.equal(outcome.engine, "duckduckgo");
  assert.equal(outcome.results[0].url, "https://example.org/page");
  assert.equal(outcome.results[0].title, "Resultado uno");
  assert.equal(outcome.results[0].snippet, "Fragmento de la página uno");
});

test("http-json provider: maps rows to the evidence shape", async () => {
  const server = createServer((request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ results: [
      { title: "Doc", url: "https://docs.example/x", snippet: "passage", date: "2026-01-01" },
    ] }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const outcome = await httpJsonSearch({
      url: `http://127.0.0.1:${server.address().port}/search`,
      query: "q", maxResults: 5,
    });
    assert.equal(outcome.results[0].title, "Doc");
    assert.equal(outcome.results[0].date, "2026-01-01");
  } finally {
    server.close();
  }
});

test("web_search tool: an anti-bot challenge is reported as a block, not as '0 results'", async () => {
  // DDG returns HTTP 202 + an anomaly page when it blocks scraping.
  let sent = false;
  const fetchImpl = async () => ({
    ok: true,
    status: 202,
    headers: new Headers({ "content-type": "text/html" }),
    body: {
      getReader: () => ({
        read: async () => {
          if (sent) return { done: true };
          sent = true;
          return { done: false, value: Buffer.from("<html>anomaly detected — challenge required</html>") };
        },
      }),
    },
  });
  const tool = createWebSearchTool({ search: (input) => duckDuckGoSearch({ ...input, fetchImpl }) });
  const result = await executeTool(tool, { query: "test" }, {}, limits);
  assert.equal(result.ok, false); // surfaces to the model as TOOL_EXECUTION_ERROR
  assert.match(result.error.message, /anti-bot challenge/);
});

test("web_search tool: results are labeled untrusted; empty results say so", async () => {
  const search = async ({ query }) => ({
    engine: "fake",
    results: query === "vacio" ? [] : [{ title: "T", url: "https://x.example/a", snippet: "s" }],
  });
  const tool = createWebSearchTool({ search });
  const found = await executeTool(tool, { query: "clima quito" }, {}, limits);
  assert.equal(found.ok, true);
  const payload = JSON.parse(found.modelText);
  assert.equal(payload.count, 1);
  assert.match(payload.note, /[Uu]ntrusted/);

  const empty = await executeTool(tool, { query: "vacio" }, {}, limits);
  assert.match(JSON.parse(empty.modelText).note, /No results/);
});
