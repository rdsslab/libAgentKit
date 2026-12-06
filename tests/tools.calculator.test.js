import test from "node:test";
import assert from "node:assert/strict";

import { createCalculatorTool, evaluateExpression, runProgram, formatValue } from "../tools/calculator/index.js";
import { createToolRegistry, executeTool, validateToolArguments } from "../src/core/tools.js";
import { resolveLimits } from "../src/core/limits.js";

const limits = resolveLimits({});
const calculator = createCalculatorTool();

test("calculator: exact rational arithmetic, no floating point drift", async () => {
  const { text } = evaluateExpression("1/3 + 1/6");
  assert.equal(text, "1/2 (0.5)");
  const { text: decimal } = evaluateExpression("0.1 + 0.2");
  assert.equal(decimal, "3/10 (0.3)");
});

test("calculator: linear equations with verification", async () => {
  const { text } = evaluateExpression("3*x + 2 = 11");
  assert.equal(text, "3");
  const { text: frac } = evaluateExpression("2*x = 5");
  assert.equal(frac, "5/2 (2.5)");
});

test("calculator: non-exact roots are marked approximate, not invented", () => {
  const { text } = evaluateExpression("sqrt(2)");
  assert.match(text, /^≈ /);
  assert.match(text, /\(approximate\)/);
  const { text: exact } = evaluateExpression("sqrt(144)");
  assert.equal(exact, "12");
});

test("calculator: bounded against bombs", () => {
  assert.throws(() => evaluateExpression("2^65"), /exponent too large/);
  assert.throws(() => evaluateExpression("9^9^9"), /Error/); // rejected at parse or bound
  assert.throws(() => evaluateExpression("hello world"), /variable not allowed/);
  assert.throws(() => evaluateExpression("x".repeat(400)), /Error/); // rejected, never evaluated
});

test("calculator: whitelisted program ops only", () => {
  const result = runProgram([
    { op: "const", name: "base", value: "10" },
    { op: "mul", args: ["base", "3"], name: "thirty" },
    { op: "result", args: ["thirty"] },
  ]);
  assert.equal(formatValue(result), "30");
  assert.throws(() => runProgram([{ op: "eval", args: ["1+1"] }]), /not allowed/);
});

test("calculator tool: json output with a real value; expression errors return to the model", async () => {
  const registry = createToolRegistry([calculator]);
  const valid = await executeTool(registry.get("calculator"), { expression: "7*6" }, {}, limits);
  assert.equal(valid.ok, true);
  const parsed = JSON.parse(valid.modelText);
  assert.equal(parsed.result, "42");
  assert.ok(parsed.note.length > 0);

  // Expression errors are the tool's structured RESULT (the model can retry);
  // schema violations are the registry/loop's rejection before any handler runs.
  const invalid = await executeTool(registry.get("calculator"), { expression: "2 + " }, {}, limits);
  assert.equal(invalid.ok, true);
  assert.match(JSON.parse(invalid.modelText).error, /incomplete|unexpected/);
  const badSchema = validateToolArguments(calculator, { expr: "2+2" }, limits);
  assert.equal(badSchema.ok, false);
  assert.equal(badSchema.error.code, "TOOL_SCHEMA_INVALID");
});
