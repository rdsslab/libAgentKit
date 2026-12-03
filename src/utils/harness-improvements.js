/**
 * Harness Improvements - Funciones mejoradas para askAgent.
 *
 * Combina task-enhancer (system prompts + few-shot) y output-validator
 * (validación + auto-corrección) para ayudar al modelo a entregar mejores respuestas.
 *
 * Uso:
 *   import { enhancedAskAgent } from "./src/utils/harness-improvements.js";
 *   const resultado = await enhancedAskAgent({
 *     provider: { provider: "ollama", model: "qwen2.5-coder:3b", baseUrl: "..." },
 *     messages: [{ role: "user", content: "Escribe una función JS..." }],
 *     taskType: "code",
 *     lenguaje: "javascript",
 *     autoCorrect: true,       // Reintentar si hay problemas
 *     maxCorrectionAttempts: 2, // Máximo de intentos de corrección
 *   });
 */

import { askAgent } from "../agent.js";
import { enriquecerMensajes, addSystemInstruction } from "./task-enhancer.js";
import {
  generarPromptCorreccion,
  necesitaCorreccion,
} from "./output-validator.js";
import { extractCodeBlock, extractCodeBlocks, detectRefusal } from "./response-cleaner.js";
import { validateSyntax } from "./syntax-validator.js";
import { createCacheKey } from "./response-cache.js";
import { detectPromptLanguage, getDecompositionPrompt } from "./system-prompts-en.js";
import { detectIntent, createIntentRouter } from "./intent-router.js";
import { resolveValidators, registerValidator, VALIDATOR_PRESETS } from "./validator-registry.js";
import { validateSelfContainedWeb } from "./web-self-contained.js";
import { resolveWebStrategy } from "./runtime-profile.js";
import {
  shouldContinueWeb,
  continueWebAnswer,
  mergeContinuationUsage,
} from "./response-continuation.js";

function ultimoTextoUsuario(mensajes = []) {
  for (let index = mensajes.length - 1; index >= 0; index -= 1) {
    const mensaje = mensajes[index];
    if (mensaje?.role !== "user") continue;
    if (typeof mensaje.content === "string") return mensaje.content;
    if (Array.isArray(mensaje.content)) {
      return mensaje.content
        .filter((parte) => typeof parte === "string" || parte?.type === "text")
        .map((parte) => (typeof parte === "string" ? parte : parte.text || ""))
        .join("\n");
    }
  }
  return "";
}

/**
 * Los reintentos reconstruyen el turno sin mensajes `tool` (el proveedor no
 * acepta tool_results huérfanos), pero conservan un resumen compacto de lo que
 * ya se ejecutó para que el modelo no pierda el contexto ni repita la tool.
 */
function resumirContextoHerramientas(diagnosticos = {}, maxChars = 2400) {
  const lineas = [];
  for (const execution of diagnosticos.toolExecutions || []) {
    if (execution?.isError) continue;
    const nombre = execution.toolName || execution.toolAlias || "tool";
    const resultado = execution.textResult
      || (execution.rawResult ? JSON.stringify(execution.rawResult) : "");
    if (resultado) lineas.push(`TOOL ${nombre}: ${String(resultado).slice(0, 900)}`);
  }
  for (const resultado of diagnosticos.webResults || []) {
    const titulo = resultado?.title || "";
    const url = resultado?.url || "";
    const texto = resultado?.snippet || resultado?.content || "";
    if (titulo || url || texto) {
      lineas.push(`WEB: ${[titulo, url, String(texto).slice(0, 400)].filter(Boolean).join(" — ")}`);
    }
  }
  return lineas.join("\n").slice(0, maxChars);
}

/** Los reintentos deben reconstruir el turno sin mensajes de herramientas. */
function construirMensajesRetry(mensajes = [], promptCorreccion, contextoHerramientas = "") {
  const base = mensajes
    .filter((m) => m.role === 'system' || m.role === 'user')
    .map((m) => ({ role: m.role, content: m.content }));
  const contenido = contextoHerramientas
    ? `${promptCorreccion}\n\nALREADY-EXECUTED TOOL CONTEXT (do not call them again):\n${contextoHerramientas}`
    : promptCorreccion;
  return [...base, { role: 'user', content: contenido }];
}

function primerosProblemasFuncionales(comportamiento = {}) {
  const detalles = (Array.isArray(comportamiento.casos) ? comportamiento.casos : [])
    .filter((caso) => caso?.passed === false)
    .slice(0, 3)
    .map((caso) => `functional case "${caso.name}" failed${caso.detail ? `: ${caso.detail}` : ""}`);
  const problemas = Array.isArray(comportamiento.problemas)
    ? comportamiento.problemas.slice(0, 3)
    : [];
  if (comportamiento.ok === false && detalles.length === 0 && problemas.length === 0) {
    detalles.push("functional validation failed");
  }
  return [...detalles, ...problemas];
}

function temperaturaParaRetry(provider) {
  const valor = Number(provider?.temperature);
  if (Number.isFinite(valor)) return Math.max(0, valor * 0.5);
  return 0.35;
}

function maxTokensDe(provider) {
  const valor = Number(provider?.maxTokens ?? provider?.max_tokens);
  return Number.isFinite(valor) && valor > 0 ? valor : null;
}

function resolveMaxSteps(maxSteps = 8) {
  const parsed = Number(maxSteps);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 8;
}

/** Resolves the built-in or caller-supplied step-decomposition instruction. */
function resolveStepTemplate({ stepTemplate, language, taskType, showSteps, maxSteps }) {
  const context = { language, taskType, showSteps, maxSteps };
  if (typeof stepTemplate === "function") {
    const custom = stepTemplate(context);
    return typeof custom === "string" ? custom.trim() : "";
  }
  return getDecompositionPrompt(language, {
    visible: showSteps,
    maxSteps,
    template: typeof stepTemplate === "string" ? stepTemplate : undefined,
  });
}

function resolveStepTemplateId(stepTemplate, stepTemplateId) {
  if (stepTemplateId) return stepTemplateId;
  if (typeof stepTemplate === "function") return stepTemplate.name || "anonymous";
  if (typeof stepTemplate === "string" && stepTemplate.trim()) return "custom";
  return "default";
}

/**
 * Post-procesamiento usado por el camino de calidad. La reparación es
 * determinista y genérica; se activa salvo que el llamador la desactive
 * explícitamente.
 */
function processingParaCalidad(askAgentOptions = {}, { taskType, lenguaje } = {}) {
  const base = askAgentOptions.postProcess ?? askAgentOptions.responseProcessing;
  const config = base === true ? { extractCodeBlocks: true } : (base && typeof base === "object" ? base : {});
  return {
    ...config,
    repair: config.repair ?? config.repairResponse ?? true,
    // Sin esta pista, askAgent infiere "chat" de prompts como "genera una
    // función" y la reparación se salta justo en las tareas de código.
    language: config.language || lenguaje || taskType || undefined,
  };
}

/**
 * Un reintento con la misma semilla y la misma temperatura suele repetir el
 * error. Se baja la temperatura y se retira la semilla fija solo en reintentos.
 * Si la salida se cortó por el límite de tokens, además se amplía ese límite:
 * pedir lo mismo con el mismo techo reproduce el truncamiento.
 */
function providerParaRetry(provider, { truncado = false } = {}) {
  const siguiente = { ...provider, temperature: temperaturaParaRetry(provider) };
  delete siguiente.seed;
  delete siguiente.seed_alias;
  if (truncado) {
    const actual = maxTokensDe(provider);
    if (actual) {
      const ampliado = Math.min(Math.round(actual * 1.6), 16000);
      siguiente.maxTokens = ampliado;
      siguiente.max_tokens = ampliado;
    }
  }
  return siguiente;
}

/** Unifica la validación de la respuesta inicial y de cada reintento. */
async function evaluarTexto({ texto, taskType, lenguaje, validarSintaxis, validarComportamiento, validadores = {} }) {
  const validador = validadores[taskType];
  let validacion;
  if (validador) {
    const indicadores = taskType === 'code' && lenguaje ? obtenerIndicadores(lenguaje) : [];
    validacion = taskType === 'code' && lenguaje
      ? validador(texto, indicadores)
      : validador(texto);
  } else {
    validacion = { valido: true, puntuacion: 100, problemas: [] };
  }

  let sintaxis = null;
  if (validarSintaxis && lenguaje) {
    sintaxis = await validateSyntax(texto, lenguaje);
    if (sintaxis.supported && sintaxis.valid === false) {
      validacion = {
        ...validacion,
        valido: false,
        puntuacion: Math.max(0, validacion.puntuacion - 30),
        problemas: [...validacion.problemas, `Error de sintaxis: ${sintaxis.error}`],
      };
    }
  }

  // La validación funcional es un hook del harness: el core sigue siendo
  // agnóstico al lenguaje. Si el código compila pero no hace lo pedido, la
  // puntuación final es la peor de las dos capas y se dispara el reintento.
  let comportamiento = null;
  if (typeof validarComportamiento === "function") {
    try {
      const resultado = await validarComportamiento({ texto, taskType, lenguaje });
      const puntuacion = Number(resultado?.puntuacion);
      if (resultado && resultado.soportado !== false && Number.isFinite(puntuacion)) {
        comportamiento = { ...resultado, puntuacion };
        validacion = {
          ...validacion,
          valido: validacion.valido && resultado.ok !== false,
          puntuacion: Math.min(validacion.puntuacion, puntuacion),
          problemas: [...validacion.problemas, ...primerosProblemasFuncionales(comportamiento)],
        };
      }
    } catch (error) {
      comportamiento = {
        soportado: false,
        ok: null,
        puntuacion: null,
        problemas: [],
        error: String(error?.message || error),
      };
    }
  }

  return { validacion, sintaxis, comportamiento };
}

/**
 * Llamada mejorada a askAgent con enriquecimiento de tarea y auto-corrección.
 *
 * @param {object} options - Opciones de askAgent plus:
 *   @param {string} [taskType] - "chat", "code", "html", "css", "js", "web"
 *   @param {string} [lenguaje] - Lenguaje de programación (ej. "javascript", "python")
 *   @param {string} [idiomaSystemPrompt] - "en", "es" o "auto" (detecta el idioma del prompt; default)
 *   @param {string} [languageHint] - Idioma explícito de la respuesta; gana sobre la detección.
 *   @param {Function} [intentRouter] - Router inyectado; por defecto `detectIntent`.
 *   @param {object} [policyConfig] - Listas inyectables para el router.
 *   @param {string} [validatorPreset] - p. ej. "webTriad".
 *   @param {Object<string, Function|string>} [validators] - Validadores por tipo; función o nombre registrado.
 *   @param {boolean} [autoCorrect] - Si es true, valida y reintenta si hay problemas
 *   @param {number} [maxCorrectionAttempts] - Máximo de intentos de corrección (default: 2)
 *   @param {number} [umbralPuntuacion] - Puntuación mínima aceptable (default: 70)
 *   @param {Function} [validarComportamiento] - Hook opcional que puntúa si el código hace lo pedido
 *   @param {boolean} [contextoHerramientasEnRetry] - Incluye un resumen de tools ya ejecutadas (default: true)
 *   @param {boolean} [decomposeIntoTasks=false] - Opt-in internal step decomposition
 *   @param {Function|string} [stepTemplate] - Custom instruction or `({language, taskType, showSteps, maxSteps}) => string`
 *   @param {string} [stepTemplateId] - Cache identity for function templates
 *   @param {number} [maxSteps=8] - Upper bound for decomposition steps
 *   @param {boolean} [showSteps=false] - Print the plan in the answer (use only for chat/reasoning)
 *   @param {boolean} [requireSelfContained=false] - Opt-in single-file web validation.
 *   @param {boolean} [continueWebTruncation=false] - Opt-in bounded continuation of truncated web output.
 *   @param {number} [maxContinuationTokens=3072] - Budget for that continuation.
 *   @param {boolean} [profileWebStrategy=false] - Opt-in: derive web flags from `runtimeProfile` measurements.
 * @returns {Promise<{text: string, diagnosticos: object, diagnostics: object, intentos: number, attempts: number, mejorasAplicadas: string[], appliedImprovements: string[]}>}
 */
export async function enhancedAskAgent(options = {}) {
  const {
    taskType,
    lenguaje,
    idiomaSystemPrompt = "auto",
    languageHint,
    intentRouter,
    policyConfig,
    validatorPreset,
    validators: validatorOverrides,
    autoCorrect = false,
    maxCorrectionAttempts = 2,
    umbralPuntuacion = 70,
    validarSintaxis = false,
    validarComportamiento,
    validarComportamientoId,
    contextoHerramientasEnRetry = true,
    decomposeIntoTasks = false,
    stepTemplate,
    stepTemplateId,
    maxSteps = 8,
    showSteps = false,
    requireSelfContained = false,
    continueWebTruncation = false,
    maxContinuationTokens = 3072,
    profileWebStrategy = false,
    cache,
    ...askAgentOptions
  } = options;

  const cacheKey = cache ? createCacheKey(options) : null;
  if (cache && typeof cache.get === "function") {
    const cached = cache.get(cacheKey);
    if (cached) {
      const diagnosticosCache = { ...cached.diagnosticos, fromCache: true };
      return {
        ...cached,
        diagnosticos: diagnosticosCache,
        diagnostics: diagnosticosCache,
        appliedImprovements: cached.mejorasAplicadas,
        attempts: cached.intentos,
        desdeCache: true,
      };
    }
  }

  const mejorasAplicadas = [];
  let intentos = 0;
  let mensajes = askAgentOptions.messages || [];
  let ultimaValidacionSintaxis = null;
  let ultimaValidacionComportamiento = null;
  const textoUsuario = ultimoTextoUsuario(mensajes);
  const intent = typeof intentRouter === "function"
    ? intentRouter({ text: textoUsuario, taskType, languageHint, policyConfig, idiomaSystemPrompt })
    : detectIntent({ text: textoUsuario, taskType, languageHint, policyConfig });
  const taskTypeEfectivo = intent.taskType || taskType;
  const idiomaEfectivo = idiomaSystemPrompt === "auto"
    ? (intent.language || detectPromptLanguage(textoUsuario, { policyConfig }) || "en")
    : idiomaSystemPrompt;
  // Perfil → estrategia web (opt-in). Los flags explícitos del llamador ganan;
  // el perfil solo los activa cuando no fueron pedidos. Sin perfil, no-op.
  const webStrategy = profileWebStrategy === true && taskTypeEfectivo === "web"
    ? resolveWebStrategy(askAgentOptions.runtimeProfile ?? askAgentOptions.provider?.runtime)
    : null;
  const requireSelfContainedEfectivo = requireSelfContained || Boolean(webStrategy?.requireSelfContained);
  const continueWebTruncationEfectivo = continueWebTruncation || Boolean(webStrategy?.continueWebTruncation);
  if (webStrategy) mejorasAplicadas.push(`web_strategy:${webStrategy.generation}`);
  const validadores = resolveValidators({
    preset: validatorPreset,
    validators: validatorOverrides,
    taskType: taskTypeEfectivo,
  });
  if (requireSelfContainedEfectivo && taskTypeEfectivo === "web" && !validadores.web) {
    validadores.web = validateSelfContainedWeb;
  }
  // U8 (docs/AUDIT_2026-12.md): los dos validadores web exigen políticas
  // OPUESTAS (webTriad exige CSS/JS en archivos separados; self-contained
  // exige TODO inline). Juntos son un bucle de corrección imposible; el modo
  // self-contained gana y los del triad se retiran con nota.
  if (validadores.web === validateSelfContainedWeb
    && (validadores.html || validadores.css || validadores.js)) {
    delete validadores.html;
    delete validadores.css;
    delete validadores.js;
    mejorasAplicadas.push("web_validators:self_contained_overrides_triad");
  }

  const resolvedMaxSteps = resolveMaxSteps(maxSteps);
  const stepPrompt = decomposeIntoTasks
    ? resolveStepTemplate({
      stepTemplate,
      language: idiomaEfectivo,
      taskType: taskTypeEfectivo,
      showSteps,
      maxSteps: resolvedMaxSteps,
    })
    : "";
  const stepDecomposition = {
    enabled: Boolean(decomposeIntoTasks && stepPrompt),
    showSteps,
    maxSteps: resolvedMaxSteps,
    templateId: resolveStepTemplateId(stepTemplate, stepTemplateId),
    promptChars: stepPrompt.length,
  };
  if (stepDecomposition.enabled) {
    mensajes = addSystemInstruction(mensajes, stepPrompt);
    mejorasAplicadas.push(showSteps ? "step_decomposition_visible" : "step_decomposition_internal");
  }

  // Paso 1: Enriquecer mensajes con system prompt y few-shot si se especifica taskType
  if (taskTypeEfectivo && taskTypeEfectivo !== 'chat') {
    // El idioma de las instrucciones y el de la respuesta se deciden con el
    // mismo detecting: un prompt en inglés no debe pedir una respuesta en
    // español solo porque el system prompt venga en inglés.
    mensajes = enriquecerMensajes(mensajes, taskTypeEfectivo, lenguaje, idiomaEfectivo, idiomaEfectivo);
    mejorasAplicadas.push(`system_prompt_${taskTypeEfectivo}_${idiomaEfectivo}`);
    if (lenguaje) mejorasAplicadas.push(`fewshot_${lenguaje}`);
  }

  const postProcessCalidad = processingParaCalidad(askAgentOptions, { taskType: taskTypeEfectivo, lenguaje });

  // Paso 2: Llamada inicial
  let resultado = await askAgent({
    ...askAgentOptions,
    taskType: taskTypeEfectivo,
    messages: mensajes,
    includeDiagnostics: true,
    postProcess: postProcessCalidad,
  });
  intentos++;

  let texto = resultado.text;
  const diagnosticosIniciales = resultado.diagnostics || {};
  let truncadoActual = Boolean(diagnosticosIniciales.respuestaTruncada?.length);
  const reparacionesIniciales = diagnosticosIniciales.reparacionesAplicadas || [];
  if (reparacionesIniciales.length) {
    mejorasAplicadas.push(`reparacion_determinista:${reparacionesIniciales.join("+")}`);
  }
  if (truncadoActual) {
    mejorasAplicadas.push(`truncamiento_detectado:${diagnosticosIniciales.respuestaTruncada.join("+")}`);
  }

  // Paso 2b: continuación acotada para web (opt-in). El partial se conserva en
  // las señales; la continuación nunca se atribuye al modelo como éxito.
  let webContinuation = null;
  if (shouldContinueWeb({
    enabled: continueWebTruncationEfectivo,
    taskType: taskTypeEfectivo,
    truncatedBy: diagnosticosIniciales.streamedOutput?.truncatedBy ?? null,
    signals: diagnosticosIniciales.respuestaTruncada || [],
    attempts: 0,
  }) && texto) {
    const continuado = await continueWebAnswer({
      partialText: texto,
      messages: askAgentOptions.messages || mensajes,
      provider: askAgentOptions.provider,
      maxContinuationTokens,
      signal: askAgentOptions.signal,
      askAgentOptions: {
        ...askAgentOptions,
        postProcess: postProcessCalidad,
        taskType: taskTypeEfectivo,
      },
    });
    texto = continuado.text;
    webContinuation = {
      maxTokens: continuado.continuationTokens,
      repairs: continuado.repairs,
      closesHtml: continuado.closesHtml,
      usage: continuado.usage,
    };
    diagnosticosIniciales.webContinuation = webContinuation;
    diagnosticosIniciales.usage = mergeContinuationUsage(
      diagnosticosIniciales.usage,
      continuado.usage,
    );
    mejorasAplicadas.push(`web_continuation:+${continuado.continuationTokens}`);
    for (const repair of continuado.repairs) {
      mejorasAplicadas.push(`reparacion_continuacion:${repair}`);
    }
    truncadoActual = !continuado.closesHtml;
  }

  // Paso 3: Auto-corrección si está habilitada y hay problemas.
  // Cada reintento se puntúa con el mismo validador y solo se acepta si
  // mejora de verdad: antes se aceptaba cualquier texto más largo, aunque
  // fuera peor o estuviera contaminado con HTML/CSS.
  if (autoCorrect && taskTypeEfectivo && taskTypeEfectivo !== 'chat' && texto) {
    let intentosCorreccion = 0;
    let necesitaMasCorreccion = true;
    const contextoHerramientas = contextoHerramientasEnRetry
      ? resumirContextoHerramientas(diagnosticosIniciales)
      : "";
    if (contextoHerramientas) mejorasAplicadas.push("contexto_herramientas_en_retry");

    while (necesitaMasCorreccion && intentosCorreccion < maxCorrectionAttempts) {
      const textoLimpio = extractCodeBlock(texto, lenguaje || undefined);
      const refusal = detectRefusal(textoLimpio, taskTypeEfectivo);
      const evaluacion = await evaluarTexto({
        texto: textoLimpio,
        taskType: taskTypeEfectivo,
        lenguaje,
        validarSintaxis,
        validarComportamiento,
        validadores,
      });
      ultimaValidacionSintaxis = evaluacion.sintaxis;
      ultimaValidacionComportamiento = evaluacion.comportamiento;
      const puntuacionActual = evaluacion.validacion.puntuacion;
      const problemas = [...evaluacion.validacion.problemas];

      if (refusal.refused || refusal.reason) {
        problemas.push(refusal.reason || 'response rejected by the model');
      }

      if (!refusal.refused && !refusal.reason && !necesitaCorreccion(evaluacion.validacion, umbralPuntuacion)) {
        texto = textoLimpio;
        necesitaMasCorreccion = false;
        mejorasAplicadas.push(`validacion_ok_p${puntuacionActual}`);
        break;
      }

      const motivo = refusal.refused
        ? `The model refused to generate the content (${refusal.reason})`
        : refusal.reason
          ? `Contamination was detected in the output (${refusal.reason})`
          : `Validation detected ${problemas.length} problem(s)`;
      const promptCorreccion = [
        motivo,
        '',
        generarPromptCorreccion(
          textoLimpio,
          taskTypeEfectivo,
          problemas.length ? problemas : evaluacion.validacion.problemas,
          askAgentOptions.prompt || mensajes[mensajes.length - 1]?.content || '',
        ),
      ].join('\n');

      const resultadoRetry = await askAgent({
        ...askAgentOptions,
        taskType: taskTypeEfectivo,
        messages: construirMensajesRetry(mensajes, promptCorreccion, contextoHerramientas),
        includeDiagnostics: true,
        postProcess: postProcessCalidad,
        provider: providerParaRetry(askAgentOptions.provider, { truncado: truncadoActual }),
      });
      intentos++;
      intentosCorreccion++;

      const diagnosticosRetry = resultadoRetry.diagnostics || {};
      if (diagnosticosRetry.reparacionesAplicadas?.length) {
        mejorasAplicadas.push(`reparacion_retry:${diagnosticosRetry.reparacionesAplicadas.join("+")}`);
      }
      truncadoActual = Boolean(diagnosticosRetry.respuestaTruncada?.length);

      const textoRetry = extractCodeBlock(resultadoRetry.text, lenguaje || undefined);
      const evaluacionRetry = await evaluarTexto({
        texto: textoRetry,
        taskType: taskTypeEfectivo,
        lenguaje,
        validarSintaxis,
        validarComportamiento,
        validadores,
      });
      const refusalRetry = detectRefusal(textoRetry, taskTypeEfectivo);
      // Aceptar solo si puntúa más o si alcanza el umbral empatando la
      // puntuación anterior. Nunca aceptar una salida rechazada/contaminada.
      const alcanzaUmbral = !necesitaCorreccion(evaluacionRetry.validacion, umbralPuntuacion);
      const mejora = evaluacionRetry.validacion.puntuacion > puntuacionActual
        || (alcanzaUmbral && evaluacionRetry.validacion.puntuacion >= puntuacionActual);

      if (textoRetry && !refusalRetry.refused && !refusalRetry.reason && mejora) {
        texto = textoRetry;
        ultimaValidacionSintaxis = evaluacionRetry.sintaxis;
        ultimaValidacionComportamiento = evaluacionRetry.comportamiento;
        mejorasAplicadas.push(`correccion_${intentosCorreccion}_p${evaluacionRetry.validacion.puntuacion}`);
        continue;
      }

      texto = textoLimpio;
      necesitaMasCorreccion = false;
      mejorasAplicadas.push(`reintento_descartado_${intentosCorreccion}`);
    }
  }

  let selfContained = null;
  if (requireSelfContainedEfectivo && taskTypeEfectivo === "web" && texto) {
    selfContained = validateSelfContainedWeb(texto);
    mejorasAplicadas.push(selfContained.ok ? "self_contained_ok" : "self_contained_failed");
  }

  const diagnosticosFinales = {
    ...diagnosticosIniciales,
    mejorasAplicadas,
    intentos,
    taskType: taskTypeEfectivo,
    taskTypeSolicitado: taskType,
    intent,
    lenguaje,
    idiomaSystemPrompt,
    idiomaEfectivo,
    stepDecomposition,
    ...(webStrategy ? { webStrategy } : {}),
    bloques: extractCodeBlocks(texto),
    ...(selfContained ? { selfContained } : {}),
    ...(ultimaValidacionSintaxis ? { sintaxis: ultimaValidacionSintaxis } : {}),
    ...(ultimaValidacionComportamiento ? { comportamiento: ultimaValidacionComportamiento } : {}),
  };

  const respuestaFinal = {
    text: texto,
    usage: diagnosticosFinales.usage ?? resultado?.usage ?? null,
    toolExecutions: diagnosticosFinales.toolExecutions ?? [],
    webResults: diagnosticosFinales.webResults ?? [],
    diagnosticos: diagnosticosFinales,
    diagnostics: diagnosticosFinales,
    intentos,
    attempts: intentos,
    mejorasAplicadas,
    appliedImprovements: mejorasAplicadas,
    stepDecomposition,
    ...(webStrategy ? { webStrategy } : {}),
    ...(selfContained ? { selfContained } : {}),
    ...(webContinuation ? { webContinuation } : {}),
    ...(ultimaValidacionSintaxis ? { sintaxis: ultimaValidacionSintaxis } : {}),
    ...(ultimaValidacionComportamiento ? { comportamiento: ultimaValidacionComportamiento } : {}),
  };

  if (cache && typeof cache.set === "function") {
    cache.set(cacheKey, respuestaFinal);
  }

  return respuestaFinal;
}

/**
 * Obtiene indicadores de validación para un lenguaje de programación.
 *
 * @param {string} lenguaje - "javascript", "python", "html", "css", etc.
 * @returns {Array<[nombre, RegExp]>}
 */
function obtenerIndicadores(lenguaje) {
  const indicadoresPorLenguaje = {
    javascript: [
      ['funcion', /function\s+\w+|const\s+\w+\s*=\s*\([^)]*\)\s*=>/],
      ['retorno', /return/],
      ['comentarios', /\/\/|\/\*/],
    ],
    python: [
      ['funcion', /def\s+\w+/],
      ['manejoErrores', /try\s*:|except/],
      ['abrirArchivo', /open\(/],
    ],
  };
  return indicadoresPorLenguaje[lenguaje] || [];
}

export { detectIntent, createIntentRouter, registerValidator, resolveValidators, VALIDATOR_PRESETS };

export default { enhancedAskAgent, createIntentRouter, detectIntent, registerValidator };
