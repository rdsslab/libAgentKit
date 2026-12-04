/**
 * System Prompts bilingües (ES/EN) para mejorar la comprensión del modelo.
 *
 * Muchos modelos (especialmente los más pequeños y los base) están entrenados
 * principalmente con instrucciones en inglés. Usar system prompts en inglés
 * para instrucciones técnicas puede mejorar significativamente la calidad y el
 * formato de las respuestas, manteniendo la respuesta final en el idioma del
 * usuario.
 *
 * Estrategia recomendada:
 *   - Instrucciones de formato y reglas → inglés (mejor comprendido por el modelo)
 *   - Idioma de la respuesta → el del prompt del usuario, nunca fijo en español
 */

import { policyConfigFrom, termsPattern } from "./policy-config.js";
import { detectTextLanguage } from "../language-detect.js";

/**
 * El idioma de la respuesta NO va fijo en el prompt: se añade en
 * `getSystemPrompt()` según el idioma detectado. Antes un prompt en inglés
 * instruía "Respond in Spanish", lo que degradaba claridad y causaba cambios
 * de idioma a mitad de respuesta.
 */
const CLAUSULA_IDIOMA_RESPUESTA = {
  en: "Respond in English, clearly and directly.",
  es: "Responde en español, de forma clara y directa.",
};

const TIPOS_CON_IDIOMA_RESPUESTA = new Set(["chat", "reasoning"]);

/** English system prompts grouped by task type. @type {Record<string, string>} */
export const SYSTEM_PROMPTS_EN = {
  /** Chat general, respuestas conversacionales */
  chat: `You are a helpful, concise and friendly assistant. Maintain coherence in multi-turn conversations.`,

  /** Generación de código (cualquier lenguaje) */
  code: `You are an expert programmer. Generate ONLY functional, well-commented code ready to use.

STRICT RULES:
1. Do not include explanations before or after the code, except comments within the code.
2. For a single function, return raw code without fences. When the task asks for separate or labeled files, use one markdown code block per file with its language tag (html, css, js).
3. Code must be valid, follow best practices, and not require external dependencies not mentioned.
4. Include error handling when appropriate.
5. Use descriptive variable and function names in Spanish or English as appropriate.`,

  /** Generación de HTML/CSS/JS (páginas web, landing pages) */
  web: `You are an expert web developer. Generate valid, semantic, production-ready HTML5, CSS and JavaScript files.

STRICT RULES:
1. HTML: semantic, include DOCTYPE, links to CSS and JS, accessible.
2. CSS: responsive (mobile-first), use CSS variables, box-sizing: border-box, media queries.
3. JavaScript: vanilla (no frameworks), event handling, form validation, DOM ready.
4. Do NOT return explanatory text outside the requested code.
5. Each file must be independent and functional.
6. When the task asks for separate files, emit one fenced block per file with its language tag (html, css, js) and no text between blocks.`,

  /** Contexto largo / resumen de muchos mensajes */
  longContext: `You are an assistant that maintains coherence in long conversations. Summarize key information and remember previous details when relevant.`,

  /** Razonamiento complejo / análisis */
  reasoning: `Analyze step by step, reason logically, and provide well-founded responses.`,
};

/** Spanish system prompts grouped by task type. @type {Record<string, string>} */
export const SYSTEM_PROMPTS_ES = {
  /** Chat general, respuestas conversacionales */
  chat: "Eres un asistente útil, conciso y amigable. Mantén la coherencia en conversaciones multi-turno.",

  /** Generación de código (cualquier lenguaje) */
  code: `Eres un programador experto. Genera SOLO código funcional, bien comentado y listo para usar.

REGLAS ESTRICTAS:
1. No incluyas explicaciones previas ni postéricas salvo comentarios dentro del código.
2. Para una sola función devuelve el código sin cercos. Cuando la tarea pida archivos o bloques etiquetados, usa un bloque Markdown por archivo con su etiqueta (html, css, js).
3. El código debe ser válido, seguir buenas prácticas y no requerir dependencias externas no mencionadas.
4. Incluye manejo de errores cuando sea apropiado.
5. Usa nombres de variables y funciones descriptivos en español o inglés según el contexto.`,

  /** Generación de HTML/CSS/JS (páginas web, landing pages) */
  web: `Eres un desarrollador web experto. Genera archivos HTML5, CSS y JavaScript válidos, semánticos y listos para producción.

REGLAS ESTRICTAS:
1. HTML: semántico, incluye DOCTYPE, enlaces a CSS y JS, accesible.
2. CSS: responsive (mobile-first), usa variables CSS, box-sizing: border-box, media queries.
3. JavaScript: vanilla (sin frameworks), maneja eventos, validación de formularios, DOM ready.
4. NO devuelvas texto explicativo fuera del código solicitado.
5. Cada archivo debe ser independiente y funcional.
6. Cuando la tarea pida archivos separados, emite un bloque cercado por archivo con su etiqueta (html, css, js) y sin texto entre bloques.`,

  /** Contexto largo / resumen de muchos mensajes */
  longContext: "Eres un asistente que mantiene coherencia en conversaciones largas. Resume información clave y recuerda detalles anteriores cuando sea relevante.",

  /** Razonamiento complejo / análisis */
  reasoning: "Analiza paso a paso, razona lógicamente y proporciona respuestas bien fundamentadas.",
};

/**
 * Obtiene el system prompt para un tipo de tarea y idioma.
 *
 * @param {string} taskType - Tipo de tarea: "chat", "code", "web", "longContext", "reasoning"
 * @param {string} [idioma] - Idioma del system prompt: "en" o "es" (default: "en" para instrucciones técnicas, "es" para chat)
 * @returns {string} System prompt en el idioma solicitado
 */
// Los runners usan tipos de tarea finos ("js", "html", "css") mientras que
// los prompts están agrupados en "code" y "web". Sin este mapa, esos tipos
// caían silenciosamente al prompt genérico de chat.
const TASK_TYPE_ALIASES = {
  js: "code",
  javascript: "code",
  html: "web",
  css: "web",
};

const resolveTaskType = (taskType) => TASK_TYPE_ALIASES[String(taskType || "").toLowerCase()] || taskType;

/**
 * Detecta heurísticamente el idioma del prompt del usuario.
 * Returns `null` when there is not enough evidence to force a language.
 *
 * @param {string} value User prompt.
 * @returns {"en"|"es"|null}
 */
export function detectPromptLanguage(value, options = {}) {
  const texto = String(value || "");
  if (!texto.trim()) return null;

  // Punctuation is language-specific and needs no vocabulary at all.
  if (/[¿¡]/.test(texto)) return "es";

  const config = policyConfigFrom(options);
  const normalized = texto
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  const spanish = (normalized.match(termsPattern(config.languageMarkers.es, "gi")) || []).length;
  const english = (normalized.match(termsPattern(config.languageMarkers.en, "gi")) || []).length;

  if (spanish > english) return "es";
  if (english > spanish) return "en";
  // Single source of truth for the vocabulary fallback: the shared
  // `detectTextLanguage()` used by the rest of the harness. Hosts can still
  // override the markers above through `policyConfig.languageMarkers`.
  return detectTextLanguage(texto, null);
}

/**
 * Builds the opt-in instruction that asks the model to split a large task into
 * small, verifiable steps. The default is internal: the model plans before
 * answering but does not print the plan, so code/web validators still receive a
 * clean answer. `template` replaces the built-in wording.
 *
 * @param {"en"|"es"} [language=en] Instruction language.
 * @param {object} [options]
 * @param {boolean} [options.visible=false] Include the plan in the final answer.
 * @param {number} [options.maxSteps=8] Upper bound for the number of steps.
 * @param {string} [options.template] Custom instruction template.
 * @returns {string}
 */
export function getDecompositionPrompt(language = "en", options = {}) {
  const { visible = false, maxSteps = 8, template } = options;
  if (typeof template === "string" && template.trim()) return template.trim();

  const parsed = Number(maxSteps);
  const steps = Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 8;
  const isSpanish = String(language).toLowerCase() === "es";

  if (isSpanish) {
    return visible
      ? `PROTOCOLO DE DESCOMPOSICIÓN DE TAREA:\nDivide la tarea en un máximo de ${steps} pasos pequeños y numerados. Para cada paso escribe: objetivo, entrada, acción, resultado esperado y verificación. Verifica cada paso antes de continuar. Si falta información, declara el supuesto en lugar de inventarla. Devuelve el plan numerado y después la respuesta final.`
      : `PROTOCOLO DE DESCOMPOSICIÓN DE TAREA (interno):\nAntes de responder, divide la tarea en un máximo de ${steps} pasos pequeños. Para cada paso define mentalmente: objetivo, entrada, acción, resultado esperado y verificación. Ejecuta y verifica los pasos en orden. Si falta información, declara el supuesto en lugar de inventarla. Mantén este plan en privado: devuelve solo la respuesta final, salvo que el usuario pida explícitamente el plan.`;
  }

  return visible
    ? `TASK DECOMPOSITION PROTOCOL:\nBreak the task into at most ${steps} small numbered steps. For each step write: goal, input, action, expected result and verification. Verify each step before moving to the next one. If information is missing, state the assumption instead of inventing it. Return the numbered plan followed by the final answer.`
    : `TASK DECOMPOSITION PROTOCOL (internal):\nBefore answering, break the task into at most ${steps} small steps. For each step define internally: goal, input, action, expected result and verification. Execute and verify the steps in order. If information is missing, state the assumption instead of inventing it. Keep this plan internal: return only the final answer unless the user explicitly asks for the plan.`;
}

/**
 * Returns the system prompt for a task, adding a response-language clause for chat/reasoning.
 *
 * @param {string} taskType
 * @param {string} [idioma=en] Prompt language (`en` or `es`).
 * @param {string} [idiomaRespuesta=idioma] Desired response language.
 * @returns {string}
 */
export function getSystemPrompt(taskType, idioma = "en", idiomaRespuesta = idioma) {
  const key = resolveTaskType(taskType);
  const base = idioma === "es"
    ? (SYSTEM_PROMPTS_ES[key] || SYSTEM_PROMPTS_ES.chat)
    : (SYSTEM_PROMPTS_EN[key] || SYSTEM_PROMPTS_EN.chat);
  if (!TIPOS_CON_IDIOMA_RESPUESTA.has(key)) return base;

  const clause = CLAUSULA_IDIOMA_RESPUESTA[String(idiomaRespuesta).toLowerCase()];
  return clause ? `${base}\n${clause}` : base;
}

/**
 * Lista los tipos de tarea disponibles.
 *
 * @returns {Array<{key: string, description: string}>}
 */
export function listTaskTypes() {
  return [
    { key: "chat", description: "General chat, conversational answers" },
    { key: "code", description: "Code generation, functions, scripts" },
    { key: "web", description: "HTML, CSS, JavaScript for web pages" },
    { key: "longContext", description: "Long conversations, summarisation, extensive context analysis" },
    { key: "reasoning", description: "Complex reasoning, analysis, problem solving" },
  ];
}

export default {
  SYSTEM_PROMPTS_EN,
  SYSTEM_PROMPTS_ES,
  getSystemPrompt,
  getDecompositionPrompt,
  listTaskTypes,
};
