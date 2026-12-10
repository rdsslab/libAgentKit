import test from "node:test";
import assert from "node:assert/strict";

import { createRuntime } from "../src/runtime/runtime.js";
import { AgentKitError } from "../src/contracts/errors.js";
import { createMemoryStore } from "../src/runtime/store-memory.js";
import { createFileStore } from "../src/runtime/store-file.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { defineTool } from "../src/core/tools.js";
import { createFakeProvider } from "./helpers.js";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test("runtime: serializes concurrent sends for the same scope", async () => {
  const gate = deferred();
  let calls = 0;
  const provider = createFakeProvider({
    script: [
      async () => { calls += 1; await gate.promise; return { text: "first" }; },
      async () => { calls += 1; return { text: "second" }; },
    ],
  });
  const runtime = createRuntime({ provider, queue: { maxConcurrent: 1, maxDepthPerScope: 8 } });

  const p1 = runtime.send({ scopeId: "s1", messageId: "m1", text: "uno" });
  const p2 = runtime.send({ scopeId: "s1", messageId: "m2", text: "dos" });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls, 1); // second waits for first
  gate.resolve();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(calls, 2);
  assert.equal(r1.deduped, false);
  assert.equal(r2.deduped, false);
  assert.equal(r1.envelope.content[0].text, "first");
  assert.equal(r2.envelope.content[0].text, "second");

  const session = await runtime.getSession("s1");
  const history = session.exportState().session.history;
  assert.deepEqual(history.map((h) => h.text), ["uno", "first", "dos", "second"]);
});

test("runtime: slow store persistence does not hold the global slot", async () => {
  let saving = false;
  let overlappedWithSave = false;
  let activeChats = 0;
  let maxActiveChats = 0;
  const base = createMemoryStore();
  const store = {
    ...base,
    async save(scopeId, state) {
      saving = true;
      await new Promise((resolve) => setTimeout(resolve, 30));
      await base.save(scopeId, state);
      saving = false;
    },
  };
  const respond = (text) => async () => {
    if (saving) overlappedWithSave = true;
    activeChats += 1;
    maxActiveChats = Math.max(maxActiveChats, activeChats);
    await new Promise((resolve) => setTimeout(resolve, 10));
    activeChats -= 1;
    return { text };
  };
  const provider = createFakeProvider({ script: [respond("a"), respond("b")] });
  const runtime = createRuntime({ provider, store, queue: { maxConcurrent: 1, maxDepthPerScope: 8 } });

  const [a, b] = await Promise.all([
    runtime.send({ scopeId: "scope-a", messageId: "a1", text: "uno" }),
    runtime.send({ scopeId: "scope-b", messageId: "b1", text: "dos" }),
  ]);
  assert.equal(a.envelope.status, "completed");
  assert.equal(b.envelope.status, "completed");
  assert.equal(maxActiveChats, 1, "generations never overlap");
  assert.equal(overlappedWithSave, true, "the next generation started while the previous scope persisted");
});

test("runtime: same messageId does not duplicate turn (hot dedupe)", async () => {
  let calls = 0;
  const provider = createFakeProvider({
    script: [async () => { calls += 1; return { text: "ok" }; }],
  });
  const runtime = createRuntime({ provider });
  const r1 = await runtime.send({ scopeId: "s1", messageId: "m1", text: "hola" });
  const r2 = await runtime.send({ scopeId: "s1", messageId: "m1", text: "hola" });
  assert.equal(calls, 1);
  assert.equal(r1.deduped, false);
  assert.equal(r1.replayable, true);
  assert.equal(r2.deduped, true);
  assert.equal(r2.replayable, true);
  assert.equal(r2.envelope.messageId, r1.envelope.messageId);
  assert.deepEqual(r2.envelope, r1.envelope); // el replay es idéntico al original
  const session = await runtime.getSession("s1");
  assert.equal(session.exportState().session.history.length, 2);
});

test("runtime: dedupe survives restart when recent ids are persisted", async () => {
  const store = createMemoryStore();
  let calls = 0;
  const provider = createFakeProvider({
    script: [async () => { calls += 1; return { text: "ok" }; }],
  });
  const r1 = createRuntime({ provider, store });
  await r1.send({ scopeId: "s1", messageId: "m1", text: "hola" });
  assert.equal(calls, 1);

  const r2 = createRuntime({ provider, store });
  const out = await r2.send({ scopeId: "s1", messageId: "m1", text: "hola" });
  assert.equal(calls, 1);
  assert.equal(out.deduped, true);
  assert.equal(out.replayable, false);
  assert.equal(out.envelope.status, "cancelled");
  assert.ok(out.envelope.warnings.some((w) => w.code === "DUPLICATE_SUPPRESSED"));
  assert.notEqual(out.envelope.status, "failed");
  const session = await r2.getSession("s1");
  assert.equal(session.exportState().session.history.length, 2, "el reintento no crece el historial");
});

test("runtime: maxDepthPerScope rejects when queue is full", async () => {
  const gate = deferred();
  const provider = createFakeProvider({
    script: [
      async () => { await gate.promise; return { text: "1" }; },
      async () => ({ text: "2" }),
      async () => ({ text: "3" }),
    ],
  });
  const runtime = createRuntime({ provider, queue: { maxConcurrent: 1, maxDepthPerScope: 1 } });
  const p1 = runtime.send({ scopeId: "s1", messageId: "m1", text: "uno" });
  await assert.rejects(
    () => runtime.send({ scopeId: "s1", messageId: "m2", text: "dos" }),
    (err) => err.code === "SESSION_BUSY" && err.recoverable === true,
  );
  gate.resolve();
  await p1;
});

test("runtime: maxConcurrent=1 does not overlap generations across scopes", async () => {
  const events = [];
  let releaseFirst;
  const firstBlocked = new Promise((r) => { releaseFirst = r; });
  const provider = createFakeProvider({
    script: [
      async ({ messages }) => {
        const text = messages[messages.length - 1].text;
        events.push(`start:${text}`);
        if (text.includes("uno")) await firstBlocked;
        events.push(`end:${text}`);
        return { text: `r:${text}` };
      },
      async ({ messages }) => {
        const text = messages[messages.length - 1].text;
        events.push(`start:${text}`);
        events.push(`end:${text}`);
        return { text: `r:${text}` };
      },
    ],
  });
  const runtime = createRuntime({ provider, queue: { maxConcurrent: 1, maxDepthPerScope: 8 } });

  const p1 = runtime.send({ scopeId: "a", messageId: "a1", text: "uno" });
  await new Promise((r) => setTimeout(r, 20));
  const p2 = runtime.send({ scopeId: "b", messageId: "b1", text: "dos" });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(events, ["start:uno"]);
  releaseFirst();
  await Promise.all([p1, p2]);
  assert.deepEqual(events, ["start:uno", "end:uno", "start:dos", "end:dos"]);
});

test("runtime: a transient store.load failure does not poison the scope", async () => {
  let failures = 1;
  const store = {
    async load() { if (failures-- > 0) throw new Error("disk down"); return null; },
    async save() {}, async delete() {}, async list() { return []; },
  };
  const runtime = createRuntime({ provider: createFakeProvider({ script: [{ text: "ok" }] }), store });
  await assert.rejects(() => runtime.send({ scopeId: "s1", messageId: "m1", text: "hola" }));
  const { envelope } = await runtime.send({ scopeId: "s1", messageId: "m2", text: "hola otra vez" });
  assert.equal(envelope.status, "completed");
  assert.equal((await runtime.stats()).scopes, 1);
});

test("runtime: semaphore never admits more than maxConcurrent turns (B7)", async () => {
  let inFlight = 0;
  let maxObserved = 0;
  const provider = createFakeProvider({
    script: [
      async () => {
        inFlight += 1;
        maxObserved = Math.max(maxObserved, inFlight);
        await new Promise((r) => setTimeout(r, 4));
        inFlight -= 1;
        return { text: "ok" };
      },
    ],
  });
  const runtime = createRuntime({ provider, queue: { maxConcurrent: 1, maxDepthPerScope: 8 } });
  let maxActive = 0;
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      const stats = await runtime.stats();
      maxActive = Math.max(maxActive, stats.active);
      await new Promise((r) => setTimeout(r, 1));
    }
  })();
  const sends = [];
  for (let i = 0; i < 12; i += 1) {
    sends.push(runtime.send({ scopeId: `s${i % 4}`, messageId: `m${i}`, text: `t${i}` }));
  }
  await Promise.all(sends);
  sampling = false;
  await sampler;
  assert.equal(maxObserved, 1, `el provider vio ${maxObserved} turnos simultáneos`);
  assert.ok(maxActive <= 1, `stats().active llegó a ${maxActive}`);
  assert.equal((await runtime.stats()).active, 0);
});

test("runtime: invalid scopeId is rejected", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }] });
  const runtime = createRuntime({ provider });
  await assert.rejects(() => runtime.send({ scopeId: "", messageId: "m1", text: "x" }), /scopeId/);
  await assert.rejects(() => runtime.send({ scopeId: "bad\nid", messageId: "m1", text: "x" }), /scopeId/);
});

test("runtime: incompatible state version resets cleanly with STATE_INCOMPATIBLE warning", async () => {
  const store = createMemoryStore();
  const events = [];
  const provider = createFakeProvider({ script: [{ text: "fresh" }] });
  // A v1 state written by an older version of the library.
  await store.save("s1", {
    version: 1,
    kind: "agentkit.session-state",
    exportedAt: new Date().toISOString(),
    session: { id: "old", history: [{ messageId: "u0", role: "user", text: "viejo" }] },
  });
  const runtime = createRuntime({ provider, store, hooks: { onEvent: (e) => events.push(e) } });
  const out = await runtime.send({ scopeId: "s1", messageId: "m1", text: "nuevo" });
  assert.equal(out.envelope.status, "completed");
  assert.ok(events.some((e) => e.type === "warning" && e.code === "STATE_INCOMPATIBLE"));
  assert.ok(events.some((e) => e.type === "session.reset" && e.reason === "stateVersion"));
  const session = await runtime.getSession("s1");
  const texts = session.exportState().session.history.map((h) => h.text);
  assert.ok(!texts.includes("viejo")); // old v1 history discarded
  assert.ok(texts.includes("nuevo"));
});

test("runtime: onTurnStart receives the full v4 payload", async () => {
  const payloads = [];
  const provider = createFakeProvider({ script: [{ text: "ok" }, { text: "ok2" }] });
  const runtime = createRuntime({
    provider,
    hooks: { onTurnStart: (p) => payloads.push(p) },
  });
  await runtime.send({ scopeId: "s1", messageId: "m1", actorId: "user:7", text: "hola" });
  await runtime.send({ scopeId: "s1", messageId: "m2", text: "otra" });
  assert.equal(payloads.length, 2);
  assert.deepEqual(Object.keys(payloads[0]).sort(), ["actorId", "messageId", "queueDepth", "scopeId"]);
  assert.equal(payloads[0].scopeId, "s1");
  assert.equal(payloads[0].actorId, "user:7");
  assert.equal(payloads[0].messageId, "m1");
  assert.equal(payloads[0].queueDepth, 0);
});

test("runtime: onTurnStart can reject before queueing and runs once per message", async () => {
  const calls = [];
  const provider = createFakeProvider({ script: [{ text: "ok" }] });
  const runtime = createRuntime({
    provider,
    hooks: {
      onTurnStart: ({ messageId }) => {
        calls.push(messageId);
        return messageId !== "blocked";
      },
    },
  });

  await assert.rejects(
    () => runtime.send({ scopeId: "s1", messageId: "blocked", text: "no" }),
    (error) => error instanceof AgentKitError && error.code === "RATE_LIMITED",
  );
  assert.equal(provider.calls.length, 0, "rejected turn must not reach the provider");

  const ok = await runtime.send({ scopeId: "s1", messageId: "m1", text: "sí" });
  assert.equal(ok.envelope.status, "completed");
  assert.deepEqual(calls, ["blocked", "m1"], "hook sees each message exactly once");
  assert.equal(provider.calls.length, 1);
});

test("runtime: createAgentFor gives each scope its own tool instances and state", async () => {
  // A stateful tool: a per-instance counter wrapped in a closure.
  let instances = 0;
  const counters = new Map();
  function makeCounterTool() {
    instances += 1;
    const state = { hits: 0 };
    return defineTool({
      name: "counter",
      description: "counts calls per instance",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      handler: async () => { state.hits += 1; return `hits=${state.hits}`; },
    });
  }
  const provider = createFakeProvider({
    script: [
      { text: "", toolCalls: [{ id: "c1", name: "counter", arguments: {} }] },
      { text: "done-a" },
      { text: "", toolCalls: [{ id: "c2", name: "counter", arguments: {} }] },
      { text: "done-b" },
    ],
  });
  const runtime = createRuntime({
    provider,
    createAgentFor: () => ({ tools: [makeCounterTool()] }),
  });
  const a = await runtime.send({ scopeId: "tenant-a", messageId: "a1", text: "cuenta" });
  const b = await runtime.send({ scopeId: "tenant-b", messageId: "b1", text: "cuenta" });
  assert.equal(a.envelope.toolExecutions[0].ok, true);
  assert.equal(b.envelope.toolExecutions[0].ok, true);
  assert.equal(instances, 2); // one tool instance per scope, never shared
  assert.ok(a.envelope.content.some((bl) => bl.type === "text" && bl.text.includes("done-a")));
  assert.ok(b.envelope.content.some((bl) => bl.type === "text" && bl.text.includes("done-b")));
});

test("runtime: createAgentFor may restrict tools per scope", async () => {
  const tool = defineTool({
    name: "counter",
    description: "counts calls",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => "ok",
  });
  const provider = createFakeProvider({ script: [{ text: "ok" }, { text: "ok" }] });
  const runtime = createRuntime({
    provider,
    tools: [tool],
    createAgentFor: (scopeId) => (scopeId === "restricted" ? { tools: [] } : null),
  });
  await runtime.send({ scopeId: "open", messageId: "o1", text: "hola" });
  const restricted = await runtime.send({ scopeId: "restricted", messageId: "r1", text: "hola" });
  const session = await runtime.getSession("restricted");
  // Only the built-in ask_user remains (clarification); host tools are gone.
  assert.deepEqual(session.exportState().session.toolNames, ["ask_user"]);
  assert.ok(restricted.envelope.status === "completed");
});

test("runtime: per-scope system prompt reaches the model and changes the fingerprint", async () => {
  const prompts = [];
  const provider = createFakeProvider({
    script: [
      async ({ messages }) => { prompts.push(messages[0]?.text ?? null); return { text: "ok" }; },
      async ({ messages }) => { prompts.push(messages[0]?.text ?? null); return { text: "ok" }; },
    ],
  });
  const runtime = createRuntime({
    provider,
    system: "sistema-base",
    createAgentFor: (scopeId) => (scopeId === "vip" ? { system: "sistema-vip" } : null),
  });
  await runtime.send({ scopeId: "normal", messageId: "n1", text: "hola" });
  await runtime.send({ scopeId: "vip", messageId: "v1", text: "hola" });
  assert.equal(prompts[0], "sistema-base");
  assert.equal(prompts[1], "sistema-vip");
});

test("runtime: system option reaches sessions even without a factory (regression)", async () => {
  const prompts = [];
  const provider = createFakeProvider({
    script: [async ({ messages }) => { prompts.push(messages[0]?.text ?? null); return { text: "ok" }; }],
  });
  const runtime = createRuntime({ provider, system: "sistema-global" });
  await runtime.send({ scopeId: "s1", messageId: "m1", text: "hola" });
  assert.equal(prompts[0], "sistema-global");
});

test("core R-18: tool handlers receive scopeId/sessionId/messageId in ctx", async () => {
  const seen = [];
  const scopeProbe = defineTool({
    name: "scope_probe",
    description: "records its execution context",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    handler: async (_args, ctx) => {
      seen.push({ scopeId: ctx?.scopeId ?? null, sessionId: ctx?.sessionId ?? null, messageId: ctx?.messageId ?? null, callId: ctx?.callId ?? null });
      return "ok";
    },
  });
  const provider = createFakeProvider({
    script: [
      { text: "", toolCalls: [{ id: "c1", name: "scope_probe", arguments: {} }] },
      { text: "listo" },
    ],
  });
  const runtime = createRuntime({ provider, tools: [scopeProbe] });
  await runtime.send({ scopeId: "chat-9", messageId: "m-42", text: "hola" });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].scopeId, "chat-9");
  assert.equal(seen[0].messageId, "m-42");
  assert.equal(seen[0].callId, "c1");
  assert.ok(typeof seen[0].sessionId === "string" && seen[0].sessionId.length > 0);
});






test("runtime: close() idempotent clears scopes", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }] });
  const runtime = createRuntime({ provider, queue: { maxConcurrent: 1, maxDepthPerScope: 8 } });

  await runtime.send({ scopeId: "s1", messageId: "m1", text: "hola" });
  assert.equal((await runtime.stats()).scopes, 1);

  await runtime.close();
  assert.equal((await runtime.stats()).scopes, 0);

  // idempotent: second call must not throw and must keep scopes at 0
  await runtime.close();
  assert.equal((await runtime.stats()).scopes, 0);
});

test("runtime: close() de un runtime no afecta a otros del mismo proceso", async () => {
  // Regresión: `closed` y `sweepTimer` vivían a nivel de módulo, así que el
  // close() de un runtime mataba a todos los del proceso (incluidos los futuros).
  const provider = createFakeProvider({ script: Array.from({ length: 6 }, () => ({ text: "ok" })) });
  const a = createRuntime({ provider, store: createMemoryStore() });
  const b = createRuntime({ provider, store: createMemoryStore() });

  const first = await a.send({ scopeId: "sa", text: "uno" });
  assert.equal(first.envelope.status, "completed");

  await a.close();

  const second = await b.send({ scopeId: "sb", text: "dos" });
  assert.equal(second.envelope.status, "completed", "cerrar A no debe cerrar B");

  const c = createRuntime({ provider, store: createMemoryStore() });
  const third = await c.send({ scopeId: "sc", text: "tres" });
  assert.equal(third.envelope.status, "completed", "un runtime nuevo no debe nacer cerrado");

  await Promise.all([b.close(), c.close()]);
});

test("runtime: lifecycle.sweep 'timer' evicciona por LRU", async () => {
  const provider = createFakeProvider({ script: Array.from({ length: 4 }, () => ({ text: "ok" })) });
  const runtime = createRuntime({ provider, lifecycle: { sweep: "timer", maxSessions: 1, idleTtlMs: 0 } });

  await runtime.send({ scopeId: "s1", text: "uno" });
  await runtime.send({ scopeId: "s2", text: "dos" });
  await runtime.send({ scopeId: "s3", text: "tres" });

  const { scopes } = await runtime.stats();
  assert.ok(scopes <= 1, `con maxSessions=1 quedan ${scopes} scopes`);
  await runtime.close();
});

test("runtime: close() detiene el intervalo del sweep", async () => {
  // Regresión: el guard `typeof sweepTimer === "number"` nunca se cumplía
  // (unref() devuelve un objeto Timeout), así que el intervalo sobrevivía.
  const realSet = globalThis.setInterval;
  const realClear = globalThis.clearInterval;
  let created = null;
  let cleared = 0;
  globalThis.setInterval = (fn, ms) => {
    created = realSet(fn, ms);
    if (typeof created.unref === "function") created.unref();
    return created;
  };
  globalThis.clearInterval = (handle) => { if (handle === created) cleared += 1; return realClear(handle); };
  try {
    const runtime = createRuntime({
      provider: createFakeProvider({ script: [{ text: "ok" }] }),
      lifecycle: { sweep: "timer", maxSessions: 10 },
    });
    await runtime.send({ scopeId: "s1", text: "uno" });
    assert.ok(created, "el modo timer debe programar un intervalo");
    await runtime.close();
    assert.equal(cleared, 1, "close() debe limpiar el intervalo de sweep");
  } finally {
    globalThis.setInterval = realSet;
    globalThis.clearInterval = realClear;
  }
});

test("runtime: store.rebuildIndex() repara el índice de list()", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentkit-index-"));
  try {
    const store = createFileStore({ dir });
    await store.save("sa", { session: { scopeId: "sa" }, updatedAt: "2026-01-01T00:00:00.000Z" });
    assert.deepEqual((await store.list()).map((e) => e.scopeId), ["sa"]);

    // Archivo restaurado de un backup / escrito por otro proceso: el sidecar no lo conoce.
    await fs.writeFile(path.join(dir, "externo.json"), JSON.stringify({ session: { scopeId: "externo" } }), "utf8");
    assert.deepEqual((await store.list()).map((e) => e.scopeId), ["sa"], "list() no debe inventar entradas");

    await store.rebuildIndex();
    assert.deepEqual((await store.list()).map((e) => e.scopeId).sort(), ["externo", "sa"]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("runtime: limits.recentMessageIdsMax controla el anillo de dedupe", async () => {
  const store = createMemoryStore();
  const provider = createFakeProvider({ script: [{ text: "1" }, { text: "2" }, { text: "3" }] });
  const runtime = createRuntime({ provider, store, limits: { recentMessageIdsMax: 2 } });

  await runtime.send({ scopeId: "s1", messageId: "m1", text: "uno" });
  await runtime.send({ scopeId: "s1", messageId: "m2", text: "dos" });
  await runtime.send({ scopeId: "s1", messageId: "m3", text: "tres" });

  const state = await store.load("s1");
  assert.deepEqual(state.session.recentMessageIds, ["m2", "m3"], "el anillo debe respetar el límite configurado");

  // m1 ya salió del anillo: se reprocesa (es el precio de un anillo pequeño)
  const retry = await runtime.send({ scopeId: "s1", messageId: "m1", text: "uno" }).catch(() => null);
  if (retry) assert.equal(retry.deduped, false);
  await runtime.close();
});

test("runtime: close() rechaza los send() en cola y no filtra el slot global", async () => {
  // Regresión: al cerrar, el waiter despertado lanzaba INPUT_INVALID FUERA del
  // try/finally y se llevaba el slot heredado; el resto quedaba colgado para
  // siempre y `active` se quedaba en 1.
  const gate = deferred();
  const provider = createFakeProvider({ script: [() => gate.promise] });
  const runtime = createRuntime({ provider, store: createMemoryStore(), queue: { maxConcurrent: 1 } });
  const track = (promise) => promise.then(() => ({ ok: true }), (error) => ({ ok: false, code: error.code }));

  const sends = [
    track(runtime.send({ scopeId: "a", messageId: "m1", text: "uno" })),
    track(runtime.send({ scopeId: "b", messageId: "m1", text: "dos" })),
    track(runtime.send({ scopeId: "c", messageId: "m1", text: "tres" })),
  ];
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await runtime.stats()).waiting, 2, "dos send() deben estar esperando el semáforo");

  await runtime.close({ timeoutMs: 50 });
  gate.resolve({ text: "ok" });

  // Con el bug, `Promise.all` no resuelve nunca: el guard convierte el cuelgue en
  // un fallo legible en vez de dejar al runner esperando.
  const settled = await Promise.race([
    Promise.all(sends),
    new Promise((resolve) => { setTimeout(() => resolve(null), 1_000); }),
  ]);
  assert.ok(settled, "algún send() quedó colgado: close() no drenó la cola");
  assert.equal(settled.filter((r) => r.ok).length, 1, "solo el turno en vuelo termina");
  assert.deepEqual(
    settled.filter((r) => !r.ok).map((r) => r.code),
    ["INPUT_INVALID", "INPUT_INVALID"],
    "los encolados deben rechazar, no quedarse colgados",
  );

  const stats = await runtime.stats();
  assert.equal(stats.active, 0, "el semáforo no debe quedar filtrado");
  assert.equal(stats.waiting, 0);
  await assert.rejects(runtime.send({ scopeId: "z", text: "tarde" }), (error) => error.code === "INPUT_INVALID");
});

test("runtime: deleteScope() durante un turno no resucita el estado", async () => {
  const gate = deferred();
  const provider = createFakeProvider({ script: [() => gate.promise] });
  const store = createMemoryStore();
  const runtime = createRuntime({ provider, store });

  const inFlight = runtime.send({ scopeId: "z", messageId: "m1", text: "borra esto" });
  await new Promise((r) => setTimeout(r, 10));
  await runtime.deleteScope("z");
  assert.deepEqual(await store.list(), [], "el scope se borra mientras el turno corre");

  gate.resolve({ text: "ok" });
  const out = await inFlight;
  assert.equal(out.envelope.status, "completed", "el turno en vuelo termina igual");
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(await store.list(), [], "el turno en vuelo no debe reescribir el estado borrado");
  await runtime.close({ timeoutMs: 50 });
});

test("runtime: el modo timer crea un solo intervalo aunque haya muchos mensajes", async () => {
  // Regresión: sweep() corre al inicio de cada turno y recreaba el intervalo en
  // cada mensaje (clearInterval + setInterval por mensaje).
  const realSet = globalThis.setInterval;
  let created = 0;
  globalThis.setInterval = (...args) => {
    created += 1;
    const handle = realSet(...args);
    if (typeof handle.unref === "function") handle.unref();
    return handle;
  };
  try {
    const runtime = createRuntime({
      provider: createFakeProvider({ script: [{ text: "ok" }] }),
      lifecycle: { sweep: "timer", maxSessions: 10 },
    });
    for (let i = 1; i <= 5; i += 1) await runtime.send({ scopeId: "s1", messageId: `m${i}`, text: "x" });
    await runtime.sweepNow();
    assert.equal(created, 1, "un solo setInterval para todo el runtime");
    await runtime.close();
  } finally {
    globalThis.setInterval = realSet;
  }
});

test("runtime: una pregunta de ask_user se responde de ida y vuelta (replyToMessageId)", async () => {
  // Regresión: `send()` del runtime no reenviaba `replyToMessageId`, así que toda
  // respuesta a una pregunta acababa en QUESTION_EXPIRED y el clarificador era
  // inutilizable justo en la ruta multiusuario.
  const provider = createFakeProvider({
    script: [
      { text: "", toolCalls: [{ id: "c1", name: "ask_user", arguments: { text: "¿Cuál de los dos?", options: ["A", "B"] } }] },
      { text: "elegiste A", toolCalls: [] },
    ],
    capabilities: { vision: false, toolCalling: true, contextWindow: 8192 },
  });
  const runtime = createRuntime({ provider, store: createMemoryStore(), limits: { maxToolRounds: 2 } });

  const first = await runtime.send({ scopeId: "u1", messageId: "m1", text: "hazlo" });
  assert.equal(first.envelope.status, "needs_input");
  const question = first.envelope.content.find((block) => block.type === "question");
  assert.ok(question?.questionId, "el envelope debe traer el bloque question");

  const second = await runtime.send({
    scopeId: "u1",
    messageId: "m2",
    text: "la A",
    replyToMessageId: question.questionId,
  });
  assert.equal(second.envelope.status, "completed");
  assert.deepEqual((second.envelope.warnings ?? []).map((w) => w.code), [], "la pregunta no debe caducar");
  await runtime.close();
});
