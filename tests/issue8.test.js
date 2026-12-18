import test from "node:test";
import assert from "node:assert/strict";

import { createAgent } from "../src/core/session.js";
import { AgentKitError } from "../src/contracts/errors.js";
import { createFakeProvider } from "./helpers.js";

test("issue8: provider_error cierra el par con marcador (no cuelga la pregunta)", async () => {
  const provider = createFakeProvider({
    script: [
      new AgentKitError("PROVIDER_UNAVAILABLE", "boom"),
      { text: "respuesta siguiente", toolCalls: [] },
    ],
    options: { retries: 0 },
  });
  const agent = createAgent({ provider, limits: { providerRetries: 0 } });
  const session = agent.createSession({ id: "s" });

  const r1 = await session.send({ messageId: "u1", text: "pregunta que falla" });
  assert.equal(r1.status, "failed");

  const history = session.exportState().session.history;
  assert.deepEqual(history.map((m) => m.role), ["user", "assistant"]);
  assert.equal(history[1].text, "");
  assert.deepEqual(history[1].noResponse, { reason: "error" });

  const r2 = await session.send({ messageId: "u2", text: "otra cosa" });
  assert.equal(r2.content[0].text, "respuesta siguiente");
  const lastCall = provider.calls.at(-1);
  const assistants = lastCall.messages.filter((m) => m.role === "assistant");
  assert.equal(assistants.some((m) => m.text === ""), false);
  assert.equal(assistants.some((m) => m.text.includes("sin respuesta")), false);
  const systems = lastCall.messages.filter((m) => m.role === "system");
  assert.ok(systems.some((m) => m.text.includes("produced no response") && m.text.includes("error")));
});

test("issue8: cancelled cierra el par con marcador", async () => {
  const provider = createFakeProvider({ script: [{ text: "nunca", toolCalls: [] }] });
  const agent = createAgent({ provider });
  const session = agent.createSession({ id: "s" });

  const r1 = await session.send({ messageId: "u1", text: "hola", signal: AbortSignal.abort() });
  assert.equal(r1.status, "cancelled");

  const history = session.exportState().session.history;
  assert.deepEqual(history.map((m) => m.role), ["user", "assistant"]);
  assert.equal(history[1].text, "");
  assert.deepEqual(history[1].noResponse, { reason: "cancelled" });
  assert.equal(history[1].status, "cancelled");
});

test("issue8: session limit cierra el par con marcador", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok", toolCalls: [] }, { text: "ok2", toolCalls: [] }] });
  const agent = createAgent({ provider, limits: { maxTurnsPerSession: 1 } });
  const session = agent.createSession({ id: "s" });

  await session.send({ messageId: "u1", text: "primera" }); // consume el turno
  const r2 = await session.send({ messageId: "u2", text: "segunda excede cuota" });
  assert.equal(r2.status, "failed");
  assert.equal(r2.error.code, "SESSION_LIMIT_TURNS");

  const history = session.exportState().session.history;
  // u1 + assistant real + u2 + assistant marcador
  assert.deepEqual(history.map((m) => m.role), ["user", "assistant", "user", "assistant"]);
  assert.equal(history[3].text, "");
  assert.deepEqual(history[3].noResponse, { reason: "quota" });
});
