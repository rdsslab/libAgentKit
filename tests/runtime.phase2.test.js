import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createRuntime } from "../src/runtime/runtime.js";
import { createFileStore } from "../src/runtime/store-file.js";
import { createMemoryStore } from "../src/runtime/store-memory.js";
import { defineTool } from "../src/core/tools.js";
import { parseSessionState } from "../src/core/state.js";
import { createFakeProvider } from "./helpers.js";

test("file store: saves atomically, uses hash filename, no scopeId in filename", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentkit-store-"));
  const store = createFileStore({ dir, mode: 0o600 });
  const state = { version: 1, kind: "agentkit.session-state", session: { id: "s1", scopeId: "wa:+593999999999" } };
  await store.save("wa:+593999999999", state);
  const names = await fs.readdir(dir);
  const stateFiles = names.filter((name) => name !== "_index.json");
  assert.equal(stateFiles.length, 1);
  assert.match(stateFiles[0], /^[a-f0-9]{64}\.json$/);
  assert.ok(!names.join(",").includes("593999999999"));
  assert.ok(names.includes("_index.json"), "sidecar index is written on save");
  const loaded = await store.load("wa:+593999999999");
  assert.equal(loaded.session.scopeId, "wa:+593999999999");
});

test("file store: durableWrites hace fsync de archivo y directorio; por defecto no", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentkit-store-"));
  const origOpen = fs.open;
  let syncs = 0;
  fs.open = async (...args) => {
    const fh = await origOpen(...args);
    const origSync = fh.sync.bind(fh);
    fh.sync = async (...syncArgs) => { syncs += 1; return origSync(...syncArgs); };
    return fh;
  };
  try {
    const fast = createFileStore({ dir });
    await fast.save("scope-fast", { session: { scopeId: "scope-fast" } });
    assert.equal(syncs, 0, "sin durableWrites no hay fsync");
    const durable = createFileStore({ dir, durableWrites: true });
    await durable.save("scope-durable", { session: { scopeId: "scope-durable" } });
    assert.ok(syncs >= 1, "con durableWrites el archivo se sincroniza (fh.sync)");
    const loaded = await durable.load("scope-durable");
    assert.equal(loaded.session.scopeId, "scope-durable");
    const listed = await durable.list();
    assert.ok(listed.some((e) => e.scopeId === "scope-durable"));
  } finally {
    fs.open = origOpen;
  }
});

test("file store: load missing returns null, delete is idempotent", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentkit-store-"));
  const store = createFileStore({ dir });
  assert.equal(await store.load("missing"), null);
  await store.delete("missing");
});

test("file store: list() lee solo el sidecar (una lectura), no cada archivo", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentkit-store-"));
  const store = createFileStore({ dir });
  await store.save("scope-a", { session: { scopeId: "scope-a" } });
  await store.save("scope-b", { session: { scopeId: "scope-b" } });
  await store.save("scope-c", { session: { scopeId: "scope-c" } });

  let reads = 0;
  const origReadFile = fs.readFile;
  fs.readFile = async (...args) => { reads += 1; return origReadFile(...args); };
  try {
    const listed = await store.list();
    assert.equal(listed.length, 3);
    const scopeIds = listed.map((e) => e.scopeId).sort();
    assert.deepEqual(scopeIds, ["scope-a", "scope-b", "scope-c"]);
    assert.equal(reads, 1, "list() reads only the sidecar index");
    const listedAgain = await store.list();
    assert.equal(listedAgain.length, 3);
  } finally {
    fs.readFile = origReadFile;
  }
});

test("runtime: TTL eviction calls onEvict and removes scope", async () => {
  const store = createMemoryStore();
  const evicted = [];
  const provider = createFakeProvider({ script: [{ text: "ok" }, { text: "ok2" }] });
  const runtime = createRuntime({
    provider,
    store,
    lifecycle: { idleTtlMs: 10, maxSessions: 200, sweep: "lazy" },
    hooks: { onEvict: (e) => evicted.push(e) },
  });
  await runtime.send({ scopeId: "s1", messageId: "m1", text: "hola" });
  await new Promise((r) => setTimeout(r, 25));
  await runtime.send({ scopeId: "s2", messageId: "m2", text: "otra" }); // triggers sweep
  assert.ok(evicted.some((e) => e.scopeId === "s1" && e.reason === "ttl"));
  const stats = await runtime.stats();
  assert.equal(stats.scopes, 1);
});

test("runtime: LRU eviction frees memory but keeps the persisted state (retention: keep)", async () => {
  const store = createMemoryStore();
  const runtime = createRuntime({
    provider: createFakeProvider({ script: [{ text: "ok" }, { text: "hola" }, { text: "azul" }] }),
    store,
    lifecycle: { maxSessions: 1, idleTtlMs: 0 },
  });
  await runtime.send({ scopeId: "A", messageId: "a1", text: "mi color es azul" });
  await runtime.send({ scopeId: "B", messageId: "b1", text: "hola" }); // dispara LRU sobre A
  assert.notEqual(await store.load("A"), null, "A debe seguir en el store");
  assert.equal((await runtime.stats()).scopes, 1, "en memoria solo debe quedar una");
  await runtime.send({ scopeId: "A", messageId: "a2", text: "¿qué color?" }); // recarga desde disco
  const history = (await runtime.getSession("A")).exportState().session.history;
  assert.ok(history.length >= 2, "la conversación de A debe recuperarse");
});

test("runtime: retention: none deletes the persisted state on eviction", async () => {
  const store = createMemoryStore();
  const runtime = createRuntime({
    provider: createFakeProvider({ script: [{ text: "ok" }, { text: "hola" }] }),
    store,
    lifecycle: { maxSessions: 1, idleTtlMs: 0, retention: "none" },
  });
  await runtime.send({ scopeId: "A", messageId: "a1", text: "recuerda azul" });
  await runtime.send({ scopeId: "B", messageId: "b1", text: "hola" });
  assert.equal(await store.load("A"), null, "retention=none debe borrar el estado de A");
});

test("state: conversationId is gone; scopeId falls back to session.id (B9)", async () => {
  const runtime = createRuntime({ provider: createFakeProvider({ script: [{ text: "ok" }] }) });
  const session = await runtime.getSession("s1");
  const state = session.exportState();
  assert.equal("conversationId" in state.session, false);
  assert.equal(state.session.scopeId, "s1");
  const legacy = structuredClone(state);
  delete legacy.session.scopeId;
  assert.equal(parseSessionState(legacy).scopeId, state.session.id);
});

test("runtime: persisted contract carries fingerprint and recent ids without __runtime (B8)", async () => {
  const store = createMemoryStore();
  const runtime = createRuntime({ provider: createFakeProvider({ script: [{ text: "ok" }] }), store });
  await runtime.send({ scopeId: "s1", messageId: "m1", text: "hola" });
  const saved = await store.load("s1");
  assert.equal(saved.__runtime, undefined, "no debe existir la clave fuera de contrato");
  assert.equal(typeof saved.session.policyFingerprint, "string");
  assert.deepEqual(saved.session.recentMessageIds, ["m1"]);
  const parsed = parseSessionState(saved);
  assert.equal(parsed.policyFingerprint, saved.session.policyFingerprint);
  assert.deepEqual(parsed.recentMessageIds, ["m1"]);
});

test("runtime: changing the system prompt does not reset the conversation (B4)", async () => {
  const store = createMemoryStore();
  const events = [];
  const mk = (system, provider) => createRuntime({ provider, store, system, hooks: { onEvent: (e) => events.push(e) } });
  await mk("Eres un asistente. Hoy es 2026-12-09.", createFakeProvider({ script: [{ text: "ok" }] }))
    .send({ scopeId: "A", messageId: "a1", text: "mi color es azul" });
  await mk("Eres un asistente. Hoy es 2026-12-10.", createFakeProvider({ script: [{ text: "azul" }] }))
    .send({ scopeId: "A", messageId: "a2", text: "¿qué color te dije?" });
  assert.ok(!events.some((e) => e.type === "session.reset"), "editar el system no debe resetear");
  const state = await store.load("A");
  assert.equal(state.session.history.length, 4);
});

test("runtime: fingerprint.includeSystem opts back into resetting on system change", async () => {
  const store = createMemoryStore();
  const events = [];
  const mk = (system, provider, fingerprint) => createRuntime({ provider, store, system, fingerprint, hooks: { onEvent: (e) => events.push(e) } });
  await mk("sys A", createFakeProvider({ script: [{ text: "uno" }] })).send({ scopeId: "A", messageId: "a1", text: "hola" });
  await mk("sys B", createFakeProvider({ script: [{ text: "dos" }] }), { includeSystem: true }).send({ scopeId: "A", messageId: "a2", text: "otra" });
  assert.ok(events.some((e) => e.type === "session.reset" && e.reason === "policyFingerprint"));
  const state = await store.load("A");
  assert.equal(state.session.history.length, 2, "el reset descarta el historial anterior");
});

test("runtime: limits changes do not reset; tool name changes do (B4)", async () => {
  const store = createMemoryStore();
  const events = [];
  const tool = defineTool({
    name: "probe",
    description: "probe",
    parameters: { type: "object", properties: {} },
    handler: async () => "ok",
  });
  await createRuntime({ provider: createFakeProvider({ script: [{ text: "uno" }] }), store, limits: { timeoutMs: 1000 }, hooks: { onEvent: (e) => events.push(e) } })
    .send({ scopeId: "A", messageId: "a1", text: "hola" });
  await createRuntime({ provider: createFakeProvider({ script: [{ text: "dos" }] }), store, limits: { timeoutMs: 2000 }, hooks: { onEvent: (e) => events.push(e) } })
    .send({ scopeId: "A", messageId: "a2", text: "otra" });
  assert.ok(!events.some((e) => e.type === "session.reset"), "cambiar limits no debe resetear");
  await createRuntime({ provider: createFakeProvider({ script: [{ text: "tres" }] }), store, tools: [tool], hooks: { onEvent: (e) => events.push(e) } })
    .send({ scopeId: "A", messageId: "a3", text: "más" });
  assert.ok(events.some((e) => e.type === "session.reset"), "cambiar las tools sí debe resetear");
});

test("runtime: LRU evicts least recently used scope", async () => {
  const evicted = [];
  const provider = createFakeProvider({ script: [{ text: "1" }, { text: "2" }, { text: "3" }] });
  const runtime = createRuntime({
    provider,
    lifecycle: { idleTtlMs: 60_000, maxSessions: 2, sweep: "lazy" },
    hooks: { onEvict: (e) => evicted.push(e) },
  });
  await runtime.send({ scopeId: "s1", messageId: "m1", text: "a" });
  await runtime.send({ scopeId: "s2", messageId: "m2", text: "b" });
  await runtime.send({ scopeId: "s3", messageId: "m3", text: "c" });
  assert.ok(evicted.some((e) => e.scopeId === "s1" && e.reason === "lru"));
  const stats = await runtime.stats();
  assert.equal(stats.scopes <= 2, true);
});

test("runtime: policyFingerprint mismatch resets incompatible state", async () => {
  const store = createMemoryStore();
  const events = [];
  const providerA = createFakeProvider({ model: "model-a", script: [{ text: "a1" }, { text: "a2" }] });
  const providerB = createFakeProvider({ model: "model-b", script: [{ text: "b1" }] });

  const r1 = createRuntime({ provider: providerA, store, hooks: { onEvent: (e) => events.push(e) } });
  await r1.send({ scopeId: "s1", messageId: "m1", text: "hola" });
  const stateBefore = await store.load("s1");
  assert.equal(stateBefore.session.history.length, 2);

  const r2 = createRuntime({ provider: providerB, store, hooks: { onEvent: (e) => events.push(e) } });
  const out = await r2.send({ scopeId: "s1", messageId: "m2", text: "nuevo" });
  assert.equal(out.deduped, false);
  assert.ok(events.some((e) => e.type === "session.reset"));
  const stateAfter = await store.load("s1");
  // reset => only new turn in history
  assert.deepEqual(stateAfter.session.history.map((h) => h.text), ["nuevo", "b1"]);
});

test("runtime: privacy isolation - different scopes do not leak prompt history", async () => {
  const calls = [];
  const provider = createFakeProvider({
    model: "fake",
    script: [
      async ({ messages }) => { calls.push(messages.map((m) => m.text)); return { text: "r1" }; },
      async ({ messages }) => { calls.push(messages.map((m) => m.text)); return { text: "r2" }; },
    ],
  });
  const runtime = createRuntime({ provider });
  await runtime.send({ scopeId: "scope-a", messageId: "a1", text: "SECRET-A" });
  await runtime.send({ scopeId: "scope-b", messageId: "b1", text: "SECRET-B" });
  const scopeBMessages = calls[1].join("\n");
  assert.ok(scopeBMessages.includes("SECRET-B"));
  assert.ok(!scopeBMessages.includes("SECRET-A"));
});

test("session: attachments are stored as metadata only (no bytes in history)", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }], capabilities: { vision: true } });
  const runtime = createRuntime({ provider });
  const bytes = new Uint8Array([137,80,78,71,13,10,26,10,0,0,0,1]); // fake png-ish bytes
  await runtime.send({ scopeId: "s1", messageId: "m1", text: "foto", attachments: [{ name: "a.png", mimeType: "image/png", data: bytes }] });
  const session = await runtime.getSession("s1");
  const state = session.exportState();
  const att = state.session.history[0].attachments[0];
  assert.equal(att.name, "a.png");
  assert.equal(att.sizeBytes, bytes.length);
  assert.ok(att.sha256);
  assert.equal(att.bytes, undefined);
  assert.equal(att.omitted, undefined);
});

test("runtime: fingerprint.includeTools:false permite cambiar las tools sin SESSION_RESET (H8)", async () => {
  const mkTool = (name) => defineTool({
    name,
    description: `tool ${name}`,
    parameters: { type: "object", properties: {} },
    handler: async () => "ok",
  });

  // includeTools:false desde el primer turno (el modo del fingerprint es parte
  // del contrato persistido: cambiarlo a mitad de scope SÍ resetea).
  const store = createMemoryStore();
  const events = [];
  const mk = (tools) => createRuntime({
    provider: createFakeProvider({ script: [{ text: "ok" }] }),
    store,
    tools,
    fingerprint: { includeTools: false },
    hooks: { onEvent: (e) => events.push(e) },
  });
  await mk([mkTool("uno")]).send({ scopeId: "A", messageId: "a1", text: "hola" });
  // Con includeTools:false, recortar/ampliar el juego NO resetea el historial.
  await mk([mkTool("uno"), mkTool("dos")]).send({ scopeId: "A", messageId: "a2", text: "otra" });
  assert.ok(!events.some((e) => e.type === "session.reset" && e.reason === "policyFingerprint"),
    "cambiar tools con includeTools:false no debe resetear");
  const state = await store.load("A");
  assert.equal(state.session.history.length, 4);

  // Default intacto (D-02): sin el flag, cambiar tools SÍ resetea.
  const store2 = createMemoryStore();
  const events2 = [];
  const mk2 = (tools) => createRuntime({
    provider: createFakeProvider({ script: [{ text: "ok" }] }),
    store: store2,
    tools,
    hooks: { onEvent: (e) => events2.push(e) },
  });
  await mk2([mkTool("uno")]).send({ scopeId: "B", messageId: "b1", text: "hola" });
  await mk2([mkTool("uno"), mkTool("dos")]).send({ scopeId: "B", messageId: "b2", text: "otra" });
  assert.ok(events2.some((e) => e.type === "session.reset" && e.reason === "policyFingerprint"),
    "sin includeTools:false, cambiar tools debe seguir reseteando");
});

test("runtime: requireTool atraviesa el runtime hasta la sesión (H1)", async () => {
  const tool = defineTool({
    name: "probe",
    description: "probe",
    parameters: { type: "object", properties: {} },
    handler: async () => "ok",
  });
  const provider = createFakeProvider({ script: [
    { text: "", toolCalls: [{ name: "probe", arguments: {} }] },
    { text: "hecho con probe", toolCalls: [] },
  ] });
  const runtime = createRuntime({ provider, tools: [tool], store: createMemoryStore() });
  const result = await runtime.send({ scopeId: "R", messageId: "m1", text: "usa probe", requireTool: "probe" });
  assert.equal(result.envelope.status, "completed");
  assert.equal(result.envelope.toolExecutions[0].tool, "probe");
  assert.equal(result.envelope.content[0].text, "hecho con probe");
  await assert.rejects(
    () => runtime.send({ scopeId: "R", messageId: "m2", text: "otra", requireTool: "fantasma" }),
    (error) => error.code === "INPUT_INVALID",
  );
});

test("runtime: hostPrefix y confirm atraviesan el runtime (D-15/D-16)", async () => {
  const provider = createFakeProvider({ script: [{ text: "con prefijo" }, { text: "aprobada" }, { text: "rechazada" }] });
  const store = createMemoryStore();
  const runtime = createRuntime({ provider, store });

  await runtime.send({
    scopeId: "s1",
    messageId: "m1",
    text: "pregunta del usuario",
    hostPrefix: "Andamiaje interno del host",
  });
  const state1 = await store.load("s1");
  const entry1 = state1.session.history.find((e) => e.messageId === "m1");
  assert.equal(entry1.text, "pregunta del usuario"); // texto limpio persistido
  assert.equal(entry1.hostPrefix, "Andamiaje interno del host"); // metadato de auditoría

  const approved = await runtime.send({
    scopeId: "s1", messageId: "m2", text: "p2", confirm: () => true,
  });
  assert.ok(!approved.envelope.warnings.some((w) => w.code === "RESPONSE_REJECTED"));

  const rejected = await runtime.send({
    scopeId: "s1", messageId: "m3", text: "p3", confirm: () => false,
  });
  assert.ok(rejected.envelope.warnings.some((w) => w.code === "RESPONSE_REJECTED"));
  const state2 = await store.load("s1");
  assert.ok(!state2.session.history.some((e) => e.text === "rechazada")); // no commit
});
