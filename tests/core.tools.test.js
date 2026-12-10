import test from "node:test";
import assert from "node:assert/strict";

import { defineTool, createToolRegistry, validateToolArguments, executeTool } from "../src/core/tools.js";
import { resolveLimits } from "../src/core/limits.js";
import { AskUserSignal, createAskUserTool, ASK_USER_TOOL_NAME } from "../src/core/ask-user.js";

const limits = resolveLimits({});

const calculator = defineTool({
  name: "calculator",
  description: "exact arithmetic",
  parameters: {
    type: "object",
    properties: { expression: { type: "string" } },
    required: ["expression"],
    additionalProperties: false,
  },
  output: "json",
  idempotent: true,
  handler: async ({ expression }) => ({ expression, value: 42 }),
});

test("defineTool: rejects invalid names, schemas and handlers at registration", () => {
  assert.throws(() => defineTool({ name: "Bad Name", description: "x", parameters: { type: "object" }, handler: () => {} }), /name/);
  assert.throws(() => defineTool({ name: "ok", description: "", parameters: { type: "object" }, handler: () => {} }), /description/);
  assert.throws(() => defineTool({ name: "ok", description: "x", parameters: { type: "string" }, handler: () => {} }), /parameters/);
  assert.throws(() => defineTool({ name: "ok", description: "x", parameters: { type: "object" } }), /handler/);
});

test("registry: unknown tool is not executed; allowedTools is the authorization boundary", () => {
  const restricted = createToolRegistry([calculator], { allowed: [] });
  assert.equal(restricted.get("calculator"), calculator);
  assert.equal(restricted.isAuthorized("calculator"), false);
  const open = createToolRegistry([calculator]);
  assert.equal(open.isAuthorized("calculator"), true);
  assert.throws(() => createToolRegistry([calculator], { allowed: ["ghost"] }), /unregistered/);
});

test("validateToolArguments: schema violations and oversize args never execute", () => {
  const missing = validateToolArguments(calculator, {}, limits);
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, "TOOL_SCHEMA_INVALID");

  const extra = validateToolArguments(calculator, { expression: "1+1", evil: true }, limits);
  assert.equal(extra.ok, false);

  const notObject = validateToolArguments(calculator, "1+1", limits);
  assert.equal(notObject.error.code, "TOOL_SCHEMA_INVALID");

  const big = validateToolArguments(calculator, { expression: "x".repeat(40 * 1024) }, limits);
  assert.equal(big.error.code, "TOOL_ARGS_TOO_LARGE");

  assert.equal(validateToolArguments(calculator, { expression: "1+1" }, limits).ok, true);
});

test("executeTool: json output is real JSON; handler errors are wrapped and bounded", async () => {
  const ok = await executeTool(calculator, { expression: "1+1" }, {}, limits);
  assert.equal(ok.ok, true);
  assert.equal(ok.format, "json");
  assert.deepEqual(JSON.parse(ok.modelText).value, 42);

  const failing = defineTool({
    name: "boom",
    description: "fails",
    parameters: { type: "object" },
    handler: async () => {
      throw new Error("secret internal path /home/user/.ssh: boom");
    },
  });
  const failed = await executeTool(failing, {}, {}, limits);
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, "TOOL_EXECUTION_ERROR");
  assert.match(failed.error.message, /boom/);
});

test("executeTool: text results are truncated to maxToolResultBytes", async () => {
  const long = defineTool({
    name: "long_text",
    description: "returns a long string",
    parameters: { type: "object" },
    handler: async () => "y".repeat(200 * 1024),
  });
  const result = await executeTool(long, {}, {}, limits);
  assert.equal(result.ok, true);
  assert.ok(result.modelText.length <= limits.maxToolResultBytes + 32);
  assert.ok(result.modelText.includes("[truncated]"));
});

test("executeTool: char and byte limits apply independently and keep UTF-8 valid (B10)", async () => {
  const multibyte = defineTool({
    name: "multibyte",
    description: "returns multibyte text",
    parameters: { type: "object" },
    handler: async () => "ñ".repeat(100_000),
  });
  const result = await executeTool(multibyte, {}, {}, { maxToolResultChars: 1000, maxToolResultBytes: 1500 });
  assert.equal(result.ok, true);
  assert.equal(result.truncated, true);
  assert.ok(result.modelText.length <= 1000, `chars=${result.modelText.length}`);
  assert.ok(Buffer.byteLength(result.modelText, "utf8") <= 1500, `bytes=${Buffer.byteLength(result.modelText, "utf8")}`);
  assert.ok(!result.modelText.includes("\uFFFD"), "el recorte por bytes no debe romper caracteres");
});

test("ask_user: raises the control-flow signal, never calls out", async () => {
  const tool = createAskUserTool();
  assert.equal(tool.name, ASK_USER_TOOL_NAME);
  await assert.rejects(
    () => executeTool(tool, { text: "¿Qué ciudad?" }, {}, limits),
    (error) => error instanceof AskUserSignal && error.args.text === "¿Qué ciudad?",
  );
});
