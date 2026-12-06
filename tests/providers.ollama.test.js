import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";

import { createOllamaProvider } from "../src/providers/ollama.js";
import { AgentKitError } from "../src/contracts/errors.js";

/** Fake Ollama server: /api/chat, /api/tags, /api/show with request capture. */
function startOllamaFake({ chatBody = null, tagsBody = null, showBody = null, status = 200, malformed = false } = {}) {
  const requests = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => { raw += chunk; });
    request.on("end", () => {
      requests.push({ url: request.url, method: request.method, body: raw ? JSON.parse(raw) : null });
      if (request.url === "/api/chat") {
        if (status !== 200) {
          response.writeHead(status, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "boom" }));
          return;
        }
        if (malformed) {
          response.writeHead(200, { "content-type": "application/json" });
          response.end("{not json");
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(chatBody ?? {
          model: "fake",
          message: { role: "assistant", content: "hola" },
          done: true,
          prompt_eval_count: 12,
          eval_count: 5,
        }));
        return;
      }
      if (request.url === "/api/tags") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(tagsBody ?? {
          models: [{ name: "fake:latest", capabilities: ["completion", "vision", "tools"] }],
        }));
        return;
      }
      if (request.url === "/api/show") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(showBody ?? { model_info: { "qwen3.context_length": 32768 } }));
        return;
      }
      response.writeHead(404);
      response.end("{}");
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, requests, baseUrl: `http://127.0.0.1:${server.address().port}` }));
  });
}

async function withServer(options, fn) {
  const { server, requests, baseUrl } = await startOllamaFake(options);
  try {
    return await fn({ requests, baseUrl });
  } finally {
    server.close();
  }
}

test("ollama: chat round-trip with usage mapping", async () => {
  await withServer({}, async ({ baseUrl }) => {
    const provider = createOllamaProvider({ baseUrl, model: "fake" });
    const response = await provider.chat({ messages: [{ role: "user", text: "hola" }], tools: [] });
    assert.equal(response.text, "hola");
    assert.equal(response.usage.inputTokens, 12);
    assert.equal(response.usage.outputTokens, 5);
    assert.equal(response.usage.totalTokens, 17);
    assert.equal(response.usage.reportedBy, "ollama");
  });
});

test("ollama: images travel as base64 arrays; tools as typed functions", async () => {
  await withServer({}, async ({ requests, baseUrl }) => {
    const provider = createOllamaProvider({ baseUrl, model: "fake" });
    await provider.chat({
      messages: [{ role: "user", text: "¿qué ves?", images: [{ mimeType: "image/png", dataBase64: "aGk=" }] }],
      tools: [{ name: "echo", description: "x", parameters: { type: "object" } }],
    });
    const sent = requests.find((r) => r.url === "/api/chat");
    assert.deepEqual(sent.body.messages[0].images, ["aGk="]);
    assert.equal(sent.body.tools[0].function.name, "echo");
    assert.equal(sent.body.stream, false);
  });
});

test("ollama: tool calls with object arguments are normalized", async () => {
  await withServer({
    chatBody: { message: { content: "", tool_calls: [{ function: { name: "echo", arguments: { value: "x" } } }] }, prompt_eval_count: 1, eval_count: 1 },
  }, async ({ baseUrl }) => {
    const provider = createOllamaProvider({ baseUrl, model: "fake" });
    const response = await provider.chat({ messages: [], tools: [] });
    assert.equal(response.toolCalls[0].name, "echo");
    assert.deepEqual(response.toolCalls[0].arguments, { value: "x" });
  });
});

test("ollama: HTTP 500 maps to PROVIDER_UNAVAILABLE; malformed body to PROVIDER_PROTOCOL", async () => {
  await withServer({ status: 500 }, async ({ baseUrl }) => {
    const provider = createOllamaProvider({ baseUrl, model: "fake" });
    await assert.rejects(() => provider.chat({ messages: [] }), (error) => error instanceof AgentKitError && error.code === "PROVIDER_UNAVAILABLE");
  });
  await withServer({ malformed: true }, async ({ baseUrl }) => {
    const provider = createOllamaProvider({ baseUrl, model: "fake" });
    await assert.rejects(() => provider.chat({ messages: [] }), (error) => error.code === "PROVIDER_PROTOCOL");
  });
});

test("ollama: unreachable endpoint maps to PROVIDER_UNAVAILABLE (not a crash)", async () => {
  const provider = createOllamaProvider({ baseUrl: "http://127.0.0.1:1", model: "fake", timeoutMs: 500 });
  await assert.rejects(() => provider.chat({ messages: [] }), (error) => error.code === "PROVIDER_UNAVAILABLE");
});

test("ollama: timeout maps to PROVIDER_TIMEOUT (constructor knob reaches the request)", async () => {
  const hung = createServer(() => { /* never responds */ });
  await new Promise((resolve) => hung.listen(0, "127.0.0.1", resolve));
  try {
    const provider = createOllamaProvider({ baseUrl: `http://127.0.0.1:${hung.address().port}`, model: "fake", timeoutMs: 200 });
    await assert.rejects(() => provider.chat({ messages: [] }), (error) => error.code === "PROVIDER_TIMEOUT");
  } finally {
    hung.close();
  }
});

test("ollama: capabilities detected from /api/tags with TTL cache and invalidation", async () => {
  await withServer({}, async ({ requests, baseUrl }) => {
    const provider = createOllamaProvider({ baseUrl, model: "fake" });
    const caps = await provider.refreshCapabilities();
    assert.equal(caps.vision.value, "supported");
    assert.equal(caps.vision.source, "detected");
    assert.equal(caps.toolCalling.value, "supported");
    assert.equal(caps.contextWindow.value, 32768);

    const tagsCalls = () => requests.filter((r) => r.url === "/api/tags").length;
    const before = tagsCalls();
    provider.capabilities(); // cached: no new request
    provider.capabilities();
    assert.equal(tagsCalls(), before);

    provider.invalidateCapabilities();
    await provider.refreshCapabilities();
    assert.equal(tagsCalls(), before + 1);
  });
});

test("ollama: a model without declared capabilities detects 'unsupported', not 'unknown'", async () => {
  await withServer({
    tagsBody: { models: [{ name: "fake:latest", capabilities: ["completion"] }] },
  }, async ({ baseUrl }) => {
    const provider = createOllamaProvider({ baseUrl, model: "fake" });
    const caps = await provider.refreshCapabilities();
    assert.equal(caps.vision.value, "unsupported");
  });
});

test("ollama: host override always wins over detection", async () => {
  await withServer({}, async ({ baseUrl }) => {
    const provider = createOllamaProvider({ baseUrl, model: "fake", capabilities: { vision: false, toolCalling: true } });
    const caps = await provider.refreshCapabilities();
    assert.equal(caps.vision.value, "unsupported");
    assert.equal(caps.vision.source, "host-override");
  });
});
