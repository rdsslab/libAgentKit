/**
 * Formularios estructurados para preguntas al usuario (issue #31): el
 * contrato auto-descriptivo que cualquier GUI puede renderizar (pregunta +
 * campos tipados + opciones con ids estables) y la respuesta estructurada
 * validada contra el snapshot del formulario pendiente.
 *
 * Módulo puro (sin sesión/provider): la normalización, la validación y el
 * renderizado son deterministas. Las cotas son constantes congeladas
 * (filosofía del kit: las cotas son consecuencia del contrato, no knobs).
 *
 * Forma de un campo normalizado:
 *   { id: "f1", type: "single_select", label: "¿De qué ciudad?",
 *     required: true, options: [{ id: "o1", label: "Quito" }],
 *     description?: "…", constraints?: { … } }
 *
 * Los ids (`f1..fN`, `o1..oM`) los asigna el kit EN ORDEN — el modelo no
 * inventa ids y el host responde con esos mismos ids.
 */

export const FIELD_TYPES = Object.freeze(["single_select", "multi_select", "text", "number", "boolean"]);

export const FORM_BOUNDS = Object.freeze({
  maxFields: 8,
  maxOptionsPerField: 10,
  minSelectOptions: 2,
  maxLabelChars: 200,
  maxDescriptionChars: 300,
  maxTotalChars: 4000,
  maxAnswerValueChars: 200,
});

const CONSTRAINT_KEYS = Object.freeze(["minLength", "maxLength", "min", "max", "pattern", "maxSelect"]);
/** Qué constraint aplica a cada tipo de campo (una constraint mal aplicada es error del modelo). */
const CONSTRAINT_BY_TYPE = Object.freeze({
  text: ["minLength", "maxLength", "pattern"],
  number: ["min", "max"],
  multi_select: ["maxSelect"],
  single_select: [],
  boolean: [],
});

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

const bound = (value, max) => {
  const text = String(value ?? "");
  return text.length > max ? `${text.slice(0, max)}…` : text;
};

/**
 * Normaliza los `questions` crudos del modelo/tool a campos de formulario con
 * ids asignados por el kit. NO lanza: lo malformado devuelve
 * { ok: false, errors } — mensajes legibles por el modelo (reintatable) en el
 * punto de levantamiento de la señal de ask_user.
 */
export function normalizeFormQuestions(raw) {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, errors: ["questions must be a non-empty array"] };
  }
  if (raw.length > FORM_BOUNDS.maxFields) {
    return { ok: false, errors: [`questions exceeds ${FORM_BOUNDS.maxFields} fields (${raw.length})`] };
  }
  const fields = [];
  const errors = [];
  for (let index = 0; index < raw.length; index += 1) {
    const question = raw[index];
    const fid = `f${index + 1}`;
    if (!isPlainObject(question)) {
      errors.push(`${fid}: question must be an object`);
      continue;
    }
    const type = question.type;
    if (!FIELD_TYPES.includes(type)) {
      errors.push(`${fid}: type must be one of ${FIELD_TYPES.join(", ")} (got ${bound(type, 40)})`);
      continue;
    }
    const label = typeof question.label === "string" ? question.label.trim() : "";
    if (!label) {
      errors.push(`${fid}: label is required`);
      continue;
    }
    if (label.length > FORM_BOUNDS.maxLabelChars) {
      errors.push(`${fid}: label exceeds ${FORM_BOUNDS.maxLabelChars} chars`);
      continue;
    }
    const field = { id: fid, type, label };
    if (question.description !== undefined && question.description !== null) {
      if (typeof question.description !== "string" || question.description.length > FORM_BOUNDS.maxDescriptionChars) {
        errors.push(`${fid}: description must be a string of at most ${FORM_BOUNDS.maxDescriptionChars} chars`);
        continue;
      }
      if (question.description.trim()) field.description = question.description.trim();
    }
    field.required = question.required === true;
    const isSelect = type === "single_select" || type === "multi_select";
    if (isSelect) {
      if (!Array.isArray(question.options) || question.options.length < FORM_BOUNDS.minSelectOptions) {
        errors.push(`${fid}: ${type} requires at least ${FORM_BOUNDS.minSelectOptions} options`);
        continue;
      }
      if (question.options.length > FORM_BOUNDS.maxOptionsPerField) {
        errors.push(`${fid}: options exceed ${FORM_BOUNDS.maxOptionsPerField}`);
        continue;
      }
      const options = [];
      let bad = false;
      for (let i = 0; i < question.options.length; i += 1) {
        const opt = question.options[i];
        if (!isPlainObject(opt) || typeof opt.label !== "string" || !opt.label.trim()) {
          errors.push(`${fid}: option ${i + 1} requires a label`);
          bad = true;
          break;
        }
        if (opt.label.length > FORM_BOUNDS.maxLabelChars) {
          errors.push(`${fid}: option ${i + 1} label exceeds ${FORM_BOUNDS.maxLabelChars} chars`);
          bad = true;
          break;
        }
        const option = { id: `o${i + 1}`, label: opt.label.trim() };
        if (typeof opt.description === "string" && opt.description.trim()) {
          if (opt.description.length > FORM_BOUNDS.maxDescriptionChars) {
            errors.push(`${fid}: option ${i + 1} description exceeds ${FORM_BOUNDS.maxDescriptionChars} chars`);
            bad = true;
            break;
          }
          option.description = opt.description.trim();
        }
        options.push(option);
      }
      if (bad) continue;
      field.options = options;
    } else if (question.options !== undefined) {
      errors.push(`${fid}: options are only allowed on single_select/multi_select`);
      continue;
    }
    if (question.constraints !== undefined && question.constraints !== null) {
      if (!isPlainObject(question.constraints)) {
        errors.push(`${fid}: constraints must be an object`);
        continue;
      }
      const allowed = CONSTRAINT_BY_TYPE[type];
      const keys = Object.keys(question.constraints);
      const unknown = keys.filter((k) => !CONSTRAINT_KEYS.includes(k));
      const misplaced = keys.filter((k) => CONSTRAINT_KEYS.includes(k) && !allowed.includes(k));
      if (unknown.length > 0) {
        errors.push(`${fid}: unknown constraints: ${unknown.map((k) => bound(k, 30)).join(", ")} (allowed: ${CONSTRAINT_KEYS.join(", ")})`);
        continue;
      }
      if (misplaced.length > 0) {
        errors.push(`${fid}: constraints ${misplaced.map((k) => bound(k, 30)).join(", ")} do not apply to ${type} (allowed: ${allowed.length > 0 ? allowed.join(", ") : "none"})`);
        continue;
      }
      if (!constraintsValid(type, question.constraints)) {
        errors.push(`${fid}: invalid constraint values for ${type} (minLength/maxLength/maxSelect: positive integers; min/max: numbers; pattern: valid regex string)`);
        continue;
      }
      field.constraints = { ...question.constraints };
    }
    fields.push(field);
  }
  if (errors.length > 0) return { ok: false, errors };
  if (JSON.stringify(fields).length > FORM_BOUNDS.maxTotalChars) {
    return { ok: false, errors: [`form payload exceeds ${FORM_BOUNDS.maxTotalChars} chars`] };
  }
  return { ok: true, fields };
}

function constraintsValid(type, constraints) {
  const positiveInt = (v) => Number.isInteger(v) && v > 0;
  if (type === "text") {
    if (constraints.minLength !== undefined && !positiveInt(constraints.minLength)) return false;
    if (constraints.maxLength !== undefined && !positiveInt(constraints.maxLength)) return false;
    if (constraints.pattern !== undefined) {
      if (typeof constraints.pattern !== "string" || constraints.pattern.length === 0) return false;
      try { new RegExp(constraints.pattern); } catch { return false; }
    }
    return true;
  }
  if (type === "number") {
    if (constraints.min !== undefined && typeof constraints.min !== "number") return false;
    if (constraints.max !== undefined && typeof constraints.max !== "number") return false;
    return true;
  }
  if (type === "multi_select") {
    if (constraints.maxSelect !== undefined && !positiveInt(constraints.maxSelect)) return false;
    return true;
  }
  return Object.keys(constraints).length === 0;
}

/** Valida el valor de UN campo contra su tipo/constraints. null si es válido. */
function checkFieldValue(field, value) {
  switch (field.type) {
    case "single_select": {
      if (typeof value !== "string") return "expected an option id (string)";
      if (!field.options.some((o) => o.id === value)) return `"${bound(value, 60)}" is not an option id`;
      return null;
    }
    case "multi_select": {
      if (!Array.isArray(value) || value.length === 0) return "expected a non-empty array of option ids";
      const ids = new Set(field.options.map((o) => o.id));
      for (const v of value) {
        if (typeof v !== "string" || !ids.has(v)) return `"${bound(v, 60)}" is not an option id`;
      }
      const maxSelect = field.constraints?.maxSelect;
      if (Number.isInteger(maxSelect) && value.length > maxSelect) return `exceeds maxSelect (${maxSelect})`;
      return null;
    }
    case "text": {
      if (typeof value !== "string") return "expected a string";
      const c = field.constraints ?? {};
      if (Number.isInteger(c.minLength) && value.length < c.minLength) return `shorter than minLength (${c.minLength})`;
      if (Number.isInteger(c.maxLength) && value.length > c.maxLength) return `longer than maxLength (${c.maxLength})`;
      if (typeof c.pattern === "string") {
        try {
          if (!new RegExp(c.pattern).test(value)) return "does not match the required pattern";
        } catch { /* el patrón se validó al normalizar el formulario */ }
      }
      return null;
    }
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value)) return "expected a finite number";
      const c = field.constraints ?? {};
      if (Number.isFinite(c.min) && value < c.min) return `below min (${c.min})`;
      if (Number.isFinite(c.max) && value > c.max) return `above max (${c.max})`;
      return null;
    }
    case "boolean":
      if (typeof value !== "boolean") return "expected a boolean";
      return null;
    default:
      return "unknown field type";
  }
}

/**
 * Valida `answers` contra el snapshot del formulario. Devuelve
 * { ok, errors, normalized } — normalized contiene solo los campos válidos
 * (para el renderizado tolerante tras agotar los reintentos).
 */
export function validateFormAnswers(fields, answers) {
  if (!Array.isArray(fields) || fields.length === 0) {
    return { ok: false, errors: ["the pending form has no fields"], normalized: {} };
  }
  if (!isPlainObject(answers)) {
    return { ok: false, errors: ["answers must be an object mapping field ids to values"], normalized: {} };
  }
  const errors = [];
  const normalized = {};
  const known = new Set(fields.map((f) => f.id));
  for (const key of Object.keys(answers)) {
    if (!known.has(key)) errors.push(`unknown field "${bound(key, 60)}"`);
  }
  for (const field of fields) {
    const value = answers[field.id];
    const absent = value === undefined || value === null || (typeof value === "string" && value.trim() === "");
    if (absent) {
      if (field.required) errors.push(`${field.id}: required field missing`);
      continue;
    }
    const check = checkFieldValue(field, value);
    if (check) errors.push(`${field.id}: ${check}`);
    else normalized[field.id] = value;
  }
  return { ok: errors.length === 0, errors, normalized };
}

/**
 * Render determinista del formulario (texto del bloque question v2, la ruta de
 * degradación de un GUI que solo sepa texto): opciones numeradas completas.
 * Andamiaje en inglés (política #16); los labels viajan en su idioma.
 *
 * NO se commitea al historial del modelo (issue #37): para eso está
 * `renderFormCommit`, que escribe texto natural. Commitear esta serialización
 * máquina hace que los modelos la parodiedquen como respuesta en vez de llamar
 * la tool. El host renderiza el formulario desde el bloque (text + fields).
 */
export function renderForm(fields) {
  if (!Array.isArray(fields) || fields.length === 0) return "[Form — no fields]";
  const lines = [`[Form — ${fields.length} question${fields.length === 1 ? "" : "s"}]`];
  for (const field of fields) {
    const kind = field.required ? "required" : "optional";
    const description = field.description ? ` — ${field.description}` : "";
    lines.push(`${field.id} [${field.type}, ${kind}]: ${field.label}${description}`);
    for (const option of field.options ?? []) {
      const optionDescription = option.description ? ` — ${option.description}` : "";
      lines.push(`  ${option.id}: ${option.label}${optionDescription}`);
    }
  }
  return lines.join("\n");
}

/**
 * Issue #37: texto NATURAL commiteado al historial en los turnos ask_user con
 * formulario v2. El historial del modelo muestra QUÉ se preguntó (los labels)
 * sin la serialización máquina de `renderForm`, que los modelos parodiedquen
 * como respuesta en vez de llamar la tool (medido: nemotron-3-ultra-550b,
 * lotes 126-134, 2026-12-22/23). La serialización completa sigue yendo al host
 * por el bloque question (text + fields). Andamiaje en inglés (política #16);
 * los labels viajan en su idioma, acotados.
 */
export function renderFormCommit(fields) {
  if (!Array.isArray(fields) || fields.length === 0) return "Asked the user a form.";
  const labels = fields
    .map((field) => bound(field.label ?? "", 80))
    .filter((label) => label.length > 0);
  const count = fields.length;
  const list = labels.length > 0 ? `: ${labels.join("; ")}` : "";
  return `Asked the user a form with ${count} question${count === 1 ? "" : "s"}${list}`;
}

const MISSING_MARKER = "(sin responder)";
const INVALID_MARKER = "(no válida)";

/**
 * Render determinista de las respuestas para el turno del modelo
 * (`[Form answers]`). Defensivo: campos opcionales ausentes se omiten; un
 * requerido ausente o inválido (camino tolerante) marca su puesto — el modelo
 * ve exactamente lo que el usuario contestó, nada más.
 */
export function renderFormAnswers(fields, answers) {
  const lines = ["[Form answers]"];
  for (const field of Array.isArray(fields) ? fields : []) {
    const value = isPlainObject(answers) ? answers[field.id] : undefined;
    const absent = value === undefined || value === null || (typeof value === "string" && value.trim() === "");
    if (absent) {
      if (field.required) lines.push(`${field.id} (${field.label}): ${MISSING_MARKER}`);
      continue;
    }
    const check = checkFieldValue(field, value);
    if (check) {
      lines.push(`${field.id} (${field.label}): ${INVALID_MARKER}`);
      continue;
    }
    lines.push(`${field.id} (${field.label}): ${renderAnswerValue(field, value)}`);
  }
  return lines.join("\n");
}

function renderAnswerValue(field, value) {
  const cap = (text) => bound(text, FORM_BOUNDS.maxAnswerValueChars);
  switch (field.type) {
    case "single_select": {
      const option = field.options.find((o) => o.id === value);
      return cap(option ? option.label : value);
    }
    case "multi_select": {
      const labels = value.map((v) => field.options.find((o) => o.id === v)?.label ?? v);
      return cap(labels.join(", "));
    }
    case "boolean":
      return value ? "yes" : "no";
    case "number":
      return String(value);
    default:
      return cap(String(value));
  }
}

const FIELD_KEYS = new Set(["id", "type", "label", "description", "required", "options", "constraints"]);
const OPTION_KEYS = new Set(["id", "label", "description"]);

/**
 * Valida la forma v2 de un bloque question (contract: validateBlock). Estricto
 * como el resto del envelope: claves desconocidas o campos mal tipados son
 * TypeError. Los ids DEBEN venir ya asignados (f1..fN / o1..oM) — el bloque
 * es dato serializado, no entrada del modelo.
 */
export function validateFormFieldsShape(fields) {
  if (!Array.isArray(fields) || fields.length === 0 || fields.length > FORM_BOUNDS.maxFields) {
    throw new TypeError(`question.fields must be an array of 1..${FORM_BOUNDS.maxFields} fields`);
  }
  for (const field of fields) {
    if (!isPlainObject(field)) throw new TypeError("question.fields entries must be objects");
    for (const key of Object.keys(field)) {
      if (!FIELD_KEYS.has(key)) throw new TypeError(`question.fields entry has unknown key "${key}"`);
    }
    if (typeof field.id !== "string" || field.id.length === 0) throw new TypeError("question.fields entries require a non-empty id");
    if (!FIELD_TYPES.includes(field.type)) throw new TypeError(`field ${field.id}: type must be one of ${FIELD_TYPES.join(", ")}`);
    if (typeof field.label !== "string" || field.label.length === 0) throw new TypeError(`field ${field.id}: label must be a non-empty string`);
    if (field.description !== undefined && typeof field.description !== "string") throw new TypeError(`field ${field.id}: description must be a string`);
    if (field.required !== undefined && typeof field.required !== "boolean") throw new TypeError(`field ${field.id}: required must be a boolean`);
    const isSelect = field.type === "single_select" || field.type === "multi_select";
    if (isSelect) {
      if (!Array.isArray(field.options) || field.options.length < FORM_BOUNDS.minSelectOptions || field.options.length > FORM_BOUNDS.maxOptionsPerField) {
        throw new TypeError(`field ${field.id}: ${field.type} requires ${FORM_BOUNDS.minSelectOptions}..${FORM_BOUNDS.maxOptionsPerField} options`);
      }
      for (const option of field.options) {
        if (!isPlainObject(option)) throw new TypeError(`field ${field.id}: options must be objects`);
        for (const key of Object.keys(option)) {
          if (!OPTION_KEYS.has(key)) throw new TypeError(`field ${field.id}: option has unknown key "${key}"`);
        }
        if (typeof option.id !== "string" || option.id.length === 0) throw new TypeError(`field ${field.id}: options require a non-empty id`);
        if (typeof option.label !== "string" || option.label.length === 0) throw new TypeError(`field ${field.id}: options require a non-empty label`);
      }
    } else if (field.options !== undefined) {
      throw new TypeError(`field ${field.id}: options are only allowed on single_select/multi_select`);
    }
    if (field.constraints !== undefined) {
      if (!isPlainObject(field.constraints)) throw new TypeError(`field ${field.id}: constraints must be an object`);
      for (const key of Object.keys(field.constraints)) {
        if (!CONSTRAINT_KEYS.includes(key)) throw new TypeError(`field ${field.id}: unknown constraint "${key}"`);
      }
    }
  }
}

/**
 * Chequeo ligero del snapshot de un formulario importado (estado de sesión):
 * no re-valida a fondo (los campos ya venían normalizados), pero un snapshot
 * corrupto no debe reventar el turno. Usado por parseSessionState.
 */
export function isValidFormSnapshot(form) {
  if (!isPlainObject(form)) return false;
  if (!Array.isArray(form.fields) || form.fields.length === 0) return false;
  return form.fields.every((field) => isPlainObject(field)
    && typeof field.id === "string"
    && FIELD_TYPES.includes(field.type)
    && typeof field.label === "string");
}
