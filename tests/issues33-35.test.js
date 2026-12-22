/**
 * Issues #33 (fecha actual en el prompt base) y #35 (guarda «respuesta es solo
 * una URL»). Regressiona las dos guardas estructurales/aditivas nuevas.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { createAgent } from "../src/core/session.js";
import { defineTool } from "../src/core/tools.js";
import { resolveLimits } from "../src/core/limits.js";
import { AgentKitError } from "../src/contracts/errors.js";
import { STATUS_REASON } from "../src/contracts/envelope.js";
import { createFakeProvider } from "./helpers.js";

const overflow = () => new AgentKitError("PROVIDER_CONTEXT_OVERFLOW", "request exceeds the available context size");

const miTool = defineTool({
  name: "mi_tool",
  description: "tool de prueba que genera una fuente mínima en el turno",
  parameters: { type: "object", properties: {}, additionalProperties: false },
  output: "json",
  annotations: { readOnly: true },
  handler: async () => ({ ok: true }),
});

const systemText = (provider, i = 0) =>
  provider.calls[i].messages.find((m) => m.role === "system")?.text ?? "";

// ---------------------------------------------------------------------------
// Issue #33: fecha actual en el prompt base
// ---------------------------------------------------------------------------

test("#33: la fecha actual (UTC) se inyecta en el prompt base por defecto", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }] });
  await createAgent({ provider }).createSession({ id: "s" }).send({ text: "hola" });
  assert.match(systemText(provider), /Current date: \d{4}-\d{2}-\d{2} \(UTC\)\. Use this date for any date\/time question/);
});

test("#33: createAgent({ currentDate: false }) desactiva la fecha (opt-out)", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }] });
  await createAgent({ provider, currentDate: false }).createSession({ id: "s" }).send({ text: "hola" });
  assert.ok(!provider.calls[0].messages.some((m) => m.role === "system" && /Current date/.test(m.text)));
});

test("#33: createAgent({ currentDate: '<fecha>' }) fija una fecha literal", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }] });
  await createAgent({ provider, currentDate: "2026-12-22" }).createSession({ id: "s" }).send({ text: "hola" });
  assert.match(systemText(provider), /Current date: 2026-12-22 \(UTC\)/);
});

test("#33: currentDate inválido lanza TypeError (boolean o string)", () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }] });
  assert.throws(() => createAgent({ provider, currentDate: 123 }), /currentDate must be a boolean or a string/);
});

// ---------------------------------------------------------------------------
// Issue #35: guarda «la respuesta es solo una URL»
// ---------------------------------------------------------------------------

test("#35: bareUrlAnswer 'warn' avisa cuando la respuesta es solo una URL con fuentes", async () => {
  const provider = createFakeProvider({
    script: [
      { text: "", toolCalls: [{ id: "c1", name: "mi_tool", arguments: {} }] },
      { text: "https://example.com/page" },
    ],
  });
  const agent = createAgent({ provider, tools: [miTool], limits: { bareUrlAnswer: "warn" } });
  const r = await agent.createSession({ id: "s" }).send({ text: "busca" });
  assert.ok(r.warnings.some((w) => w.code === "BARE_URL_ANSWER"), "debe avisar BARE_URL_ANSWER");
  assert.ok(!r.rejected, "'warn' no rechaza");
});

test("#35: bareUrlAnswer 'reject' descarta la respuesta (rejectReason bare_url_answer)", async () => {
  const provider = createFakeProvider({
    script: [
      { text: "", toolCalls: [{ id: "c1", name: "mi_tool", arguments: {} }] },
      { text: "https://example.com/page" },
    ],
  });
  const agent = createAgent({ provider, tools: [miTool], limits: { bareUrlAnswer: "reject" } });
  const r = await agent.createSession({ id: "s" }).send({ text: "busca" });
  assert.equal(r.rejected, true);
  assert.match(r.rejectReason, /bare_url_answer/);
});

test("#35: no dispara si hay texto alrededor de la URL", async () => {
  const provider = createFakeProvider({
    script: [
      { text: "", toolCalls: [{ id: "c1", name: "mi_tool", arguments: {} }] },
      { text: "Aquí está la fuente: https://example.com/page" },
    ],
  });
  const agent = createAgent({ provider, tools: [miTool], limits: { bareUrlAnswer: "warn" } });
  const r = await agent.createSession({ id: "s" }).send({ text: "busca" });
  assert.ok(!r.warnings.some((w) => w.code === "BARE_URL_ANSWER"), "URL con texto alrededor no es 'pelada'");
});

test("#35: no dispara sin fuentes (una respuesta de solo URL puede ser legítima)", async () => {
  const provider = createFakeProvider({ script: [{ text: "https://example.com/page" }] });
  const agent = createAgent({ provider, limits: { bareUrlAnswer: "warn" } });
  const r = await agent.createSession({ id: "s" }).send({ text: "dame un enlace" });
  assert.ok(!r.warnings.some((w) => w.code === "BARE_URL_ANSWER"), "sin fuentes no se avisa");
});

test("#35: bareUrlAnswer inválido lanza TypeError (resolveLimits)", () => {
  assert.throws(() => resolveLimits({ bareUrlAnswer: "yes" }), /bareUrlAnswer must be "off", "warn" or "reject"/);
  assert.equal(resolveLimits({ bareUrlAnswer: "warn" }).bareUrlAnswer, "warn");
});

// ---------------------------------------------------------------------------
// Issue #34: auto-recuperación de CONTEXT_OVERFLOW
// ---------------------------------------------------------------------------

test("#34: default (contextOverflowRetries 0) → failed/context_overflow, sin reintento ni warning", async () => {
  const events = [];
  const provider = createFakeProvider({ script: [overflow()] });
  const agent = createAgent({ provider, onEvent: (e) => events.push(e) });
  const r = await agent.createSession({ id: "s" }).send({ text: "hola" });
  assert.equal(r.status, "failed");
  assert.equal(r.statusReason, STATUS_REASON.CONTEXT_OVERFLOW);
  assert.ok(!r.warnings.some((w) => w.code === "CONTEXT_OVERFLOW_RETRIED"), "default no reintenta");
  assert.ok(!events.some((e) => e.type === "compaction.started" && e.reason === "auto:context-overflow"), "default no compacta por overflow");
});

test("#34: contextOverflowRetries 1 → compacta + reintenta → completed + recovered", async () => {
  const events = [];
  const provider = createFakeProvider({ script: [overflow(), { text: "respuesta recuperada" }] });
  const agent = createAgent({ provider, limits: { contextOverflowRetries: 1 }, onEvent: (e) => events.push(e) });
  const r = await agent.createSession({ id: "s" }).send({ text: "hola" });
  assert.equal(r.status, "completed");
  assert.match(r.content.filter((b) => b.type === "text").map((b) => b.text).join(" "), /respuesta recuperada/);
  const w = r.warnings.find((x) => x.code === "CONTEXT_OVERFLOW_RETRIED");
  assert.ok(w, "debe avisar CONTEXT_OVERFLOW_RETRIED");
  assert.equal(w.details.recovered, true);
  assert.equal(w.details.attempts, 1);
  // La compactación se disparó con el motivo acotado.
  assert.ok(events.some((e) => e.type === "compaction.started" && e.reason === "auto:context-overflow"));
});

test("#34: contextOverflowRetries 1 pero sigue desbordando → recovered:false + failed/context_overflow", async () => {
  const provider = createFakeProvider({ script: [overflow()] }); // siempre desborda
  const agent = createAgent({ provider, limits: { contextOverflowRetries: 1 } });
  const r = await agent.createSession({ id: "s" }).send({ text: "hola" });
  assert.equal(r.status, "failed");
  assert.equal(r.statusReason, STATUS_REASON.CONTEXT_OVERFLOW);
  const w = r.warnings.find((x) => x.code === "CONTEXT_OVERFLOW_RETRIED");
  assert.ok(w);
  assert.equal(w.details.recovered, false);
  assert.equal(w.details.attempts, 1);
});

test("#34: contextOverflowRetries inválido lanza TypeError (resolveLimits)", () => {
  assert.throws(() => resolveLimits({ contextOverflowRetries: -1 }), /contextOverflowRetries must be an integer >= 0/);
  assert.equal(resolveLimits({ contextOverflowRetries: 2 }).contextOverflowRetries, 2);
});
