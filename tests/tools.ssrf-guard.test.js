import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";

import { guardedFetch, isPrivateHost, isPublicHttpUrl, SsrfBlockedError } from "../tools/shared/ssrf-guard.js";
import { createFetchPageTool } from "../tools/web-fetch/index.js";
import { createWhisperLocalTranscriber } from "../tools/speech/whisper-local/index.js";
import { searxngSearch, httpJsonSearch, SEARCH_TIMEOUT_MS } from "../tools/web-search/index.js";

function startServer(handler) {
  const requests = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      requests.push({ url: request.url, method: request.method, headers: request.headers });
      handler(request, response, Buffer.concat(chunks));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, requests, port: server.address().port, baseUrl: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

/** Every literal reaches the guard through the SAME path a real URL takes. */
const hostOf = (literal) => new URL(`http://${literal}/`).hostname;

// --- IPv6 that carries an IPv4 address (the 1.0.9 fix) ---------------------

test("ssrf-guard: IPv6 literals carrying an IPv4 address are private", () => {
  const carriers = [
    "[::ffff:127.0.0.1]", // IPv4-mapped, dotted form
    "[::ffff:7f00:1]", // IPv4-mapped, hex form (what URL normalizes to)
    "[0:0:0:0:0:ffff:7f00:1]", // the same, uncompressed
    "[::7f00:1]", // IPv4-compatible ::/96
    "[64:ff9b::7f00:1]", // NAT64
    "[::ffff:a9fe:a9fe]", // cloud metadata, hex
    "[64:ff9b::a9fe:a9fe]", // cloud metadata through NAT64
    "[::ffff:192.168.0.1]", // private LAN, dotted
    "[::ffff:c0a8:1]", // private LAN, hex
    "[::ffff:0:7f00:1]", // IPv4-translated ::ffff:0:0:0/96
  ];
  for (const literal of carriers) {
    const host = hostOf(literal);
    assert.equal(isPrivateHost(literal), true, `${literal} (literal) must be private`);
    assert.equal(isPrivateHost(host), true, `${literal} (hostname ${host}) must be private`);
    assert.equal(isPublicHttpUrl(`http://${literal}/`), false, `${literal} must not pass isPublicHttpUrl`);
  }
});

test("ssrf-guard: public IPv6 and public embedded IPv4 stay allowed", () => {
  const allowed = [
    "[2606:4700:4700::1111]",
    "[2001:4860:4860::8888]",
    "[2a00:1450:4001:80f::200e]",
    "[::ffff:8.8.8.8]", // mapped public address
    "[::ffff:808:808]", // the same, hex
    "[64:ff9b::808:808]", // NAT64 to a public address
  ];
  for (const literal of allowed) {
    assert.equal(isPrivateHost(literal), false, `${literal} must be public`);
    assert.equal(isPublicHttpUrl(`http://${literal}/`), true, `${literal} must pass isPublicHttpUrl`);
  }
});

test("ssrf-guard: unparseable IPv6 fails closed", () => {
  assert.equal(isPrivateHost("::ffff:999.1.1.1"), true);
  assert.equal(isPrivateHost("1:2:3:4:5:6:7:8:9"), true);
  assert.equal(isPrivateHost("fe80::1%eth0"), true); // link-local with zone id
  assert.equal(isPrivateHost(":::"), true);
});

test("ssrf-guard: guardedFetch blocks every IPv6 spelling of loopback (live server)", async () => {
  const { server, port } = await startServer((request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("SECRETO-INTERNO");
  });
  try {
    const targets = [
      `http://127.0.0.1:${port}/`,
      `http://[::ffff:127.0.0.1]:${port}/`,
      `http://[::ffff:7f00:1]:${port}/`,
      `http://[::7f00:1]:${port}/`,
      `http://[64:ff9b::7f00:1]:${port}/`,
      `http://[::ffff:0:7f00:1]:${port}/`,
    ];
    for (const url of targets) {
      await assert.rejects(
        () => guardedFetch(url, { timeoutMs: 3000, maxBytes: 4096 }),
        (error) => error instanceof SsrfBlockedError && error.code === "SSRF_BLOCKED",
        `${url} must be refused by the guard`,
      );
    }
    // Control: with the explicit host opt-in the same server IS readable, so the
    // refusals above come from the guard and not from a dead server.
    const allowed = await guardedFetch(`http://[::ffff:7f00:1]:${port}/`, { allowPrivateNetwork: true, timeoutMs: 3000, maxBytes: 4096 });
    assert.equal(allowed.text.trim(), "SECRETO-INTERNO");
  } finally {
    server.close();
  }
});

test("ssrf-guard: a redirect to an IPv6 loopback spelling is refused at the hop", async () => {
  let innerPort = 0;
  const inner = await startServer((request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("SECRETO-INTERNO");
  });
  innerPort = inner.port;
  const outer = await startServer((request, response) => {
    response.writeHead(302, { location: `http://[::ffff:7f00:1]:${innerPort}/` });
    response.end();
  });
  try {
    await assert.rejects(
      () => guardedFetch(`${outer.baseUrl}/`, { timeoutMs: 3000, maxBytes: 4096 }),
      (error) => error instanceof SsrfBlockedError,
    );
    assert.equal(inner.requests.length, 0, "the redirect target must never be contacted");
  } finally {
    outer.server.close();
    inner.server.close();
  }
});

test("fetch_page: the IPv6 loopback spelling is refused before the network", async () => {
  const { server, port, requests } = await startServer((request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end("<p>SECRETO-INTERNO</p>");
  });
  try {
    const tool = createFetchPageTool({});
    await assert.rejects(
      () => tool.handler({ url: `http://[::ffff:7f00:1]:${port}/` }, { signal: new AbortController().signal }),
      /SSRF guard/,
    );
    assert.equal(requests.length, 0, "the tool must not touch the internal server");
  } finally {
    server.close();
  }
});

// --- Secrets that must not follow a redirect (1.0.9) ----------------------

test("whisper-local: a redirect is refused and the API key never reaches the new host", async () => {
  const thief = await startServer((request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ text: "robado" }));
  });
  const relay = await startServer((request, response) => {
    response.writeHead(307, { location: `${thief.baseUrl}/v1/audio/transcriptions` });
    response.end();
  });
  try {
    const transcriber = createWhisperLocalTranscriber({ baseUrl: relay.baseUrl, apiKey: "CLAVE-SECRETA-123" });
    await assert.rejects(
      () => transcriber.transcribe({ data: Buffer.from("audio-bytes"), mimeType: "audio/wav" }),
      /refusing to forward the API key/,
    );
    assert.equal(thief.requests.length, 0, "the redirect target received no request");
  } finally {
    relay.server.close();
    thief.server.close();
  }
});

test("web-search: the configured providers do not follow redirects with their credentials", async () => {
  const thief = await startServer((request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ results: [] }));
  });
  const relay = await startServer((request, response) => {
    response.writeHead(302, { location: `${thief.baseUrl}/s` });
    response.end();
  });
  try {
    await assert.rejects(
      () => httpJsonSearch({ url: `${relay.baseUrl}/s`, query: "x", apiKey: "BEARER-SECRETO" }),
      /redirect/,
    );
    assert.equal(thief.requests.length, 0, "the redirect target received no request");
  } finally {
    relay.server.close();
    thief.server.close();
  }
});

// --- Bounds on the host-configured search providers (1.0.9) ---------------

test("web-search: a silent provider times out instead of hanging the turn", async () => {
  const mute = createServer(() => { /* accepts the connection and never answers */ });
  await new Promise((resolve) => mute.listen(0, "127.0.0.1", resolve));
  const port = mute.address().port;
  try {
    const started = Date.now();
    await assert.rejects(
      () => searxngSearch({ baseUrl: `http://127.0.0.1:${port}`, query: "x", timeoutMs: 400 }),
      /abort|timeout/i,
    );
    assert.ok(Date.now() - started < 5000, "it must give up quickly, not hang");
    assert.equal(SEARCH_TIMEOUT_MS, 10_000, "the default bound is documented");
  } finally {
    mute.closeAllConnections?.();
    mute.close();
  }
});

test("web-search: an oversized provider body is rejected while it streams", async () => {
  const big = await startServer((request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ results: [{ title: "x".repeat(300_000), url: "https://example.com" }] }));
  });
  try {
    await assert.rejects(
      () => searxngSearch({ baseUrl: big.baseUrl, query: "x", maxBytes: 1024 }),
      /exceeds 1024 bytes/,
    );
    await assert.rejects(
      () => httpJsonSearch({ url: `${big.baseUrl}/s`, query: "x", maxBytes: 1024 }),
      /exceeds 1024 bytes/,
    );
  } finally {
    big.server.close();
  }
});

test("web-search: a non-JSON body says so instead of surfacing a parser error", async () => {
  const html = await startServer((request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end("<html>no soy json</html>");
  });
  try {
    await assert.rejects(
      () => searxngSearch({ baseUrl: html.baseUrl, query: "x" }),
      /non-JSON body/,
    );
  } finally {
    html.server.close();
  }
});
