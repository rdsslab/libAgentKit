import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";

import {
  createWebSearchTool,
  duckDuckGoSearch,
  bingSearch,
  extractBingResults,
  autoWebSearch,
  searxngSearch,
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

test("searxng provider: maps {url,title,content} and requires the JSON format", async () => {
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://x");
    if (url.searchParams.get("format") !== "json") {
      response.writeHead(403); response.end("format not allowed");
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ results: [
      { title: "Node.js", url: "https://nodejs.org/es", content: "Sitio oficial de Node.js", publishedDate: "2026-01-02" },
    ] }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const outcome = await searxngSearch({
      baseUrl: `http://127.0.0.1:${server.address().port}`,
      query: "node.js", maxResults: 3,
    });
    assert.equal(outcome.engine, "searxng");
    assert.equal(outcome.results[0].url, "https://nodejs.org/es");
    assert.equal(outcome.results[0].snippet, "Sitio oficial de Node.js"); // SearXNG usa `content`
    assert.equal(outcome.results[0].date, "2026-01-02");
  } finally {
    server.close();
  }
  // Sin format=json habilitado, el error es accionable para el host.
  const bad = createServer((request, response) => { response.writeHead(403); response.end(); });
  await new Promise((resolve) => bad.listen(0, "127.0.0.1", resolve));
  try {
    await assert.rejects(
      () => searxngSearch({ baseUrl: `http://127.0.0.1:${bad.address().port}`, query: "x" }),
      /format=json habilitado/,
    );
  } finally {
    bad.close();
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

test("bing extractor: parses basic b_algo result blocks", () => {
  const html = `<html><body><ol id="b_results">
    <li class="b_algo"><h2><a href="https://nodejs.org/en">Node.js — Run JavaScript</a></h2>
      <div class="b_caption"><p>Node.js® is a free, open-source runtime.</p></div></li>
    <li class="b_algo"><h2><a href="https://example.com/x">Example</a></h2><p>Snippet two</p></li>
  </ol></body></html>`;
  const results = extractBingResults(html, 5);
  assert.equal(results.length, 2);
  assert.equal(results[0].url, "https://nodejs.org/en");
  assert.match(results[0].title, /Node\.js/);
  assert.match(results[0].snippet, /open-source/);
});

test("autoWebSearch: falls back when first provider fails", async () => {
  const out = await autoWebSearch({
    query: "test",
    maxResults: 3,
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes("bing.com")) throw new Error("bing blocked");
      // DDG path
      let sent = false;
      return {
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "text/html" }),
        body: { getReader: () => ({ read: async () => { if (sent) return { done: true }; sent = true; return { done: false, value: Buffer.from(DDG_HTML) }; } }) },
      };
    },
  });
  assert.equal(out.engine, "duckduckgo");
  assert.equal(out.results.length > 0, true);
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

test("web_search tool: el provider inyectable recibe el contexto de tool (scopeId) como 2º argumento", async () => {
  const captured = [];
  const search = async (input, ctx) => {
    captured.push(ctx ?? null);
    return { engine: "fake", results: [{ title: "T", url: "https://x.example/a", snippet: "s" }] };
  };
  const tool = createWebSearchTool({ search });
  // Con ctx completo (como lo pasa el loop: callId + toolContext de la sesión).
  await executeTool(tool, { query: "clima" }, { callId: "c1", scopeId: "chat-9", sessionId: "s-1", messageId: "m-1" }, limits);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].scopeId, "chat-9");
  assert.equal(captured[0].sessionId, "s-1");
  assert.equal(captured[0].messageId, "m-1");
  assert.equal(captured[0].callId, "c1");
  // Standalone (sin ctx): el segundo argumento existe pero llega undefined/null-safe.
  await executeTool(tool, { query: "otra" }, {}, limits);
  assert.equal(captured.length, 2);
  assert.equal(captured[1].scopeId, undefined);
});

test("bing extractor: desenvuelve redirects ck/a (u=a1<base64url>) y descarta wrappers rotos", () => {
  const target = "a1" + Buffer.from("https://www.iana.org/help/example-domains").toString("base64url");
  const html = `<ol id="b_results">
    <li class="b_algo"><h2><a href="https://www.bing.com/ck/a?!&amp;&amp;p=abc&amp;u=${target}&amp;ntb=1">IANA</a></h2><p>uno</p></li>
    <li class="b_algo"><h2><a href="https://www.bing.com/ck/a?!&amp;&amp;p=xyz&amp;u=no-es-base64-valido">Roto</a></h2><p>dos</p></li>
    <li class="b_algo"><h2><a href="https://example.com/directo">Directo</a></h2><p>tres</p></li>
  </ol>`;
  const results = extractBingResults(html, 5);
  // El wrapper sin destino útil se descarta: no es citable ni fetchable.
  assert.deepEqual(results.map((r) => r.url), ["https://www.iana.org/help/example-domains", "https://example.com/directo"]);
  assert.deepEqual(results.map((r) => r.title), ["IANA", "Directo"]);
});

test("bing extractor: acepta la variante u=<url percent-encoded>", () => {
  const html = `<li class="b_algo"><h2>
    <a href="https://www.bing.com/ck/a?u=https%3A%2F%2Fexample.org%2Fpage">Ejemplo</a></h2><p>s</p></li>`;
  const results = extractBingResults(html, 5);
  assert.equal(results[0].url, "https://example.org/page");
});

test("autoWebSearch: si Bing solo devuelve wrappers rotos, cae a DuckDuckGo", async () => {
  const bingHtml = `<li class="b_algo"><h2><a href="https://www.bing.com/ck/a?u=@@@">Roto</a></h2><p>s</p></li>`;
  const ddgHtml = `<a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fok">Bueno</a>`;
  const out = await autoWebSearch({
    query: "test",
    maxResults: 3,
    fetchImpl: async (url) => {
      const u = String(url);
      const html = u.includes("bing.com") ? bingHtml : ddgHtml;
      return {
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "text/html" }),
        body: {
          getReader: () => {
            let sent = false;
            return { read: async () => (sent ? { done: true } : ((sent = true), { done: false, value: Buffer.from(html) })) };
          },
        },
      };
    },
  });
  assert.equal(out.engine, "duckduckgo");
  assert.equal(out.results[0].url, "https://example.org/ok");
});
