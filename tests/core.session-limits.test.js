/**
 * Session-level operational quotas (Paso 3 del plan de producción).
 * maxTurnsPerSession / maxToolCallsPerSession / maxWallClockMsPerSession.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { createAgent } from "../src/core/session.js";
import { defineTool } from "../src/core/tools.js";
import { validateEnvelope } from "../src/contracts/envelope.js";
import { createFakeProvider } from "./helpers.js";

const echo = defineTool({
  name: "echo",
  description: "echoes a value back",
  parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false },
  handler: async ({ value }) => `echo:${value}`,
});

function buildAgent(script, limits = {}) {
  const provider = createFakeProvider({ script, model: "fake-model" });
  const agent = createAgent({ provider, tools: [echo], limits });
  return { agent, provider };
}

test("session: maxTurnsPerSession=1 — second send fails with SESSION_LIMIT_TURNS and runs no tool", async () => {
  const { agent, provider } = buildAgent([{ text: "primero", toolCalls: [] }], { maxTurnsPerSession: 1 });
  const session = agent.createSession({ id: "s-turns" });

  const r1 = await session.send({ messageId: "u-1", text: "primera" });
  validateEnvelope(r1);
  assert.equal(r1.status, "completed");

  const r2 = await session.send({ messageId: "u-2", text: "segunda" });
  validateEnvelope(r2);
  assert.equal(r2.status, "failed");
  assert.equal(r2.error.code, "SESSION_LIMIT_TURNS");
  assert.match(r2.error.message, /turn quota/);
  // No provider call was made for the rejected turn.
  assert.equal(provider.calls.length, 1);
});

test("session: maxToolCallsPerSession=1 — extra tool call is refused, not executed", async () => {
  let echoCalls = 0;
  const echoCounting = defineTool({
    name: "echo",
    description: "echoes",
    parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false },
    handler: async ({ value }) => { echoCalls += 1; return `echo:${value}`; },
  });
  const provider = createFakeProvider({ script: [
    // Turn 1: ask for one tool call (consumes the session quota).
    { text: "", toolCalls: [{ id: "c1", name: "echo", arguments: { value: "a" } }] },
    { text: "hecho turno 1", toolCalls: [] },
    // Turn 2: model asks for another tool -> must be refused, not executed.
    { text: "", toolCalls: [{ id: "c2", name: "echo", arguments: { value: "b" } }] },
    { text: "hecho turno 2", toolCalls: [] },
  ] });
  const agent = createAgent({ provider, tools: [echoCounting], limits: { maxToolCallsPerSession: 1 } });
  const session = agent.createSession({ id: "s-calls" });

  const r1 = await session.send({ messageId: "u-1", text: "turno uno" });
  validateEnvelope(r1);
  assert.equal(r1.status, "completed");
  assert.equal(r1.toolExecutions.filter((t) => t.ok).length, 1);
  assert.equal(echoCalls, 1);

  const r2 = await session.send({ messageId: "u-2", text: "turno dos" });
  validateEnvelope(r2);
  // The extra call was refused (metadata-only rejection), never executed.
  assert.equal(echoCalls, 1, "the echo handler must not run a second time");
  const rejected = r2.toolExecutions.filter((t) => !t.ok && t.error.code === "SESSION_LIMIT_TOOL_CALLS");
  assert.equal(rejected.length, 1, `expected a SESSION_LIMIT_TOOL_CALLS rejection, got: ${JSON.stringify(r2.toolExecutions)}`);
});

test("session: maxWallClockMsPerSession=1 — first send fails with SESSION_LIMIT_WALLCLOCK", async () => {
  const { agent } = buildAgent([{ text: "nunca se llega", toolCalls: [] }], { maxWallClockMsPerSession: 1 });
  const session = agent.createSession({ id: "s-wall" });
  // Dejar transcurrir tiempo por encima del umbral de 1 ms antes del send.
  await new Promise((resolve) => setTimeout(resolve, 15));

  const r = await session.send({ messageId: "u-1", text: "demasiado tarde" });
  validateEnvelope(r);
  assert.equal(r.status, "failed");
  assert.equal(r.error.code, "SESSION_LIMIT_WALLCLOCK");
  assert.match(r.error.message, /wall-clock quota/);
});

test("session: exportState exposes sessionUsage counters", async () => {
  const { agent } = buildAgent([{ text: "ok", toolCalls: [] }], { maxTurnsPerSession: 5 });
  const session = agent.createSession({ id: "s-usage" });
  await session.send({ messageId: "u-1", text: "hola" });

  const state = session.exportState();
  assert.ok(state.session.sessionUsage);
  assert.equal(state.session.sessionUsage.turns, 1);
  assert.ok(Number.isInteger(state.session.sessionUsage.wallClockMs));
  assert.ok(state.session.sessionUsage.wallClockMs >= 0);
});
