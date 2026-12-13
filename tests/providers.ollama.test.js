import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";

import { createOllamaProvider } from "../src/providers/ollama.js";
import { AgentKitError } from "../src/contracts/errors.js";

/** Fake Ollama server: /api/chat, /api/tags, /api/show, /api/ps, /api/generate with request capture. */
function startOllamaFake({
  chatBody = null,
  tagsBody = null,
  showBody = null,
  status = 200,
  malformed = false,
  chatErrors = null, // cola de { status, body } para /api/chat; agotada la cola, éxito
  psBody = null,
  generateStatus = 200,
} = {}) {
  const requests = [];
  const pendingErrors = Array.isArray(chatErrors) ? [...chatErrors] : null;
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => { raw += chunk; });
    request.on("end", () => {
      requests.push({ url: request.url, method: request.method, body: raw ? JSON.parse(raw) : null });
      if (request.url === "/api/chat") {
        const queued = pendingErrors && pendingErrors.length > 0 ? pendingErrors.shift() : null;
        const failStatus = queued ? queued.status : (pendingErrors ? 200 : status);
        if (failStatus !== 200) {
          response.writeHead(failStatus, { "content-type": "application/json" });
          response.end(JSON.stringify(queued ? queued.body : { error: "boom" }));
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
      if (request.url === "/api/ps") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(psBody ?? { models: [] }));
        return;
      }
      if (request.url === "/api/generate") {
        response.writeHead(generateStatus, { "content-type": "application/json" });
        response.end(JSON.stringify({ model: "fake", done: true }));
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

// ---- Contexto de la instancia cargada (informe ollama-bot, puntos 1 y 3) ----

const OVERFLOW_BODY = {
  error: "request (5179 tokens) exceeds the available context size (4096 tokens), try increasing it",
};

test("ollama: el 400 de contexto de la instancia cargada mapea a PROVIDER_CONTEXT_OVERFLOW con detalles", async () => {
  await withServer({
    chatErrors: [{ status: 400, body: OVERFLOW_BODY }],
  }, async ({ baseUrl }) => {
    const provider = createOllamaProvider({ baseUrl, model: "fake" });
    await assert.rejects(
      () => provider.chat({ messages: [{ role: "user", text: "hola" }], tools: [] }),
      (error) => {
        assert.ok(error instanceof AgentKitError);
        assert.equal(error.code, "PROVIDER_CONTEXT_OVERFLOW");
        assert.equal(error.recoverable, true);
        assert.equal(error.details.httpStatus, 400);
        assert.equal(error.details.requestedTokens, 5179);
        assert.equal(error.details.servedTokens, 4096);
        return true;
      },
    );
  });
});

test("ollama: un 400 ajeno al contexto sigue siendo PROVIDER_PROTOCOL (ahora con httpStatus)", async () => {
  await withServer({
    chatErrors: [{ status: 400, body: { error: "model is required" } }],
  }, async ({ baseUrl }) => {
    const provider = createOllamaProvider({ baseUrl, model: "fake" });
    await assert.rejects(
      () => provider.chat({ messages: [{ role: "user", text: "hola" }], tools: [] }),
      (error) => {
        assert.ok(error instanceof AgentKitError);
        assert.equal(error.code, "PROVIDER_PROTOCOL");
        assert.equal(error.details.httpStatus, 400);
        return true;
      },
    );
  });
});

test("ollama: contextMismatch 'reload' descarga el modelo (keep_alive: 0) y reintenta una vez", async () => {
  await withServer({
    chatErrors: [{ status: 400, body: OVERFLOW_BODY }],
    contextMismatchSeen: true,
  }, async ({ requests, baseUrl }) => {
    const provider = createOllamaProvider({ baseUrl, model: "fake", contextMismatch: "reload" });
    const response = await provider.chat({ messages: [{ role: "user", text: "hola" }], tools: [] });
    assert.equal(response.text, "hola");
    const generateCalls = requests.filter((r) => r.url === "/api/generate");
    assert.equal(generateCalls.length, 1, "exactamente una descarga");
    assert.deepEqual(generateCalls[0].body, { model: "fake", keep_alive: 0 });
    const chatCalls = requests.filter((r) => r.url === "/api/chat");
    assert.equal(chatCalls.length, 2, "la petición original y el reintento");
  });
});

test("ollama: si el reintento vuelve a desbordar, PROVIDER_CONTEXT_OVERFLOW con reloaded: true", async () => {
  await withServer({
    chatErrors: [
      { status: 400, body: OVERFLOW_BODY },
      { status: 400, body: OVERFLOW_BODY },
    ],
  }, async ({ requests, baseUrl }) => {
    const provider = createOllamaProvider({ baseUrl, model: "fake", contextMismatch: "reload" });
    await assert.rejects(
      () => provider.chat({ messages: [{ role: "user", text: "hola" }], tools: [] }),
      (error) => {
        assert.equal(error.code, "PROVIDER_CONTEXT_OVERFLOW");
        assert.equal(error.details.reloaded, true);
        return true;
      },
    );
    assert.equal(requests.filter((r) => r.url === "/api/generate").length, 1, "no se insiste más de una vez");
  });
});

test("ollama: en modo 'error' (default) NO hay descarga ni reintento", async () => {
  await withServer({
    chatErrors: [{ status: 400, body: OVERFLOW_BODY }],
  }, async ({ requests, baseUrl }) => {
    const provider = createOllamaProvider({ baseUrl, model: "fake" });
    await assert.rejects(
      () => provider.chat({ messages: [{ role: "user", text: "hola" }], tools: [] }),
      (error) => error.code === "PROVIDER_CONTEXT_OVERFLOW",
    );
    assert.equal(requests.filter((r) => r.url === "/api/generate").length, 0);
    assert.equal(requests.filter((r) => r.url === "/api/chat").length, 1);
  });
});

test("ollama: contextMismatch inválido se rechaza al construir", async () => {
  assert.throws(() => createOllamaProvider({ baseUrl: "http://x", model: "m", contextMismatch: "auto" }), TypeError);
});

test("ollama: loadedContext lee /api/ps; sin modelo cargado o endpoint caído nunca lanza", async () => {
  await withServer({
    psBody: { models: [{ name: "fake:latest", context_length: 4096 }] },
  }, async ({ baseUrl }) => {
    const provider = createOllamaProvider({ baseUrl, model: "fake" });
    assert.deepEqual(await provider.loadedContext(), { loaded: true, contextLength: 4096, model: "fake" });
  });
  await withServer({
    psBody: { models: [{ name: "otro:latest", context_length: 8192 }] },
  }, async ({ baseUrl }) => {
    const provider = createOllamaProvider({ baseUrl, model: "fake" });
    assert.deepEqual(await provider.loadedContext(), { loaded: false, contextLength: null, model: "fake" });
  });
  await withServer({}, async ({ baseUrl }) => {
    // El fake responde 200 con {models:[]} para /api/ps: modelo no cargado.
    const provider = createOllamaProvider({ baseUrl, model: "fake" });
    assert.deepEqual(await provider.loadedContext(), { loaded: false, contextLength: null, model: "fake" });
  });
});

test("ollama: ensureContext descarga solo si el contexto servido es menor", async () => {
  await withServer({
    psBody: { models: [{ name: "fake:latest", context_length: 4096 }] },
  }, async ({ requests, baseUrl }) => {
    const provider = createOllamaProvider({ baseUrl, model: "fake" });
    const cured = await provider.ensureContext(32768);
    assert.deepEqual(cured, { reloaded: true, servedContext: 4096 });
    assert.equal(requests.filter((r) => r.url === "/api/generate").length, 1);
    requests.length = 0; // limpiar para el siguiente caso

    const enough = await provider.ensureContext(4096); // servido >= pedido: no toca nada
    assert.deepEqual(enough, { reloaded: false, servedContext: 4096 });
    assert.equal(requests.filter((r) => r.url === "/api/generate").length, 0);
  });
  await withServer({}, async ({ requests, baseUrl }) => {
    // /api/ps sin el modelo (no cargado o versión sin context_length): no descarga.
    const provider = createOllamaProvider({ baseUrl, model: "fake" });
    const unknown = await provider.ensureContext(8192);
    assert.deepEqual(unknown, { reloaded: false, servedContext: null });
    assert.equal(requests.filter((r) => r.url === "/api/generate").length, 0);
    await assert.rejects(() => provider.ensureContext(0), TypeError);
  });
});

// ---- Contrato de wire format: parámetros de modelo ANIDADOS en options ----

test("ollama: los parámetros de modelo viajan anidados en body.options; keep_alive/format/think al raíz", async () => {
  await withServer({}, async ({ requests, baseUrl }) => {
    const provider = createOllamaProvider({
      baseUrl,
      model: "fake",
      options: { num_ctx: 32768, num_predict: 256, repeat_penalty: 1.1, keep_alive: "5m", format: "json" },
    });
    await provider.chat({ messages: [{ role: "user", text: "hola" }], tools: [] });
    const sent = requests.find((r) => r.url === "/api/chat");
    // Parámetros de modelo: ANIDADOS (en el raíz Ollama los ignoraba en silencio).
    assert.deepEqual(sent.body.options, { num_ctx: 32768, num_predict: 256, repeat_penalty: 1.1 });
    assert.equal(sent.body.num_ctx, undefined, "num_ctx NO va al raíz");
    // Campos de petición: RAÍZ (dentro de options Ollama no los leería).
    assert.equal(sent.body.keep_alive, "5m");
    assert.equal(sent.body.format, "json");
  });
});

test("ollama: un host que ya pasaba options anidado sigue funcionando; las claves planas ganan", async () => {
  await withServer({}, async ({ requests, baseUrl }) => {
    const provider = createOllamaProvider({
      baseUrl,
      model: "fake",
      options: { num_ctx: 32768, options: { num_ctx: 8192, temperature: 0.5 } }, // doble paso del bot
    });
    await provider.chat({ messages: [{ role: "user", text: "hola" }], tools: [] });
    const sent = requests.find((r) => r.url === "/api/chat");
    assert.deepEqual(sent.body.options, { num_ctx: 32768, temperature: 0.5 });
  });
});

test("ollama: sin opciones no hay clave options en el body", async () => {
  await withServer({}, async ({ requests, baseUrl }) => {
    const provider = createOllamaProvider({ baseUrl, model: "fake" });
    await provider.chat({ messages: [{ role: "user", text: "hola" }], tools: [] });
    const sent = requests.find((r) => r.url === "/api/chat");
    assert.equal("options" in sent.body, false);
  });
});
