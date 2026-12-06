import test from "node:test";
import assert from "node:assert/strict";

import { createToolRegistry, defineTool, matchesResourcePattern, runToolExecution } from "../src/core/tools.js";
import { runToolLoop } from "../src/core/loop.js";
import { resolveLimits } from "../src/core/limits.js";
import { createFakeProvider } from "./helpers.js";

const limits = resolveLimits({ providerRetries: 0 });

const echo = defineTool({
  name: "echo",
  description: "echoes its input",
  parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false },
  annotations: { readOnly: true },
  resource: (args) => String(args?.value ?? ""),
  handler: async ({ value }) => `echo:${value}`,
});

const slow = defineTool({
  name: "slow_read",
  description: "slow readonly tool",
  parameters: { type: "object", properties: { ms: { type: "integer" } }, required: ["ms"], additionalProperties: false },
  annotations: { readOnly: true },
  timeoutMs: 200,
  idempotent: true,
  handler: async ({ ms }) => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    return `waited ${ms}`;
  },
});

const mutating = defineTool({
  name: "mutate",
  description: "mutating tool",
  parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false },
  idempotent: true, // but NOT readOnly: never retried, never parallelized
  annotations: { readOnly: false, destructive: true },
  resource: (args) => String(args?.value ?? ""),
  handler: async ({ value }) => {
    await new Promise((resolve) => setTimeout(resolve, 100)); // slow: distinguishes sequential vs parallel
    return `mutated:${value}`;
  },
});

test("patterns: * and ? with the bare-command exception", () => {
  assert.equal(matchesResourcePattern("git status *", "git status --short"), true);
  assert.equal(matchesResourcePattern("git status *", "git status"), true); // bare command
  assert.equal(matchesResourcePattern("git status *", "git push"), false);
  assert.equal(matchesResourcePattern("*.env", "prod.env"), true);
  assert.equal(matchesResourcePattern("*.env", "prod.envx"), false);
  assert.equal(matchesResourcePattern("a?c", "abc"), true);
  assert.equal(matchesResourcePattern("a?c", "ac"), false);
});

test("rules: last match wins; non-matching falls to defaultEffect", async () => {
  const registry = createToolRegistry([echo], {
    rules: [
      { tool: "echo", resource: "*", effect: "deny" },
      { tool: "echo", resource: "hola*", effect: "allow" },
    ],
    defaultEffect: "deny",
  });
  assert.equal((await registry.decide(echo, { value: "hola" })).effect, "allow");
  const denied = await registry.decide(echo, { value: "adios" });
  assert.equal(denied.effect, "deny");
  // With NO rules, everything is allowed (backward compatible).
  const open = createToolRegistry([echo]);
  assert.equal((await open.decide(echo, { value: "x" })).effect, "allow");
});

test("rules: ask without a hook fails closed; with a hook it awaits the host", async () => {
  const strict = createToolRegistry([echo], { rules: [{ tool: "echo", resource: "*", effect: "ask" }] });
  const denied = await strict.decide(echo, { value: "x" });
  assert.equal(denied.effect, "deny");
  assert.match(denied.reason, /no approval hook/);

  const approving = createToolRegistry([echo], {
    rules: [{ tool: "echo", resource: "*", effect: "ask" }],
    onPermissionAsk: async ({ resource }) => resource === "sí",
  });
  assert.equal((await approving.decide(echo, { value: "sí" })).effect, "allow");
  const declined = await approving.decide(echo, { value: "no" });
  assert.equal(declined.effect, "deny");
  assert.match(declined.reason, /did not approve/);

  // A failing hook fails closed.
  const broken = createToolRegistry([echo], {
    rules: [{ tool: "echo", resource: "*", effect: "ask" }],
    onPermissionAsk: async () => { throw new Error("hook down"); },
  });
  assert.equal((await broken.decide(echo, { value: "x" })).effect, "deny");
});

test("loop: a deny returns a structured reason to the model; allow runs (A)", async () => {
  const registry = createToolRegistry([echo], {
    // Order matters: the broad allow comes first, the specific deny wins (last match).
    rules: [
      { tool: "*", resource: "*", effect: "allow" },
      { tool: "echo", resource: "secreto*", effect: "deny" },
    ],
  });
  const provider = createFakeProvider({
    script: [
      { text: "", toolCalls: [{ id: "c1", name: "echo", arguments: { value: "secreto-1" } }, { id: "c2", name: "echo", arguments: { value: "hola" } }] },
      { text: "fin", toolCalls: [] },
    ],
  });
  const result = await runToolLoop({ provider, messages: [], registry, limits });
  const denied = result.toolExecutions.find((e) => e.callId === "c1");
  const allowed = result.toolExecutions.find((e) => e.callId === "c2");
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, "TOOL_NOT_AUTHORIZED");
  assert.match(denied.error.message, /deny/);
  assert.equal(allowed.ok, true);
  const feedback = provider.calls[1].messages.filter((m) => m.role === "tool");
  assert.match(feedback[0].text, /TOOL_NOT_AUTHORIZED/);
  assert.equal(feedback[1].text, "echo:hola");
});

test("annotations: defaults are safe and validation rejects nonsense", () => {
  const plain = defineTool({ name: "plain", description: "x", parameters: { type: "object" }, handler: () => "ok" });
  assert.deepEqual(plain.annotations, { readOnly: false, destructive: false, openWorld: false });
  assert.throws(() => defineTool({ name: "bad", description: "x", parameters: { type: "object" }, handler: () => "ok", annotations: "yes" }), /annotations/);
  assert.throws(() => defineTool({ name: "bad", description: "x", parameters: { type: "object" }, handler: () => "ok", timeoutMs: -5 }), /timeoutMs/);
});

test("parallel execution: readOnly batches overlap; order is preserved (C)", async () => {
  const provider = createFakeProvider({
    script: [
      { text: "", toolCalls: [
        { id: "c1", name: "slow_read", arguments: { ms: 120 } },
        { id: "c2", name: "slow_read", arguments: { ms: 120 } },
      ] },
      { text: "fin", toolCalls: [] },
    ],
  });
  const started = Date.now();
  const result = await runToolLoop({ provider, messages: [], registry: createToolRegistry([slow]), limits });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 220, `expected overlap, took ${elapsed}ms`);
  const toolMessages = provider.calls[1].messages.filter((m) => m.role === "tool");
  assert.equal(toolMessages.length, 2);
  assert.match(toolMessages[0].text, /waited 120/); // order preserved
  assert.equal(result.toolExecutions.every((e) => e.ok), true);
});

test("mixed batches run sequentially: a mutating call forces the safe path (C)", async () => {
  const provider = createFakeProvider({
    script: [
      { text: "", toolCalls: [
        { id: "c1", name: "slow_read", arguments: { ms: 100 } },
        { id: "c2", name: "mutate", arguments: { value: "x" } },
      ] },
      { text: "fin", toolCalls: [] },
    ],
  });
  const started = Date.now();
  await runToolLoop({ provider, messages: [], registry: createToolRegistry([slow, mutating]), limits });
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 200, `expected sequential execution, took ${elapsed}ms`);
});

test("per-tool timeout: a hung handler yields a bounded error, the turn continues (D)", async () => {
  const hung = defineTool({
    name: "hung",
    description: "never returns",
    parameters: { type: "object" },
    annotations: { readOnly: true },
    timeoutMs: 80,
    handler: () => new Promise(() => {}),
  });
  const provider = createFakeProvider({
    script: [
      { text: "", toolCalls: [{ id: "c1", name: "hung", arguments: {} }] },
      { text: "continúo sin ese dato", toolCalls: [] },
    ],
  });
  const result = await runToolLoop({ provider, messages: [], registry: createToolRegistry([hung]), limits });
  assert.equal(result.outcome, "response");
  const failed = result.toolExecutions[0];
  assert.equal(failed.ok, false);
  assert.match(failed.error.message, /timed out after 80 ms/);
  const feedback = provider.calls[1].messages.find((m) => m.role === "tool");
  assert.match(feedback.text, /timed out/);
});

test("retry policy: readOnly+idempotent gets one retry; mutating never does (D-09 refinement)", async () => {
  let flakyCalls = 0;
  const flaky = defineTool({
    name: "flaky_read",
    description: "fails once",
    parameters: { type: "object" },
    annotations: { readOnly: true },
    idempotent: true,
    handler: () => {
      flakyCalls += 1;
      if (flakyCalls === 1) throw new Error("transient");
      return "ok";
    },
  });
  const outcome = await runToolExecution(flaky, {}, {}, limits, {});
  assert.equal(outcome.ok, true);
  assert.equal(flakyCalls, 2);

  let mutateCalls = 0;
  const flakyMutation = defineTool({
    name: "flaky_mutation",
    description: "fails once but mutates",
    parameters: { type: "object" },
    idempotent: true,
    annotations: { readOnly: false, destructive: true },
    handler: () => {
      mutateCalls += 1;
      throw new Error("boom");
    },
  });
  const mutationOutcome = await runToolExecution(flakyMutation, {}, {}, limits, {});
  assert.equal(mutationOutcome.ok, false);
  assert.equal(mutateCalls, 1); // exactly one attempt
});

test("session-level permissions: rules and onPermissionAsk reach the registry", async () => {
  const { createAgent } = await import("../src/core/session.js");
  const provider = createFakeProvider({ script: [{ text: "", toolCalls: [{ id: "c1", name: "echo", arguments: { value: "x" } }] }, { text: "fin", toolCalls: [] }] });
  const asks = [];
  const agent = createAgent({
    provider,
    tools: [echo],
    permissions: { rules: [{ tool: "echo", resource: "*", effect: "ask" }], defaultEffect: "deny" },
    onPermissionAsk: ({ resource }) => { asks.push(resource); return true; },
  });
  const session = agent.createSession();
  const result = await session.send({ text: "usa echo" });
  assert.equal(result.status, "completed");
  assert.equal(asks.length, 1);
  assert.equal(result.toolExecutions[0].ok, true);
});
