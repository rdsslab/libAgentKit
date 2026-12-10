import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { postJson, getJson } from "../src/providers/provider.js";
import { createOpenAICompatibleProvider } from "../src/providers/openai-compat.js";
import { createFileStore } from "../src/runtime/store-file.js";
import { createRuntime } from "../src/runtime/runtime.js";
import { AgentKitError } from "../src/contracts/errors.js";
import { createFakeProvider } from "./helpers.js";

/**
 * Robustez del borde de red y de la persistencia: los tres agujeros que
 * encontró la auditoría de v32 (deadline dependiente del fetch, estado
 * corrupto que inutilizaba el scope y 200 sin `choices` leído como respuesta
 * vacía). Cada test reproduce el fallo original.
 */

const okBody = {
  choices: [{ index: 0, message: { role: "assistant", content: "listo" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 3, completion_tokens: 1 },
};

// ---------------------------------------------------------------------------
// 1. El deadline es de la librería, no una plegaria al fetch
// ---------------------------------------------------------------------------

test("provider: un fetch que ignora la señal acaba en PROVIDER_TIMEOUT, no cuelga", async () => {
  // Nunca resuelve ni rechaza: el único desenlace posible es el temporizador.
  const fetchImpl = () => new Promise(() => {});
  const started = Date.now();
  await assert.rejects(
    postJson({ url: "http://fake/v1", body: {}, timeoutMs: 60, fetchImpl }),
    (error) => {
      assert.ok(error instanceof AgentKitError, "debe ser un error del contrato");
      assert.equal(error.code, "PROVIDER_TIMEOUT");
      return true;
    },
  );
  assert.ok(Date.now() - started < 2000, "el corte debe ser rápido");
});

test("provider: getJson también tiene deadline propio", async () => {
  const fetchImpl = () => new Promise(() => {});
  await assert.rejects(
    getJson({ url: "http://fake/v1/models", timeoutMs: 60, fetchImpl }),
    (error) => error?.code === "PROVIDER_TIMEOUT",
  );
});

test("provider: el turno completo se libera cuando el endpoint no responde", async () => {
  const provider = createOpenAICompatibleProvider({
    baseUrl: "http://fake/v1",
    model: "m",
    fetchImpl: () => new Promise(() => {}),
  });
  const session = (await import("../src/core/session.js")).createAgent({ provider, tools: [] })
    .createSession({ id: "s", limits: { providerTimeoutMs: 80, timeoutMs: 3000, providerRetries: 0 } });
  const envelope = await session.send({ messageId: "m1", text: "hola" });
  assert.equal(envelope.status, "failed", "un endpoint mudo no puede cerrar el turno como completado");
  assert.ok(
    /PROVIDER_TIMEOUT|PROVIDER_UNAVAILABLE/.test(envelope.error?.code ?? ""),
    `error: ${JSON.stringify(envelope.error)}`,
  );
});

test("provider: timeoutMs no utilizable no revienta con errores crudos de Node", async () => {
  for (const timeoutMs of [undefined, null, 0, -1, Number.NaN, 1.5]) {
    await assert.doesNotReject(
      postJson({
        url: "http://fake/v1",
        body: {},
        timeoutMs,
        fetchImpl: async () => new Response(JSON.stringify(okBody), { status: 200, headers: { "content-type": "application/json" } }),
      }),
      `timeoutMs=${String(timeoutMs)} no debe lanzar TypeError/RangeError`,
    );
  }
});

test("provider: una respuesta 200 válida sigue funcionando", async () => {
  const body = await postJson({
    url: "http://fake/v1",
    body: {},
    timeoutMs: 5000,
    fetchImpl: async () => new Response(JSON.stringify(okBody), { status: 200, headers: { "content-type": "application/json" } }),
  });
  assert.equal(body.choices[0].message.content, "listo");
});

// ---------------------------------------------------------------------------
// 2. Un 200 sin choices[] es violación de protocolo, no una respuesta vacía
// ---------------------------------------------------------------------------

function providerReturning(payload) {
  return createOpenAICompatibleProvider({
    baseUrl: "http://fake/v1",
    model: "m",
    fetchImpl: async () => new Response(typeof payload === "string" ? payload : JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  });
}

test("openai-compat: 200 sin choices[] → PROVIDER_PROTOCOL", async () => {
  const provider = providerReturning({ error: { message: "proxy no configurado" } });
  await assert.rejects(provider.chat({ messages: [{ role: "user", text: "hola" }], tools: [] }), (error) => {
    assert.equal(error.code, "PROVIDER_PROTOCOL");
    assert.match(error.message, /choices/);
    return true;
  });
});

test("openai-compat: choices vacío o sin message → PROVIDER_PROTOCOL", async () => {
  for (const payload of [{ choices: [] }, { choices: [{}] }, { choices: [{ message: null }] }]) {
    const provider = providerReturning(payload);
    await assert.rejects(
      provider.chat({ messages: [{ role: "user", text: "hola" }], tools: [] }),
      (error) => error?.code === "PROVIDER_PROTOCOL",
      `payload ${JSON.stringify(payload)}`,
    );
  }
});

test("openai-compat: choices[0] con content vacío sigue siendo una respuesta válida", async () => {
  const provider = providerReturning({ choices: [{ message: { role: "assistant", content: "" } }] });
  const result = await provider.chat({ messages: [{ role: "user", text: "hola" }], tools: [] });
  assert.equal(result.text, "");
  assert.deepEqual(result.toolCalls, []);
});

test("openai-compat: un 200 sin choices termina en turno fallido, no en respuesta vacía", async () => {
  const provider = providerReturning({ message: "no soy OpenAI" });
  const session = (await import("../src/core/session.js")).createAgent({ provider, tools: [] })
    .createSession({ id: "s", limits: { providerRetries: 0 } });
  const envelope = await session.send({ messageId: "m1", text: "hola" });
  assert.equal(envelope.status, "failed");
  assert.equal(envelope.error?.code, "PROVIDER_PROTOCOL");
});

// ---------------------------------------------------------------------------
// 3. Un estado corrupto en disco no inutiliza el scope para siempre
// ---------------------------------------------------------------------------

async function tmpDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), "agentkit-corrupt-"));
}

test("store-file: un JSON corrupto se aparta y load() devuelve null", async () => {
  const dir = await tmpDir();
  const store = createFileStore({ dir });
  await store.save("sc1", { exportedAt: "2026-01-01T00:00:00.000Z", session: { id: "s1", scopeId: "sc1", history: [] } });

  const files = (await fs.readdir(dir)).filter((name) => name !== "_index.json" && name.endsWith(".json"));
  assert.equal(files.length, 1);
  await fs.writeFile(path.join(dir, files[0]), "{ corrupto", "utf8");

  const loaded = await store.load("sc1");
  assert.equal(loaded, null, "el estado ilegible se trata como ausente");

  const after = await fs.readdir(dir);
  assert.ok(
    after.some((name) => name.includes(".corrupt-")),
    `debe conservarse una copia para diagnóstico: ${after.join(", ")}`,
  );
});

test("store-file: sin copia apartada el índice deja de anunciar el scope", async () => {
  const dir = await tmpDir();
  const store = createFileStore({ dir });
  await store.save("sc1", { session: { id: "s1", scopeId: "sc1", history: [] } });
  const files = (await fs.readdir(dir)).filter((name) => name !== "_index.json" && name.endsWith(".json"));
  await fs.writeFile(path.join(dir, files[0]), "no-json", "utf8");

  await store.load("sc1");
  const listed = await store.list();
  assert.deepEqual(listed.map((entry) => entry.scopeId).filter(Boolean), []);
});

test("store-file: la corrupción no impide volver a guardar el scope", async () => {
  const dir = await tmpDir();
  const store = createFileStore({ dir });
  await store.save("sc1", { session: { id: "s1", scopeId: "sc1", history: [] } });
  const files = (await fs.readdir(dir)).filter((name) => name !== "_index.json" && name.endsWith(".json"));
  await fs.writeFile(path.join(dir, files[0]), "{{{{", "utf8");

  assert.equal(await store.load("sc1"), null);
  await store.save("sc1", { session: { id: "s1", scopeId: "sc1", history: [{ role: "user", text: "nuevo" }] } });
  const reloaded = await store.load("sc1");
  assert.equal(reloaded?.session?.history?.length, 1);
});

test("runtime: un fichero de estado corrupto no bloquea los turnos tras reiniciar", async () => {
  const dir = await tmpDir();
  const script = [{ text: "uno" }, { text: "dos" }, { text: "tres" }];
  const first = createRuntime({ provider: createFakeProvider({ script }), tools: [], store: createFileStore({ dir }) });
  const one = await first.send({ scopeId: "A", messageId: "m1", text: "hola" });
  assert.equal(one.envelope.status, "completed");

  const files = (await fs.readdir(dir)).filter((name) => name !== "_index.json" && name.endsWith(".json"));
  await fs.writeFile(path.join(dir, files[0]), "{corrupto", "utf8");

  // Proceso nuevo: runtime y store nuevos sobre el mismo directorio.
  const second = createRuntime({ provider: createFakeProvider({ script }), tools: [], store: createFileStore({ dir }) });
  const two = await second.send({ scopeId: "A", messageId: "m2", text: "tras reiniciar" });
  assert.equal(two.envelope.status, "completed", "el scope arranca de cero en vez de reventar");
  const three = await second.send({ scopeId: "A", messageId: "m3", text: "otra vez" });
  assert.equal(three.envelope.status, "completed");
});
