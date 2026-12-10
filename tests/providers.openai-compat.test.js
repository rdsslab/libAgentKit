import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";

import { createOpenAICompatibleProvider } from "../src/providers/openai-compat.js";
import { AgentKitError } from "../src/contracts/errors.js";
import { tinyPng } from "./helpers.js";

/** Fake OpenAI-compatible server: /chat/completions with request capture. */
function startOpenAIFake({ body = null, status = 200, malformed = false } = {}) {
  const requests = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => { raw += chunk; });
    request.on("end", () => {
      requests.push({ url: request.url, body: raw ? JSON.parse(raw) : null, auth: request.headers.authorization ?? null });
      if (status !== 200) {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "bad" } }));
        return;
      }
      if (malformed) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end("<html>not json</html>");
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(body ?? {
        choices: [{ message: { role: "assistant", content: "listo" } }],
        usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 },
      }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, requests, baseUrl: `http://127.0.0.1:${server.address().port}/v1` }));
  });
}

async function withServer(options, fn) {
  const { server, requests, baseUrl } = await startOpenAIFake(options);
  try {
    return await fn({ requests, baseUrl });
  } finally {
    server.close();
  }
}

test("openai-compatible: chat round-trip with usage mapping", async () => {
  await withServer({}, async ({ baseUrl }) => {
    const provider = createOpenAICompatibleProvider({ baseUrl, model: "fake", apiKey: "sk-test" });
    const response = await provider.chat({ messages: [{ role: "user", text: "hola" }], tools: [] });
    assert.equal(response.text, "listo");
    assert.equal(response.usage.inputTokens, 9);
    assert.equal(response.usage.totalTokens, 12);
  });
});

test("openai-compatible: images become data URLs; credentials stay on the configured host", async () => {
  await withServer({}, async ({ requests, baseUrl }) => {
    const provider = createOpenAICompatibleProvider({ baseUrl, model: "fake", apiKey: "sk-secret" });
    await provider.chat({ messages: [{ role: "user", text: "¿qué ves?", images: [{ mimeType: "image/png", dataBase64: tinyPng().toString("base64") }] }], tools: [] });
    const sent = requests[0];
    assert.equal(sent.auth, "Bearer sk-secret");
    const parts = sent.body.messages[0].content;
    assert.equal(parts[0].type, "text");
    assert.match(parts[1].image_url.url, /^data:image\/png;base64,/);
  });
});

test("openai-compatible: string tool-call arguments parse into objects; garbage stays honest", async () => {
  await withServer({
    body: {
      choices: [{ message: { content: "", tool_calls: [
        { id: "c1", type: "function", function: { name: "echo", arguments: "{\"value\":\"x\"}" } },
        { id: "c2", type: "function", function: { name: "echo", arguments: "{no-json" } },
      ] } }],
    },
  }, async ({ baseUrl }) => {
    const provider = createOpenAICompatibleProvider({ baseUrl, model: "fake" });
    const response = await provider.chat({ messages: [], tools: [] });
    assert.deepEqual(response.toolCalls[0].arguments, { value: "x" });
    assert.ok(response.toolCalls[1].arguments.__invalidArguments);
  });
});

test("openai-compatible: HTTP 400 → PROVIDER_PROTOCOL; 500 → PROVIDER_UNAVAILABLE", async () => {
  await withServer({ status: 400 }, async ({ baseUrl }) => {
    const provider = createOpenAICompatibleProvider({ baseUrl, model: "fake" });
    await assert.rejects(() => provider.chat({ messages: [] }), (error) => error.code === "PROVIDER_PROTOCOL");
  });
  await withServer({ status: 503 }, async ({ baseUrl }) => {
    const provider = createOpenAICompatibleProvider({ baseUrl, model: "fake" });
    await assert.rejects(() => provider.chat({ messages: [] }), (error) => error.code === "PROVIDER_UNAVAILABLE");
  });
});

test("openai-compatible: non-JSON 200 body is a protocol error", async () => {
  await withServer({ malformed: true }, async ({ baseUrl }) => {
    const provider = createOpenAICompatibleProvider({ baseUrl, model: "fake" });
    await assert.rejects(() => provider.chat({ messages: [] }), (error) => error.code === "PROVIDER_PROTOCOL");
  });
});

test("openai-compatible: no standard capability introspection → unknown unless declared", async () => {
  await withServer({}, async ({ baseUrl }) => {
    const provider = createOpenAICompatibleProvider({ baseUrl, model: "fake" });
    const caps = provider.capabilities();
    assert.equal(caps.vision.value, "unknown");
    assert.equal(caps.vision.source, "none");
    const declared = createOpenAICompatibleProvider({ baseUrl, model: "fake", capabilities: { vision: true } });
    assert.equal(declared.capabilities().vision.value, "supported");
    assert.equal(declared.capabilities().vision.source, "host-override");
  });
});

test("openai-compatible: aborting the request surfaces cancellation", async () => {
  const hung = createServer(() => { /* never responds */ });
  await new Promise((resolve) => hung.listen(0, "127.0.0.1", resolve));
  try {
    const provider = createOpenAICompatibleProvider({ baseUrl: `http://127.0.0.1:${hung.address().port}/v1`, model: "fake" });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(() => provider.chat({ messages: [], signal: controller.signal }), (error) => error.code === "PROVIDER_CANCELLED");
  } finally {
    hung.close();
  }
});

test("openai-compatible: refreshCapabilities resolves instead of throwing (ReferenceError regression)", async () => {
  // El proveedor no tiene introspección estándar: refrescar no puede detectar
  // nada, pero DEBE resolver con las mismas capacidades. Antes lanzaba
  // "ReferenceError: capabilities is not defined" (desde v0.9.0).
  const provider = createOpenAICompatibleProvider({ baseUrl: "http://127.0.0.1:9/v1", model: "fake" });
  const declared = provider.capabilities();
  const refreshed = await provider.refreshCapabilities();
  assert.deepEqual(refreshed, declared);
  assert.equal(refreshed.contextWindow.value, null);
  assert.equal(refreshed.vision.value, "unknown");

  // Un host que declare capacidades las conserva tras refrescar.
  const withHost = createOpenAICompatibleProvider({
    baseUrl: "http://127.0.0.1:9/v1",
    model: "fake",
    capabilities: { contextWindow: 8192, vision: true, toolCalling: true },
  });
  const afterRefresh = await withHost.refreshCapabilities();
  assert.equal(afterRefresh.contextWindow.value, 8192);
  assert.equal(afterRefresh.vision.value, "supported");
  assert.equal(afterRefresh.toolCalling.value, "supported");
});
