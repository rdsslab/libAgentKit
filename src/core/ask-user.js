/**
 * Built-in clarification tool (D-03): the model asks through a real tool call,
 * so detection is structural, never lexical. Its handler never calls out —
 * it raises a control-flow signal the loop converts into `needs_input` with a
 * question block. The host can disable it entirely (agent option
 * `clarification: false`).
 */

import { defineTool, AskUserSignal } from "./tools.js";

export const ASK_USER_TOOL_NAME = "ask_user";

/**
 * Control-flow signal: ends the turn with status needs_input.
 * Vive en `tools.js` (lo necesita la ejecución de tools) y se reexporta aquí
 * para no romper quien la importaba de este módulo.
 */
export { AskUserSignal };

export function createAskUserTool() {
  return defineTool({
    name: ASK_USER_TOOL_NAME,
    description:
      "Ask the user a clarifying question. Use it when information required to answer is missing instead of guessing.",
    parameters: {
      type: "object",
      properties: {
        text: { type: "string", minLength: 1, maxLength: 2000, description: "The question for the user." },
        options: {
          type: "array",
          items: { type: "string", maxLength: 200 },
          maxItems: 10,
          description: "Optional short answer options. The user may still answer in free text.",
        },
      },
      required: ["text"],
      additionalProperties: false,
    },
    output: "text",
    idempotent: true,
    // Deliberately NOT readOnly: any batch containing it runs sequentially, so
    // its control-flow semantics (end the turn as needs_input) stay exact.
    annotations: { readOnly: false, destructive: false, openWorld: false },
    handler: (args) => {
      throw new AskUserSignal(args);
    },
  });
}
