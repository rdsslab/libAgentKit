/**
 * Issue #15 K-E: capacidades DECLARADAS del kit (no confundir con las
 * capacidades del provider, que viven en src/providers/capabilities.js y
 * describen al MODELO: vision, toolCalling, contextWindow).
 *
 * El host sondeaba con `hasOwnProperty` sobre `resolveLimits({})` y con la
 * existencia de `STATUS_REASON`/`ENVELOPE_LANGUAGES`: una sonda por valor dijo
 * "NO" teniendo la capacidad cuando el default de `finalAnswerWithoutTools`
 * cambió en 1.8.0. Una API declarada es más estable que sondear límites:
 * `true` significa "el kit soporta esto", independientemente de si el host lo
 * ha activado (las palancas opt-in también se declaran: su existencia es la
 * capacidad; el default es política).
 */

export const KIT_CAPABILITIES = Object.freeze({
  // --- Envelope / contrato del resultado ---
  statusReason: true,           // K5: envelope.statusReason + statusDetail
  envelopeLanguages: true,      // #12: envelope.language + ENVELOPE_LANGUAGES
  sources: true,                // K2: envelope.sources (índice estable de fuentes del turno)
  attachments: true,            // adjuntos imagen por turno (gate por capacidades del provider)
  attachmentOverflow: true,     // K3/K7: limits.attachmentOverflow "truncate"|"reject"
  artifacts: true,              // artefactos inline + chunked (§10)
  // --- Controles de turno (opciones de send()) ---
  requireTool: true,            // send({ requireTool, requireToolRounds }) + REQUIRE_TOOL_UNMET
  toolSubsetPerTurn: true,      // #13: send({ tools: [...] })
  perTurnTimeout: true,         // #14: send({ timeoutMs })
  searchIntent: true,           // #11: send({ searchIntent: "off"|"force"|"ask" })
  hostPrefix: true,             // D-15: send({ hostPrefix }) (andamiaje efímero)
  confirmHook: true,            // D-16: send({ confirm }) (validación pre-commit)
  askUserResume: true,          // D-03: replyToMessageId reanuda la pregunta pendiente
  userForms: true,              // #31: bloques question v2 auto-descriptivos + send({ answers }) validado
  askUserFormMenu: true,        // #31: createAgent({ askUserForm }) → menú ask_user con `questions` (opt-in)
  quotedContext: true,          // cita efímera send({ quoted })
  currentDateInjection: true,   // #33: fecha actual en el prompt base (createAgent({ currentDate }), default ON)
  // --- Señales de calidad y recuperación de turno (issue #15; opt-in) ---
  garbledText: true,            // K6: limits.garbledText "warn" → RESPONSE_GARBLED
  emptyRetries: true,           // #15 K-A: limits.emptyRetries → RESPONSE_RETRIED
  autoTimeoutByAttachments: true, // #15 K-B: limits.autoTimeoutByAttachments → TIMEOUT_REDUCED
  codeContinuations: true,      // #15 K-C: limits.continuations → RESPONSE_CONTINUED
  attachmentImageMaxEdge: true, // #17: tope de resolución de adjuntos (+ hook attachmentImageResizer)
  repeatAbortSignal: true,      // #17: statusReason "repeat_abort" (PROVIDER_REPEAT_ABORT)
  stuckRepeatSignal: true,      // #18: RESPONSE_STUCK_REPEAT (respuesta idéntica a la anterior)
  perTurnLanguage: true,        // #19: send({ language }) + nota de sistema + LANGUAGE_DEVIATION
  languageRetries: true,        // #21: reintento opt-in del desvío de idioma (LANGUAGE_RETRIED)
  stuckRetries: true,           // #21: reintento opt-in de respuesta atrapada (STUCK_RETRIED)
  garbledTextReject: true,      // #21: limits.garbledText "reject" (rechazo automático sin confirm())
  languageAutoDetect: true,     // #21: send({ language: "auto" }) + detectConservativeLanguage()
  switchModelLimitsRefit: true, // #22: switchModel(..., { limits }) re-ajusta el presupuesto del scope
  claimSignal: true,            // #23: ACTION_CLAIM_UNBACKED (claims de tool sin respaldo)
  claimRetries: true,           // #23: limits.claimRetries + CLAIM_RETRIED
  intentsAutoForce: true,       // #23: send({ intents: ["file"|"search"|"calc"] })
  intentsClassifier: true,      // #23 router: intentProvider + intentRouting (doble llamada opcional)
  finalAnswerWithoutTools: true, // K9: llamada final sin tools al agotar maxToolRounds
  toolSimulationRetries: true,  // #6/#14: reintentos de TOOL_SIMULATED_IN_TEXT
  minResponseTextChars: true,   // RESPONSE_TOO_SHORT
  // --- Sesión / runtime ---
  compaction: true,             // §13: manual + automática con presupuesto derivado
  markMessage: true,            // auditoría (q>0) + redacción quirúrgica del resumen (1a)
  stateImportExport: true,      // exportState() / new AgentSession({ state })
  sessionQuotas: true,          // Paso 3: cuotas de turnos/tools/wall-clock por sesión
  providerSwitch: true,         // §11.4: session.setProvider con re-fit de contexto (D-05)
  switchModel: true,            // #15 K-D: runtime.switchModel(scopeId, { model, keepHistory })
  dedupe: true,                 // idempotencia del runtime por messageId (recentMessageIds)
  permissions: true,            // reglas allow/deny/ask por recurso + onPermissionAsk
  orchestration: true,          // D-17: createOrchestrator + createDelegateTool + eventos delegate.*
  behaviorPolicy: true,         // #32: suggestBehaviorPolicy — política de comportamiento recomendada por tamaño (retries/repeatInAnswer/attachmentIsolation)
});

/**
 * Capacidades del kit como objeto nuevo por llamada (el host puede mezclarlo o
 * mutarlo sin tocar el registro). Estable: añadir claves es compatible;
 * quitarlas o cambiar su tipo es un breaking change de contrato.
 */
export function kitCapabilities() {
  return { ...KIT_CAPABILITIES };
}