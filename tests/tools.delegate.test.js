import test from "node:test";
import assert from "node:assert/strict";

import { createAgent } from "../src/core/session.js";
import { createDelegateTool } from "../tools/delegate/index.js";
import { createFakeProvider } from "./helpers.js";

test("delegate tool: delega a un agente trabajador (sesión fresca por llamada) y devuelve la respuesta", async () => {
  const workerProvider = createFakeProvider({
    script: [
      { text: "investigación: Quito" },
      { text: "redacción: entrega lista" },
    ],
  });
  const worker = createAgent({ provider: workerProvider, tools: [] });

  const orchestratorProvider = createFakeProvider({
    script: [
      { text: "", toolCalls: [{ id: "c1", name: "delegar", arguments: { task: "resume Quito" } }] },
      ({ messages }) => {
        const toolMsg = [...messages].reverse().find((m) => m.role === "tool");
        return { text: `Resultado final: ${toolMsg?.text ?? ""}`, toolCalls: [] };
      },
    ],
  });
  const orchestrator = createAgent({
    provider: orchestratorProvider,
    tools: [createDelegateTool({ name: "delegar", agent: worker, sessionOptions: { system: "worker" } })],
    limits: { maxToolRounds: 4 },
  });

  const session = orchestrator.createSession({ id: "orch-1", system: "orquestador" });
  const envelope = await session.send({ text: "haz la tarea" });

  assert.equal(envelope.status, "completed");
  assert.equal(envelope.toolExecutions[0].tool, "delegar");
  assert.equal(envelope.toolExecutions[0].ok, true);
  // El orquestador vio el resultado del worker (viene en el mensaje tool).
  const finalText = envelope.content.find((b) => b.type === "text").text;
  assert.match(finalText, /Quito/);
  assert.equal(workerProvider.calls.length, 1); // el worker recibió la subtarea
  assert.match(workerProvider.calls[0].messages.at(-1).text, /resume Quito/);
});

test("delegate tool: reutiliza una sesión existente (memoria del worker)", async () => {
  const workerProvider = createFakeProvider({
    script: [
      { text: "ok, guardado" },
      { text: "recuerdo: azul" },
    ],
  });
  const workerSession = createAgent({ provider: workerProvider, tools: [] }).createSession({ id: "worker-s" });

  const tool = createDelegateTool({ name: "delegar", session: workerSession });
  const a = await tool.handler({ task: "recuerda: azul" }, { toolCallId: "1", sessionId: "p" });
  const b = await tool.handler({ task: "¿qué recuerdas?" }, { toolCallId: "2", sessionId: "p" });
  assert.equal(a.status, "completed");
  assert.equal(b.status, "completed");
  assert.match(b.text, /azul/);
  assert.equal(workerProvider.calls.length, 2);
  // La segunda llamada vio el historial de la primera (misma sesión).
  const secondMessages = workerProvider.calls[1].messages.map((m) => m.text).join("\n");
  assert.match(secondMessages, /recuerda: azul/);
});
