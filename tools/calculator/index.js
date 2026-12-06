/**
 * `calculator` tool (production-optional, outside the core).
 *
 * Exact arithmetic via tools/calculator/engine.js. The MODEL decides when to
 * call it (v2 §4) — nothing intercepts prose. Output is structured JSON
 * (`output: "json"`): a real json block reaches the consumer, and the model
 * receives the exact text. The tool is idempotent: host policy may retry it.
 */

import { defineTool } from "../../src/core/tools.js";
import { evaluateExpression, runProgram, formatValue } from "./engine.js";

export const CALCULATOR_TOOL_NAME = "calculator";

export const CALCULATOR_TOOL_PARAMETERS = {
  type: "object",
  properties: {
    expression: {
      type: "string",
      maxLength: 300,
      description:
        "Arithmetic expression with + - * / % ^, parentheses, sqrt(), abs(). " +
        "Use '=' for a linear equation in x (e.g. '3*x + 2 = 11'). Exact rational arithmetic.",
    },
    program: {
      type: "array",
      description: "Alternative to expression: bounded step list with ops const/add/sub/mul/div/pow/sqrt/abs/neg/mod/result.",
      maxItems: 32,
    },
    explain: { type: "boolean", description: "Include exact step-by-step derivation." },
  },
  additionalProperties: false,
};

/**
 * @param {object} [options]
 * @param {string} [options.name] tool name override
 * @returns {object} frozen tool definition (see src/core/tools.js)
 */
export function createCalculatorTool({ name = CALCULATOR_TOOL_NAME } = {}) {
  return defineTool({
    name,
    description:
      "Evaluate arithmetic exactly with rational (BigInt) arithmetic: no floating point errors. " +
      "Use it for any calculation instead of computing in your head.",
    parameters: CALCULATOR_TOOL_PARAMETERS,
    output: "json",
    idempotent: true,
    annotations: { readOnly: true, destructive: false, openWorld: false },
    resource: (args) => String(args?.expression ?? "program"),
    handler: async (args) => {
      // Expression-level errors return as a structured payload so the MODEL
      // can read the reason and retry with a corrected expression (the
      // runCalculateTool pattern from libAgentKit v0.8.3).
      try {
        if (Array.isArray(args.program)) {
          const result = runProgram(args.program);
          return { result: formatValue(result), note: "Computed exactly by the calculator tool. Report it as is; do not recompute." };
        }
        if (typeof args.expression !== "string" || args.expression.length === 0) {
          return { error: "provide `expression` (or a `program`)" };
        }
        const { text, steps } = evaluateExpression(args.expression, { explain: args.explain === true });
        const payload = {
          result: text,
          note: "Computed exactly by the calculator tool. Report it as is; do not recompute.",
        };
        if (steps && steps.length > 0) payload.steps = steps;
        return payload;
      } catch (error) {
        return { error: String(error?.message ?? "evaluation failed").slice(0, 200) };
      }
    },
  });
}

export { evaluateExpression, runProgram, formatValue } from "./engine.js";
