import test from "node:test";
import assert from "node:assert/strict";

import { createAgent } from "../src/core/session.js";
import { AgentKitError } from "../src/contracts/errors.js";
import { createFakeProvider } from "./helpers.js";

test("issue10: el marcador no se commitea como texto assistant imitable (se inyecta como nota system)", async () => {
  const provider = createFakeProvider({
    script: [
      new AgentKitError("PROVIDER_UNAVAILABLE", "boom"),
      { text: "respuesta real", toolCalls: [] },
    ],
    options: { retries: 0 },
  });
  const agent = createAgent({ provider, limits: { providerRetries: 0 } });
  const session = agent.createSession({ id: "s" });

  await session.send({ messageId: "u1", text: "dame info del video" });
  await session.send({ messageId: "u2", text: "otra pregunta" });

  const lastCall = provider.calls.at(-1);
  // Ningún mensaje assistant debe contener el marcador literal.
  const assistants = lastCall.messages.filter((m) => m.role === "assistant");
  assert.equal(assistants.some((m) => m.text.includes("[sin respuesta")), false);
  assert.equal(assistants.some((m) => m.text === ""), false);
  // El cierre llega como nota de sistema, no como respuesta del modelo.
  const systems = lastCall.messages.filter((m) => m.role === "system");
  assert.ok(systems.some((m) => m.text.includes("no produjo respuesta") && m.text.includes("error")));
});

test("issue10: marker entry round-trips por export/import y conserva noResponse (no el texto)", async () => {
  const provider = createFakeProvider({
    script: [
      new AgentKitError("PROVIDER_UNAVAILABLE", "boom"),
      { text: "ok", toolCalls: [] },
    ],
    options: { retries: 0 },
  });
  const agent = createAgent({ provider, limits: { providerRetries: 0 } });
  const session = agent.createSession({ id: "s" });
  await session.send({ messageId: "u1", text: "hola" });

  const state = session.exportState();
  const h = state.session.history;
  assert.equal(h[1].text, "");
  assert.deepEqual(h[1].noResponse, { reason: "error" });

  // Reimportar y confirmar que el contexto sigue sin exponer texto imitable.
  const agent2 = createAgent({ provider, limits: { providerRetries: 0 } });
  const session2 = agent2.createSession({ id: "s2", state });
  await session2.send({ messageId: "u2", text: "sigue" });
  const lastCall = provider.calls.at(-1);
  assert.equal(lastCall.messages.filter((m) => m.role === "assistant").some((m) => m.text.includes("[sin respuesta")), false);
  assert.ok(lastCall.messages.some((m) => m.role === "system" && m.text.includes("no produjo respuesta")));
});
