import test from "node:test";
import assert from "node:assert/strict";

import { runToolLoop } from "../src/core/loop.js";
import { createAgent } from "../src/core/session.js";
import { createToolRegistry, defineTool } from "../src/core/tools.js";
import { resolveLimits } from "../src/core/limits.js";
import { AgentKitError } from "../src/contracts/errors.js";
import { createFakeProvider } from "./helpers.js";

const limits = resolveLimits({ providerRetries: 0 });

const echo = defineTool({
  name: "echo",
  description: "returns its input",
  parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false },
  handler: async ({ value }) => `echo:${value}`,
});

test("loop: tool result returns to the model and the final answer closes the turn", async () => {
  const provider = createFakeProvider({
    script: [
      { text: "", toolCalls: [{ id: "c1", name: "echo", arguments: { value: "hola" } }] },
      { text: "listo", toolCalls: [] },
    ],
  });
  const result = await runToolLoop({ provider, messages: [{ role: "user", text: "di hola" }], registry: createToolRegistry([echo]), limits });
  assert.equal(result.outcome, "response");
  assert.equal(result.text, "listo");
  assert.equal(result.rounds, 1);
  const toolMessage = provider.calls[1].messages.find((m) => m.role === "tool");
  assert.equal(toolMessage.text, "echo:hola");
  assert.equal(toolMessage.toolCallId, "c1");
});

test("loop: unknown and unauthorized tools are rejected with structured errors, never executed", async () => {
  const registry = createToolRegistry([echo], { allowed: [] });
  const provider = createFakeProvider({
    script: [
      { text: "", toolCalls: [{ id: "c1", name: "ghost", arguments: {} }, { id: "c2", name: "echo", arguments: { value: "x" } }] },
      { text: "fin", toolCalls: [] },
    ],
  });
  const result = await runToolLoop({ provider, messages: [], registry, limits });
  const unknown = result.toolExecutions.find((e) => e.tool === "ghost");
  const unauthorized = result.toolExecutions.find((e) => e.tool === "echo");
  assert.equal(unknown.error.code, "TOOL_UNKNOWN");
  assert.equal(unauthorized.error.code, "TOOL_NOT_AUTHORIZED");
  const ghostHandlerCalls = provider.calls[1].messages.filter((m) => m.role === "tool" && m.name === "ghost");
  assert.equal(ghostHandlerCalls.length, 1); // the error feedback, not an execution
});

test("loop: rounds exhausted yields a declared partial result (D-08)", async () => {
  const tool = defineTool({ ...echo, name: "loop_tool", handler: async () => "again" });
  const provider = createFakeProvider({
    script: Array.from({ length: 10 }, () => ({ text: "parcial", toolCalls: [{ name: "loop_tool", arguments: { value: "x" } }] })),
  });
  const result = await runToolLoop({ provider, messages: [], registry: createToolRegistry([tool]), limits });
  assert.equal(result.outcome, "rounds_exhausted");
  assert.equal(result.rounds, limits.maxToolRounds);
  assert.equal(result.text, "parcial");
});

test("loop: handler error is fed back once; non-idempotent tools are never retried (D-09)", async () => {
  let executions = 0;
  const flaky = defineTool({
    name: "flaky",
    description: "fails",
    parameters: { type: "object" },
    handler: async () => {
      executions += 1;
      throw new Error("no");
    },
  });
  const provider = createFakeProvider({
    script: [
      { text: "", toolCalls: [{ id: "c1", name: "flaky", arguments: {} }] },
      { text: "entendido", toolCalls: [] },
    ],
  });
  const result = await runToolLoop({ provider, messages: [], registry: createToolRegistry([flaky]), limits });
  assert.equal(executions, 1);
  assert.equal(result.toolExecutions[0].error.code, "TOOL_EXECUTION_ERROR");
  const feedback = provider.calls[1].messages.find((m) => m.role === "tool");
  assert.match(feedback.text, /Error TOOL_EXECUTION_ERROR/);
});

test("loop: network-class provider errors are retried up to providerRetries (D-09)", async () => {
  let attempts = 0;
  const provider = createFakeProvider({
    script: [
      () => {
        attempts += 1;
        if (attempts < 3) throw new AgentKitError("PROVIDER_UNAVAILABLE", "down");
        return { text: "arriba", toolCalls: [] };
      },
    ],
  });
  const retryLimits = resolveLimits({ providerRetries: 2 });
  const result = await runToolLoop({ provider, messages: [], registry: createToolRegistry([]), limits: retryLimits });
  assert.equal(result.outcome, "response");
  assert.equal(attempts, 3);
});

test("loop: ask_user ends the turn as a question, not an execution (D-03)", async () => {
  const { createAskUserTool } = await import("../src/core/ask-user.js");
  const provider = createFakeProvider({
    script: [{ text: "", toolCalls: [{ id: "c1", name: "ask_user", arguments: { text: "¿Qué ciudad?" } }] }],
  });
  const result = await runToolLoop({ provider, messages: [], registry: createToolRegistry([createAskUserTool()]), limits });
  assert.equal(result.outcome, "ask_user");
  assert.equal(result.askUser.text, "¿Qué ciudad?");
});

test("loop: cancellation produces a cancelled outcome without provider errors", async () => {
  const controller = new AbortController();
  const tool = defineTool({ ...echo, name: "slow_tool", handler: async () => {
    controller.abort(); // cancel while the handler runs
    return "tarde";
  } });
  const provider = createFakeProvider({
    script: [
      { text: "", toolCalls: [{ id: "c1", name: "slow_tool", arguments: { value: "x" } }] },
    ],
  });
  const result = await runToolLoop({ provider, messages: [], registry: createToolRegistry([tool]), limits, signal: controller.signal });
  assert.equal(result.outcome, "cancelled");
  // The tool DID run (its effects are the host's concern), but no answer is
  // published and no provider error is reported.
  assert.equal(result.text, "");
});

test("loop: artifacts produced by tools carry descriptor + bytes for the chunk protocol", async () => {
  const { tinyPng } = await import("./helpers.js");
  const maker = defineTool({
    name: "make_png",
    description: "creates a png",
    parameters: { type: "object" },
    output: "artifact",
    handler: async () => ({ filename: "img.png", mimeType: "image/png", bytes: tinyPng() }),
  });
  const provider = createFakeProvider({
    script: [
      { text: "", toolCalls: [{ id: "c1", name: "make_png", arguments: {} }] },
      { text: "creado", toolCalls: [] },
    ],
  });
  const artifacts = [];
  const result = await runToolLoop({ provider, messages: [], registry: createToolRegistry([maker]), limits, artifactsOut: artifacts });
  assert.equal(result.outcome, "response");
  assert.equal(artifacts.length, 1);
  assert.equal(artifacts[0].descriptor.mimeType, "image/png");
  assert.equal(artifacts[0].descriptor.checksum.algorithm, "sha256");
  const confirmation = provider.calls[1].messages.find((m) => m.role === "tool");
  assert.match(confirmation.text, /artifact created \(not delivered\)/);
});

test("loop: las llamadas rechazadas no consumen el cupo de tools", async () => {
  // Un modelo pequeño alucina nombres de tools con facilidad. Antes, esas
  // llamadas gastaban maxToolCallsPerSession y la llamada legítima siguiente
  // quedaba fuera con SESSION_LIMIT_TOOL_CALLS sin haber ejecutado nada.
  const calls = [
    { id: "c1", name: "inventada_uno", arguments: {} },
    { id: "c2", name: "inventada_dos", arguments: {} },
    { id: "c3", name: "eco", arguments: { texto: "hola" } },
  ];
  const provider = createFakeProvider({ script: [{ toolCalls: calls }, { text: "listo" }] });
  const eco = defineTool({
    name: "eco",
    description: "devuelve el texto",
    parameters: { type: "object", properties: { texto: { type: "string" } }, required: ["texto"] },
    handler: async ({ texto }) => texto,
  });
  const agent = createAgent({ provider, tools: [eco], limits: { maxToolCallsPerSession: 1, maxToolRounds: 2 } });
  const out = await agent.createSession().send({ text: "usa la tool" });

  const valid = out.toolExecutions.find((e) => e.tool === "eco");
  assert.ok(valid, "la llamada legítima debe estar registrada");
  assert.equal(valid.ok, true, "y debe haberse ejecutado");
  assert.notEqual(valid.error?.code, "SESSION_LIMIT_TOOL_CALLS");
  assert.equal(out.toolExecutions.filter((e) => e.error?.code === "TOOL_UNKNOWN").length, 2);
});
