/**
 * Built-in clarification tool (D-03): the model asks through a real tool call,
 * so detection is structural, never lexical. Its handler never calls out —
 * it raises a control-flow signal the loop converts into `needs_input` with a
 * question block. The host can disable it entirely (agent option
 * `clarification: false`).
 *
 * Issue #31 (formularios): con `createAskUserTool({ form: true })` el menú
 * gana el parámetro `questions` (formulario tipado: selección única/múltiple,
 * texto, número, booleano). Opt-in a propósito: la opción de agent
 * `askUserForm` lo activa — sin la flag el menú queda byte-idéntico al
 * histórico (precedente H8: los menús complejos rompen a los modelos ≤2B).
 * La validación de la forma vive en raiseAskUser (punto de levantamiento de
 * la señal): lo malformado es un error legible por el modelo, reintatable.
 */

import { defineTool, AskUserSignal, raiseAskUser } from "./tools.js";
import { FIELD_TYPES, FORM_BOUNDS } from "./forms.js";

export const ASK_USER_TOOL_NAME = "ask_user";

/**
 * Control-flow signal: ends the turn with status needs_input.
 * Vive en `tools.js` (lo necesita la ejecución de tools) y se reexporta aquí
 * para no romper quien la importaba de este módulo.
 */
export { AskUserSignal };

const V1_TEXT = { type: "string", minLength: 1, maxLength: 2000, description: "The question for the user." };
const V1_OPTIONS = {
  type: "array",
  items: { type: "string", maxLength: 200 },
  maxItems: 10,
  description: "Optional short answer options. The user may still answer in free text.",
};

const QUESTIONS_SCHEMA = {
  type: "array",
  minItems: 1,
  maxItems: FORM_BOUNDS.maxFields,
  description: "Structured form (alternative to text): one or more questions. The UI renders each with its controls; answers come back structured. Types: single_select/multi_select need options [{label, description?}]; text/number/boolean take none.",
  items: {
    type: "object",
    properties: {
      type: { type: "string", enum: [...FIELD_TYPES] },
      label: { type: "string", minLength: 1, maxLength: FORM_BOUNDS.maxLabelChars, description: "The question for this field." },
      description: { type: "string", maxLength: FORM_BOUNDS.maxDescriptionChars, description: "Optional help text shown under the label." },
      required: { type: "boolean", description: "Whether the user must answer this field (default false)." },
      options: {
        type: "array",
        minItems: FORM_BOUNDS.minSelectOptions,
        maxItems: FORM_BOUNDS.maxOptionsPerField,
        items: {
          type: "object",
          properties: {
            label: { type: "string", minLength: 1, maxLength: FORM_BOUNDS.maxLabelChars },
            description: { type: "string", maxLength: FORM_BOUNDS.maxDescriptionChars },
          },
          required: ["label"],
          additionalProperties: false,
        },
      },
      constraints: {
        type: "object",
        description: "Optional validation: text → minLength/maxLength/pattern; number → min/max; multi_select → maxSelect.",
        properties: {
          minLength: { type: "integer", minimum: 1 },
          maxLength: { type: "integer", minimum: 1 },
          min: { type: "number" },
          max: { type: "number" },
          pattern: { type: "string" },
          maxSelect: { type: "integer", minimum: 1 },
        },
        additionalProperties: false,
      },
    },
    required: ["type", "label"],
    additionalProperties: false,
  },
};

export function createAskUserTool({ form = false } = {}) {
  return defineTool({
    name: ASK_USER_TOOL_NAME,
    description: form
      ? "Ask the user a clarifying question. Use it when information required to answer is missing instead of guessing. Use `text` for a single question, or `questions` for a structured form (several questions with selectable options) — the user interface renders it and the answers come back structured."
      : "Ask the user a clarifying question. Use it when information required to answer is missing instead of guessing.",
    parameters: form
      ? {
          type: "object",
          properties: {
            text: V1_TEXT,
            options: V1_OPTIONS,
            questions: QUESTIONS_SCHEMA,
          },
          additionalProperties: false,
        }
      : {
          type: "object",
          properties: { text: V1_TEXT, options: V1_OPTIONS },
          required: ["text"],
          additionalProperties: false,
        },
    output: "text",
    idempotent: true,
    // Deliberately NOT readOnly: any batch containing it runs sequentially, so
    // its control-flow semantics (end the turn as needs_input) stay exact.
    annotations: { readOnly: false, destructive: false, openWorld: false },
    // raiseAskUser valida la forma (questions → campos normalizados con ids
    // del kit) y SIEMPRE lanza: o la señal de pausa, o un Error legible por
    // el modelo que puede corregir y reintentar.
    handler: (args) => {
      raiseAskUser(args);
    },
  });
}
