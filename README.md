# libAgentKit v1.0.0

**Harness minimalista para agentes de IA locales** — núcleo pequeño con
contratos versionados, bucle acotado de herramientas, artefactos
reconstruibles, runtime con cola/dedupe/evicción y proveedores locales (Ollama
nativo y API compatible con OpenAI). Agnóstico de canal: Telegram, WhatsApp,
CLI o web son aplicaciones consumidoras, no dependencias. El aislamiento es
por `scopeId`; no hay hilos internos (el contexto citado viaja efímero en
`quoted`).

Reconstrucción desde cero de la biblioteca anterior (v0.8.3) siguiendo
`guide/instrucciones_agente_libAgentKit_desde_cero_v2.md`. Historial del
proyecto previo: <https://github.com/rdsslab/libAgentKit>.

## Instalación

```bash
git clone https://github.com/rdsslab/libAgentKit.git
cd libAgentKit && npm install        # 1 dependencia directa: ajv
npm test                             # 390 pruebas offline (~15 s)
```

Requiere Node.js ≥ 20.11 (el runtime no usa nada de Node 22; `import.meta.dirname`, que
necesita 20.11, solo aparece en los tests).

## Inicio rápido

```js
import { createAgent, createOllamaProvider } from "@rdsslab/agentkit";
import { createCalculatorTool } from "@rdsslab/agentkit/tools/calculator/index.js";

const agent = createAgent({
  provider: createOllamaProvider({
    baseUrl: "http://127.0.0.1:11434",
    model: "qwen3.5:4b",
    options: { num_ctx: 4096 },   // la ventana con la que el servidor sirve de verdad
  }),
  tools: [createCalculatorTool()],
  limits: { maxToolRounds: 4, timeoutMs: 120_000 },
});

const session = agent.createSession({ id: "conv-1", system: "Eres un asistente útil y honesto." });
const result = await session.send({ messageId: "m-1", text: "¿Cuánto es 7*6?" });

result.status;    // "completed" | "needs_input" | "failed" | "cancelled"
result.content;   // bloques discriminados: text | json | artifact | question
result.usage;     // solo lo que reportó el proveedor (o null)
result.warnings;  // p. ej. CONTEXT_UNKNOWN si no se conoce la ventana efectiva
```

### Tools opcionales

Las tools viven **fuera del núcleo** (el núcleo nunca las importa, §11.7) y se importan por ruta:

```js
import { createCalculatorTool } from "@rdsslab/agentkit/tools/calculator/index.js";
import { createRunCommandTool } from "@rdsslab/agentkit/tools/run-command/index.js";
import { createFetchPageTool } from "@rdsslab/agentkit/tools/web-fetch/index.js";
import { createWebSearchTool } from "@rdsslab/agentkit/tools/web-search/index.js";
import { createCreateFileTool } from "@rdsslab/agentkit/tools/create-file/index.js";
```

`tools/speech/` (TTS local y transcripción) y `tools/media/frames/` (fotogramas de vídeo con `ffmpeg` del sistema)
necesitan binarios externos y son opt-in. Cada una se registra con `tools: [createCalculatorTool()]`.

### API compatible con OpenAI

```js
import { createOpenAICompatibleProvider } from "@rdsslab/agentkit";
const provider = createOpenAICompatibleProvider({ baseUrl: "http://host/v1", model: "…", apiKey: "…" });
```

## Contrato del resultado (envelope v2)

```jsonc
{
  "version": 2,
  "status": "completed",
  "scopeId": "wa:+593999999999",       // frontera de aislamiento (opaca)
  "messageId": "assistant-…",          // estable, referenciable después
  "inReplyTo": "user-…",               // el mensaje de usuario que disparó la respuesta
  "content": [
    { "type": "text", "text": "…" },
    { "type": "json", "value": { "result": "42" } },
    { "type": "artifact", "artifactId": "…", "filename": "notas.md", "mimeType": "text/markdown",
      "sizeBytes": 7, "transfer": { "mode": "inline", "checksum": { "algorithm": "sha256", "value": "…" } },
      "content": "<base64>" }
  ],
  "toolExecutions": [],                // metadatos acotados, sin argumentos por defecto
  "warnings": [],                      // códigos estables con recuperabilidad
  "usage": null,                       // nunca inventado
  "error": null,
  "statusReason": null,                // timeout|tool_limit|empty|cancelled|provider_error|context_overflow|
                                       // rejected|tool_simulated|require_tool_unmet|repeat_abort
  "statusDetail": null,                // detalle del motivo (cuando aplica)
  "rejected": false,                   // confirm() o garbledText:"reject" rechazó la respuesta (K1/#21)
  "rejectReason": null,                // confirm_false|confirm_threw|garbled_text
  "language": "es",                    // best-effort del turno (issue #12): acentos/scripts,
                                       // con nombres propios acentuados puede desviarse; la señal
                                       // CON evidencia es el warning LANGUAGE_DEVIATION (#19)
  "sources": []                        // índice estable de fuentes del turno (K2)
}
```

**Crear un archivo no es entregarlo**: la biblioteca informa creación; la
entrega la confirma la aplicación consumidora. Archivos grandes → protocolo
de partes por eventos (`artifact.start/chunk/end`) con reconstrucción y
verificación de checksum (`assembleArtifact`).

## Lo que trae el núcleo

- **Sesión** con historial acotado, compactación manual/automática con
  presupuesto derivado del `num_ctx`, citaciones efímeras (`quoted`) y estado
  exportable versionado (v2).
- **Runtime** (`createRuntime`): lifecycle por `scopeId`, cola FIFO por scope,
  semáforo global, idempotencia por `messageId` (incluida tras reinicio vía
  `recentMessageIds`), TTL/LRU con `onEvict` y `policyFingerprint` (reset
  limpio si cambia la configuración). Multi-tenant con `createAgentFor(scopeId)`:
  un agent por conversación (tools y cachés propias, provider compartido).
  Stores en memoria y en archivos (`createFileStore`, escritura atómica, `0o600`).
- **Loop acotado** modelo→tool→modelo con límites de rondas/llamadas/tamaño,
  cancelación (`AbortSignal`), permisos por recurso (`allow/deny/ask`) y
  paralelización segura de tools `readOnly`.
- **Preguntas aclaratorias** como `needs_input` + bloque `question`
  (tool integrada `ask_user`), reanudables respondiendo al mensaje de la pregunta.
  `ask_user` es meta-tool de aclaración: el subset por turno `send({ tools })`
  (issue #13) la **incluye siempre** si está registrada, para no perder en
  silencio la vía de aclaración al recortar el menú (issue #36). Opt-out:
  `clarification: false` (no la registra).
- **Orquestación multi-agente** (`createOrchestrator`): un agente maestro
  delega subtareas a agentes especialistas (`delegate_<worker>`, otro
  modelo/provider cada uno) con eventos `delegate.*` y profundidad 1
  estructural — ver `docs/ORQUESTACION.md`.
- **Cambio de proveedor en caliente** (`session.setProvider`) con
  re-detección de capacidades y compactación si el contexto encoge.
- **Capacidades reales**: `supported/unsupported/unknown` con fuente
  (`host-override > detected > declared`); Ollama se detecta vía `/api/tags`
  con caché TTL.

### Rechazar una respuesta del modelo (`markMessage`)

El kit commitea cada turno al historial (D-02): si el host valida la respuesta
(p. ej. *grounding* contra las fuentes recuperadas del turno) y la rechaza, el
rechazo **no** es automático: hay que marcar el mensaje.

```js
// Tras decidir que el envelope no se entrega tal cual (respuesta sin respaldo,
// URL inventada, eco de instrucciones internas):
session.markMessage(envelope.messageId, { q: 1 });   // 0 normal; >0 malo/ignorado
// …y repetir el turno con el mensaje correctivo.
```

Un mensaje `q>0` queda para auditoría/export pero **sale del contexto del
modelo y de los resúmenes** de compactación (nunca se resume). Es la única vía
para que un rechazo del host no entre al resumen como si fuera un hecho: sin
marcar, una URL inventada puede sobrevivir al turno que la generó (ver
issues #3/#4). Si el mensaje ya fue compactado, `markMessage` redacta
**quirúrgicamente** su traza del resumen (cronología, claves y objetivo si
procede) y el resto del contexto queda intacto; el turno siguiente avisa
`SUMMARY_REDACTED { mode: "surgical" }`. Con resúmenes sin estructura (legacy
o de un `summarizer` propio) o con `{ staleSummary: true }`, se invalida el
resumen entero (`stale`: avisa `SUMMARY_REDACTED { mode: "stale" }` y el
contexto previo se pierde). `markMessage` es API de `AgentSession` (flujo
completo en `docs/ADAPTADORES.md` §«Rechazar una respuesta»).

### Timeouts: un deadline que manda, alineado y auto-ajustable

Dos knobs, una invariante (`resolveLimits` la impone siempre):

- `limits.timeoutMs` — deadline del **turno completo** (todas las rondas
  modelo→tool→modelo). Es el que gobierna.
- `limits.providerTimeoutMs` — deadline de **una llamada** al proveedor.
  Si no lo fijas, **sigue** a `timeoutMs` (subir el turno sube la llamada).
  Si lo fijas mayor que el turno, se **clampa** al turno: un deadline por
  llamada que excede al turno jamás dispararía (el turno entero muere antes).

Los defaults (120 s alineados) valen para APIs rápidas o modelos tiny; en
CPU-only un turno real puede tardar mucho más. Para no adivinar, los perfiles
de modelo derivan ambos alineados a partir del tamaño detectado y el host:

| Clase (CPU-only) | Timeout del turno |
|---|---|
| `tiny` (≤1.5B) | 240 s |
| `small` (≤3B) | 360 s |
| `medium-cpu` (≤8B) | 600 s |
| `large-cpu` (>8B) | 900 s |
| `safe-default` (desconocido) | 360 s |
| host GPU / API remota | 120 s |

```js
import { suggestLimits, detectHostHints, suggestLimitsForOllamaModel } from "@rdsslab/agentkit";

// Sin red: tamaño conocido o estimado
const { limits } = suggestLimits({ parameterSizeB: 4, host: detectHostHints() });
createAgent({ provider, limits });            // 600 s alineados (4B en CPU)

// Con Ollama: detección real; endpoint caído → safe-default, nunca lanza
const { limits: autoLimits } = await suggestLimitsForOllamaModel({ baseUrl, model });
createAgent({ provider, limits: autoLimits });

// El host siempre gana: cualquier clave explícita pisa lo derivado
suggestLimits({ parameterSizeB: 4, overrides: { timeoutMs: 900_000 } });
```

El dial de entorno es `host.timeoutScale` (×0.5 máquina rápida, ×2 caja
compartida; `detectHostHints()` lee RAM/hilos reales). En el CLI,
`--timeout-ms auto` (por defecto) usa el perfil del modelo; un número lo fija
explícito. En `createBatteriesRuntime`, `limits: "auto"` deriva de lo que el
provider ya conoce, y `createBatteriesRuntimeAsync` refresca la detección
Ollama antes de resolver.

### Política de comportamiento por tamaño (issue #32)

Además de los timeouts, `suggestBehaviorPolicy({ parameterSizeB })` recomienda
los **perillas de comportamiento** medidas para modelos pequeños (reintentos,
bucles intra-respuesta, aislamiento de adjuntos). Es **solo recomendación** —
no se aplica nada solo (default = comportamiento histórico); el host decide y
puede sobrecargar con `overrides`. Ortogonal a `suggestLimits` (típicamente se
combinan):

```js
import { suggestLimits, suggestBehaviorPolicy, detectHostHints } from "@rdsslab/agentkit";

const policy = suggestBehaviorPolicy({ parameterSizeB: 0.8 }); // tiny
// policy.limits      → { emptyRetries: 0, claimRetries: 0, stuckRetries: 0, repeatInAnswer: "reject" }
// policy.sendOptions → { attachmentIsolation: "strict" }
// policy.notes       → procedencia medida de cada valor

const { limits: timeouts } = suggestLimits({ parameterSizeB: 0.8, host: detectHostHints() });
const agent = createAgent({ provider, limits: { ...timeouts, ...policy.limits } });
const session = agent.createSession({ id: "s" });
await session.send({ text: "…", ...policy.sendOptions });
```

Política por clase (procedencia completa en `policy.notes` y el CHANGELOG):

| Clase | `limits` recomendados | `sendOptions` |
|---|---|---|
| `tiny` (≤1.5B) | `emptyRetries/claimRetries/stuckRetries: 0`, `repeatInAnswer: "reject"` | `attachmentIsolation: "strict"` |
| `small` (≤3B) | — (los reintentos **sí** ayudan a este tamaño, #15) | — |
| `large`/`unknown` | — (comportamiento histórico) | — |

`num_predict` ya lo acota el perfil de opciones (`resolveModelProfile`); esta
política cubre los perillas de comportamiento, no las opciones del provider.
Capacidad declarada: `kitCapabilities().behaviorPolicy`.

**Presupuesto por turno vs generación larga en CPU**: en un host CPU-only una
generación de 100-220 s es trabajo real, no un cuelgue — pero las listas de
60+ entradas (bibliotecas, catálogos, inventarios) expiran presupuestos de
360 s aunque el modelo vaya bien. No es bug del kit ni del modelo: es el techo
de throughput de la máquina. La mitigación es de UX del host: pedir contenido
**acotado** ("las 10 primeras") o **dividir la entrega** en varios turnos, en
vez de subir el timeout hasta que todo turno largo se coma el presupuesto.

## Modelos pequeños: obligar una tool y recortar el menú

Los modelos de 2–4B aciertan mucho más cuando el menú de tools tiene **una o
dos** entradas, y a veces evaden la tool que el host necesita (búsqueda web,
lectura de un archivo) y responden de memoria. El kit expone dos palancas sin
depender de `tool_choice` (Ollama no lo soporta):

```js
// H1: exigir una tool en las primeras rondas del turno.
const result = await session.send({
  messageId: "m-2",
  text: "busca el precio del dólar hoy",
  requireTool: "web_search",   // nombre registrado; si no existe → INPUT_INVALID
  requireToolRounds: 1,        // default 1: solo la primera ronda va filtrada
});

// Issue #25: varias tools EN SECUENCIA (doble intención: "busca X y genera
// un archivo"). Cada una se exige con menú y nudge propios, en orden; al
// cumplirse una, el forzado pasa a la siguiente.
await session.send({
  messageId: "m-3",
  text: "busca en internet ese producto y genera un archivo de texto",
  requireTools: ["web_search", "create_file"],
});

// H5: al agotar maxToolRounds, una llamada final SIN tools para redactar.
const agent = createAgent({ provider, limits: { finalAnswerWithoutTools: true } });
```

- `requireTool` filtra el **menú publicitado** a esa tool hasta que se ejecute
  con éxito, con un tope de `requireToolRounds` rondas con tool (default 1).
  Si aun así el modelo no la llama, se inyecta **un** aviso de sistema y se
  reintenta una vez; si sigue sin llamarla, el turno termina con el texto del
  modelo y el warning `REQUIRE_TOOL_UNMET` (el host decide si reintentar).
  Al cumplirse la exigencia, el menú vuelve a ser completo. El envelope dice
  **qué** se forzó y **por qué**: `statusDetail` de `require_tool_unmet` lleva
  `requireTools` (todas), `requireTool` (primera, compat) y `forcedBy`
  (`requireTool` | `searchIntent` | `keywordIntents` | `intentClassifier`), e
  `intent` (p. ej. `"search+file"`); el warning lleva `details.unmet` con las
  tools que faltan (el host formatea avisos exactos sin adivinar). Matices:
  - Es un filtro **publicitario**, no un allowlist: las llamadas se resuelven
    contra el registro completo, así que un provider que emite otra tool
    registrada la ejecuta igual. El límite real lo pone el modelo respetando el
    menú.
  - Si la tool exigida **falla** (o no se llama), el filtro se mantiene hasta
    agotar la ventana. Con `requireToolRounds >= maxToolRounds` eso consume todo
    el presupuesto de tools del turno: ni otra tool ni `ask_user`. Para dejar una
    salida, usa `requireToolRounds: 1` (default) o `maxToolRounds` por encima de
    la ventana.
  - Con `maxToolRounds: 2`, un pipeline de dos tools (`web_search` →
    `fetch_page`) consume el turno entero: sube `maxToolRounds` para que quede
    una llamada de síntesis (la redacción final sin tools ya es el default).
- `limits.finalAnswerWithoutTools` (default `true`, K9) hace una única llamada
  con `tools: []` tras alcanzar `maxToolRounds`, pidiendo la respuesta con lo ya
  obtenido. Ataca el `text: ""` típico de un modelo que gastó todas las rondas
  en tools. El turno sigue marcado `TOOL_LIMIT_ROUNDS` y
  `statusReason: "tool_limit"`. Poner `false` restaura D-08 (el texto previo
  manda, aunque esté vacío). Si la llamada falla o vuelve vacía, se aplica el
  comportamiento previo.
- `session.limits` / `runtime.limits()` (K3/K7) devuelven los límites
  efectivos (copia) para decidir el recorte **antes** de gastar el turno.
  `limits.attachmentOverflow: "reject"` lanza `ATTACHMENTS_OVERFLOW` antes de
  llamar al provider; el default `"truncate"` conserva el aviso
  `ATTACHMENTS_TRUNCATED` con `details`.
- `limits.garbledText: "warn"` (K6, default `"off"`) añade `RESPONSE_GARBLED`
  cuando el texto final es inequívocamente ininteligible (forma, no idioma).
  El host-puente decide si entrega o no ese texto.
- **Bucle intra-answer (issue #29)**: `limits.repeatInAnswer: "warn" | "reject"`
  (default `"off"`) detecta cuando la propia respuesta final **repite bloques
  casi idénticos** (bucle generativo, p. ej. una lista numerada que se
  autoprolifera — medido con qwen3.5:0.8b: 5 ítems "N. Otro estudiante -
  Vestimenta idéntica…" en un turno de 199 s). `findStuckRepeat` solo compara
  contra el historial; esto mira dentro del texto: divide en bloques, normaliza
  (fuera numeración/bullets y `**`, espacios colapsados, minúsculas) y si ≥3
  bloques sustantivos comparten prefijo normalizado, señala
  `REPEAT_IN_ANSWER { blocks, example }`. Señal estructural, no juicio de
  contenido. `"reject"` además descarta la respuesta (`rejected` +
  `rejectReason:"repeat_in_answer"` + marcador `noResponse`, mismo camino que
  `garbledText:"reject"`). Complemento natural de `stuckRetries`.
- **Respuesta que es solo una URL (issue #35)**: `limits.bareUrlAnswer: "warn" |
  "reject"` (default `"off"`) señala `BARE_URL_ANSWER` cuando el texto final es
  esencialmente **una única URL** y el turno tiene fuentes (el modelo volcó una
  fuente sin responder). Estructural y conservadora: sin fuentes no dispara (una
  respuesta de solo URL puede ser legítima si el usuario pidió un enlace), y un
  URL rodeado de texto no cuenta. `"reject"` la descarta (`rejected` +
  `rejectReason:"bare_url_answer"` + marcador `noResponse`, mismo camino que
  `garbledText:"reject"`).
- **Auto-recuperación de contexto desbordado (issue #34)**:
  `limits.contextOverflowRetries` (default `0` = comportamiento histórico: el
  kit compacta pero lanza `CONTEXT_OVERFLOW`). Con `≥1`, ante
  `PROVIDER_CONTEXT_OVERFLOW` el kit **compacta la sesión y rehace el turno**
  (acotado, tope 5, idempotente); si cabe, el turno se completa y se avisa
  `CONTEXT_OVERFLOW_RETRIED { attempts, recovered }`; si no, vale el
  `CONTEXT_OVERFLOW` de antes. Libera al host de reimplementar
  *capturar → compactar → reintentar*.
- Si el modelo escribe una tool como código/texto en vez de llamarla (issue #6),
  el kit emite `TOOL_SIMULATED_IN_TEXT`, reintenta 1 vez y **no commitea** la
  respuesta simulada (evita contaminar historial/resumen). Si persiste, entrega
  con warning + `statusReason:"tool_simulated"`.
- **Confabulación de éxito (issue #23)**: `limits.actionClaims: "warn"` activa
  `ACTION_CLAIM_UNBACKED` — el texto final afirma una acción de tool ("he
  generado el archivo", "he buscado en internet") que ninguna ejecución del
  turno respaldó. `limits.claimRetries` (default 0, tope 5) reintenta con
  consigna neutra ("llama la tool o di que no la llamaste", warning
  `CLAIM_RETRIED`). Heurística de vocabulario acotada es/en: solo fiscaliza
  categorías cuya tool está registrada en la sesión, las negaciones no son
  claims y en duda el kit calla. Requiere `actionClaims:"warn"` (invariante:
  `claimRetries` sin detección lanza `TypeError` — config fantasma, lección H17).
- **Intenciones genéricas → tool (issue #23)**: `send({ intents: ["file",
  "search", "calc"] })` fuerza `create_file`/`web_search`/`calculator` cuando
  el texto del usuario delata la intención (keywords acotadas es/en;
  precedente: `searchIntent`). El host no necesita regex de producto para
  intenciones genéricas; el force queda acotado como `requireTool` (menú
  filtrado + nudge + `requireToolRounds`). Issue #25: se **recolectan todas**
  las intenciones detectadas — "busca X y genera un archivo" con
  `intents: ["search", "file"]` exige las dos tools en secuencia, no una.
- **Budget de tools por turno (issue #26)**: `limits.maxToolExecutionsPerTurn`
  (default `null` = histórico) acota las ejecuciones de tools **acumuladas por
  turno** a través de TODOS sus reintentos de recuperación
  (`emptyRetries`/`claimRetries`/`languageRetries`/continuations…). Sin él,
  `maxToolCallsPerTurn` se cuenta por intento y los reintentos lo
  multiplicaban (medido: 20 ejecuciones con cap 8). Agotado: las llamadas se
  rechazan (`TOOL_BUDGET_EXHAUSTED` en `toolExecutions` + warning), los
  reintentos dejan de gastar rondas y, si el turno queda sin texto,
  `statusReason: "tool_budget"` (gana a `empty`) con los contadores en
  `statusDetail`. De paso: `envelope.toolExecutions` ahora se **acumula entre
  intentos** (antes solo reflejaba el último).
- **Router en dos etapas (issue #23, "doble llamada")**: `intentProvider`
  (provider clasificador inyectado, instancia o config) activa el routing en
  TODOS los turnos sin flags: una pasada barata (`FILE|SEARCH|CALC|NONE`,
  fuera de esquema → NONE) y el turno real con el forzado correspondiente.
  **`intentBackend` parametriza la capa**: `"decision"` (modelo de decisión
  dedicado vía `/v1/systemone` — tev1/laya/d1-omni: `decide()` devuelve
  choice + probabilidades calibradas), `"chat"` (modelos de chat con el
  prompt v2 medido; **sin `intentProvider` el modelo de producción hace las
  dos tareas**) u `"off"` (sin capa: el harness rutea como decida).
  `intentRouting: "auto"` (default) omite la pasada para modelos grandes
  (`modelInfo().parameterSizeB > 3`; se re-evalúa por turno, se adapta a
  `switchModel`); `"on"`/`"off"` fuerzan/desactivan. Por turno:
  `intents: "auto"` / `"off"` / `["file"|"search"|"calc"]` (keywords).
  Fallo del clasificador → `INTENT_CLASSIFY_FAILED` y el turno sigue sin
  forzado (fallback seguro medido). Issue #24: la pasada manda **`think: false`
  por llamada** (top-level en Ollama; los híbridos sin él devuelven `content`
  vacío → NONE silencioso) y el contenido vacío deja rastro
  (`INTENT_CLASSIFY_EMPTY`). Medición 2026-12-17 (5 modelos, 30 casos):
  tev1:0.8b pasa el criterio de adopción (97%, FP 0/13, FILE 9/9, 587 ms);
  criterio, trampas y tabla completa: `docs/ADAPTADORES.md`.
- `fingerprint: { includeTools: false }` en `createRuntime` deja **fuera** los
  nombres de tools del `policyFingerprint`: recortar o ampliar el juego ya no
  provoca `SESSION_RESET`. Sigue contando el proveedor/modelo y
  `promptVersion`. Es opt-in porque cambia el contrato de reset (el modo del
  fingerprint es parte del estado persistido: activarlo a mitad de un scope
  resetea una vez).

```js
createRuntime({
  provider, store, tools,
  fingerprint: { includeSystem: false, includeLimits: false, includeTools: false },
});
```

Regla práctica para modelos ≤4B: 2–4 tools en total (incluida `ask_user`) y
`requireTool` para la tool que no debe faltar. Por encima de 6–8 tools la tasa
de llamada cae mucho. Con ≤2B, baja también `limits.maxToolRounds` a 2: cada
ronda re-procesa el prompt y un modelo que no encuentra lo que busca tiende a
repetir la misma búsqueda hasta agotar el presupuesto.

## System prompt de referencia para modelos pequeños (issue #16)

Medido con una matriz real (6 escenarios × 3 prompts × 2 modelos): las
**instrucciones en inglés** funcionan mejor con modelos ≤2B y no impiden
responder en el idioma del usuario. El prompt medido completo, la matriz y la
cautela estadística están en `docs/SYSTEM_PROMPT.md`.

- Las fábricas de baterías (`createBatteriesRuntime`/`createBatteriesAgent`)
  llevan ese prompt **por defecto**, generado desde las tools realmente
  registradas (`batteriesSystemPrompt(tools)`: sin tools fantasma). El host lo
  reemplaza al construir (`system: "…"`) o lo desactiva (`system: null`).
- `createAgent({ system })` fija el prompt por defecto de todas sus sesiones
  (antes se descartaba en silencio); `createSession({ system })` gana.
- **Fecha actual en el prompt (issue #33, default ON)**: los modelos no tienen
  reloj y alucinan/inferen fechas del historial. El kit inyecta
  `Current date: <YYYY-MM-DD> (UTC)…` como mensaje system separado (el system
  del host queda byte-idéntico). Se recalcula por turno. Opt-out:
  `createAgent({ currentDate: false })`; un string fija una fecha literal
  (`currentDate: "2026-12-22"`, útil en tests/hosts).
- Todas las tools del kit se describen **en inglés** (menú sin mezcla de
  idiomas); las tools MCP llevan la descripción de su servidor.
- **Idioma por turno (issue #19)**: en modelos tiny/small la instrucción de
  idioma se pierde en respuestas largas (fuentes EN + historial). `send({
  language: "es"|"en" })` inyecta la nota de idioma en el turno y, si la
  respuesta final se aparta con evidencia decidida, trae el warning
  `LANGUAGE_DEVIATION { requested, detected }` para que el host reintente con
  la señal del kit. Detector conservador: en duda calla (citas EN dentro de
  una síntesis ES no se marcan). Detalles en `docs/SYSTEM_PROMPT.md`.

## Imágenes grandes, aborts y respuestas atrapadas (issues #17/#18)

Medido con `lfm3-omni:2b` en CPU: fotos ≥2 MP (1080×1920) degeneran el texto
del modelo o hacen que Ollama aborte la generación; la misma foto reducida a
720×1280 se describe correctamente.

- `limits.attachmentImageMaxEdge` (default `0` = off): tope de lado mayor (px)
  para adjuntos de imagen. Los PNG se reducen en el cliente con el decodificador
  integrado (`src/core/image-resize.js`, solo `node:zlib`, sin dependencias);
  los demás formatos usan el hook del host:

  ```js
  createAgent({
    provider,
    limits: { attachmentImageMaxEdge: 1280 },
    attachmentImageResizer: async (bytes, info) => miReduccion(bytes, info),
  });
  ```

  Si nada puede reducirlo, la imagen se envía tal cual con
  `ATTACHMENT_IMAGE_UNRESIZED` — el kit nunca pierde el adjunto en silencio.
  Al reducir, `ATTACHMENT_IMAGE_DOWNSCALED` lleva dimensiones y bytes
  antes/después.
- `statusReason: "repeat_abort"`: el abort de Ollama por bucle de tokens
  (`token repeat limit reached`) llega tipado (`PROVIDER_REPEAT_ABORT`, no
  reintentable a ciegas) en vez de colar como `PROVIDER_UNAVAILABLE`.
- El perfil de modelo deriva `attachmentImageMaxEdge: 1280` para las clases
  `tiny`/`small` con `vision: supported` en host CPU-only y lo documenta en
  `notes[]` (incluida la preferencia de temperatura baja — el default no se
  cambia, la decisión es del host).
- **Cantidad también importa**: con modelos tiny/small de visión en CPU,
  6-8 adjuntos por turno ya están en el borde de degeneration del encoder
  (medido: 8 fotogramas galimatían, 5 fotogramas del mismo turno OK). El tope
  `maxAttachmentsPerMessage` evita el truncado, no la degeneration — la guía
  para hosts es pedir/reunir ≤6 imágenes por turno cuando el modelo sea ≤3B.
- **Aislamiento de adjuntos por turno (issues #27/#28)**: `send({
  attachmentIsolation: true | "strict" })` (opt-in; default off). `true`
  inyecta al final de los mensajes una nota de sistema reforzada — "la única
  imagen que puedes ver es la adjunta a ESTE mensaje; IGNORA cualquier
  descripción de imágenes del historial o el resumen, son de OTRO turno" —
  cuando el turno trae adjuntos aceptados. `"strict"` (issue #28, medición
  <1B: la nota sola no bastaba) **además retira del contexto** la respuesta que
  describió un adjunto de un turno anterior (marcador acotado; el historial
  persistido no se toca). Medido con lfm3-omni:2b (turnos 314/318) y
  qwen3.5:0.8b (turnos 342-354): sin aislamiento, el modelo describe la imagen
  actual con datos de adjuntos MENCIONADOS en el historial (el historial nunca
  reenvía imágenes, pero sí sus descripciones en texto). Medición y diseño:
  `docs/ADAPTADORES.md`.
- **Hilos nativos (issue #30)**: `send({ threadId })` (string opaco; ausente =
  comportamiento histórico) da contexto POR HILO sobre una base compartida —
  cadenas de "Responder"/topics de Telegram, Slack threads, tickets. Un turno
  con `threadId` commitea al **overlay** de ese hilo y ve la base **como
  resumen** + los crudos de SU hilo; los crudos de otros hilos nunca entran
  (medido issue #28: un scope plano + notas mezclaba hilos en <1B). Varios
  hilos paralelos por scope; `threadId` no asume ser por usuario.
  `session.threadClose(threadId)` (o `runtime.threadClose(scopeId, threadId)`)
  pliega el hilo en la base y libera sus crudos. El overlay compacta solo
  (mismos triggers que la base) y `exportState`/import lo conservan. Diseño,
  matices y límites: `docs/ADAPTADORES.md`.
- `RESPONSE_STUCK_REPEAT`: warning cuando el texto final es idéntico
  (normalizado) a la respuesta assistant más reciente del historial — el bucle
  de respuesta atrapada llega al contrato sin que el host tenga que difear su
  propio almacenamiento.
- **Histéresis de compactación**: la automática apunta al 80 % del objetivo de
  mensajes/tokens (antes apuntaba exacto al límite y re-disparaba —y
  re-derivaba el resumen— cada turno). `SUMMARY_DERIVED` lleva `details` con
  `summaryChars`, `compactedEntries` y `activeEntries`: cuánto del contexto es
  resumen vs historial real.

## Transporte del turno: reintentos, continuaciones y cambio de modelo (issue #15)

Cinco mecánicas que todo host con modelos pequeños reimplementaba: reintento
de turnos sin texto entregable, recorte del presupuesto con adjuntos grandes,
continuación de código truncado, cambio de modelo por conversación y sondeo de
capacidades. Las cinco son **opt-in**: con los defaults el comportamiento es
el histórico.

```js
import { createAgent, createRuntime, createOllamaProvider, kitCapabilities } from "@rdsslab/agentkit";

const agent = createAgent({
  provider,
  limits: {
    emptyRetries: 1,                // K-A: reintento si el turno no deja texto
    autoTimeoutByAttachments: true, // K-B: presupuesto 150 s con adjuntos >200 kB
    continuations: 1,               // K-C: cerrar código truncado con continuación
  },
});

const runtime = createRuntime({
  provider,
  // K-D: fábrica de providers por modelo para runtime.switchModel
  createProvider: ({ model }) => createOllamaProvider({ baseUrl, model }),
});
await runtime.switchModel(scopeId, { model: "qwen2.5:3b-instruct", keepHistory: true });

kitCapabilities(); // K-E: capacidades declaradas del kit
```

- **K-A `limits.emptyRetries`** (default `0`): si el turno viene vacío
  (`EMPTY_RESPONSE` / `statusReason:"empty"`) o, con `garbledText:"warn"`,
  marcado `RESPONSE_GARBLED`, se reintenta con una consigna neutra y solo se
  entrega si el segundo intento es legible. El warning `RESPONSE_RETRIED`
  reporta `{ attempts, trigger, recovered }`. Si el reintento falla (error de
  provider o timeout), vale el comportamiento previo (D-08); la cancelación
  del usuario siempre se propaga. Tope: 5.
- **K-B `limits.autoTimeoutByAttachments`** (default `false`): con adjuntos
  que superen 200 kB —los que de verdad se envían, tras el gate de visión— el
  presupuesto del turno se recorta a 150 s. Evidencia del integrador: foto de
  450 kB + `lfm3-omni:2b` → `TURN_TIMEOUT` a los 240 s y usuario sin
  respuesta. Solo **baja** el presupuesto (nunca lo sube) y avisa
  `TIMEOUT_REDUCED` con `{ attachmentBytes, thresholdBytes, requestedMs, timeoutMs }`.
- **K-C `limits.continuations`** (default `0`): si la respuesta termina en
  código sin cerrar (valla de código sin cierre o corchetes `(){}[]`
  desequilibrados dentro de la región de código), se pide continuación hasta
  cerrar; el texto final es parcial + continuaciones (tope: 5). El warning
  `RESPONSE_CONTINUED` reporta `{ attempts, resolved, reasons }`. La
  detección (`detectCodeTruncation`) solo mira forma, no contenido: en duda,
  no interviene.
- **K-D `runtime.switchModel(scopeId, { model, keepHistory, provider, limits })`**: el provider
  lleva el modelo y su capacidad de visión, así que cambiarlo exige una
  instancia nueva: la fabrica `createProvider({ model })` de `createRuntime`
  (o se pasa explícita en la opción `provider`). Con `keepHistory: true`
  (default) la conversación sigue viva — re-fit de contexto D-05, override de
  provider por scope y fingerprint nuevo persistido, así que el cambio
  sobrevive a eviction+recarga sin `SESSION_RESET`. Con `keepHistory: false`
  el scope se borra (memoria + store) y la próxima sesión arranca limpia.
  Lanza `PROVIDER_BUSY` si hay un turno en vuelo. `limits` (issue #22)
  re-ajusta el presupuesto del scope en el mismo paso —sin él la sesión
  conserva el `timeoutMs` del modelo anterior—; se fusiona sobre los vigentes,
  sobrevive a la recarga y no resetea la conversación. Contrato completo en
  `docs/ADAPTADORES.md`.
- **K-E `kitCapabilities()`**: capacidades **declaradas** del kit
  (`statusReason`, `garbledText`, `searchIntent`, `attachmentOverflow`,
  `sources`, `emptyRetries`, `switchModel`, …) como booleanos estables. Más
  fiable que sondear `resolveLimits({})` por valor: un default que cambia
  (como `finalAnswerWithoutTools` en 1.8.0) ya no rompe la sonda.

## Tools opcionales (`tools/`, código de producción fuera del núcleo)

| Tool | Descripción |
|---|---|
| `calculator` | Aritmética exacta con fracciones BigInt (sin punto flotante) |
| `run_command` | Ejecución de binarios, allowlist **vacía por defecto**, sin shell jamás, scrubbing de secretos |
| `web_search` | Búsqueda web (Bing por defecto, sin API key) con interfaz inyectable + guard SSRF. SearXNG recomendado para uso real. |
| `fetch_page` | Lee una URL pública (SSRF guard) y extrae texto/fragmentos relevantes. |
| `create_file` | Artefactos con el contrato del núcleo (checksum real) |
| `mcp` | Puente MCP: consume servidores MCP remotos (Streamable HTTP) o locales (stdio) y los expone como tools nativas del núcleo |
| `speech/whisper-local` | STT (audio→texto) con [rdsslab/whisper-local](https://github.com/rdsslab/whisper-local) (Docker: `edwinspire/whisper-local`) |
| `speech/supertonic-tts` | TTS (texto→audio) con [rdsslab/supertonic-tts-local](https://github.com/rdsslab/supertonic-tts-local) (Docker: `edwinspire/supertonic-tts`) |
| `media/frames` | Video → fotogramas acotados + audio → transcripción (STT inyectado), estrategia declarada (`frames`/`frames+stt`) |

### Servidores MCP (`tools/mcp/`)

El puente MCP convierte las tools de **cualquier servidor MCP** — remoto por
Streamable HTTP o local por stdio — en tools nativas del núcleo: misma
validación ajv, mismos permisos (`allow/deny/ask` con reglas por recurso
`mcp:servidor:tool`), mismos límites y auditoría. Depende del SDK oficial
(`@modelcontextprotocol/sdk`); el núcleo sigue sin tocarlo (regla §11.7,
allowlist en `tests/architecture.test.js`).

```js
import { createMcpTools } from "@rdsslab/agentkit/tools/mcp/index.js";

// Remoto (DeepWiki, solo lectura, sin auth):
const wiki = await createMcpTools({ server: "deepwiki", url: "https://mcp.deepwiki.com/mcp" });
// Local (OpenFusionAPI en esta máquina, su gateway MCP por app):
const ofapi = await createMcpTools({ server: "ofapi", url: "http://127.0.0.1:3000/api/demo/mcp/server/dev" });
// Local por stdio (servidor MCP ejecutable):
// const fs_ = await createMcpTools({ server: "fs", command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"] });
// Con auth: headers: { Authorization: `Bearer ${token}` } — nunca se loguea.

const agent = createAgent({
  provider: createOllamaProvider({ model: "qwen3.5:4b", options: { num_ctx: 4096 } }),
  tools: [...wiki.tools],   // cada tool llega como {server}__{nombre}, p. ej. deepwiki__read_wiki_structure
  limits: { maxToolRounds: 4 },
});
// wiki.close() al apagar: el transporte stdio dueña de un proceso hijo lo libera.
```

Mapeo del contrato: `inputSchema` → `parameters` (validación ajv intacta),
`annotations` MCP → `readOnly/destructive/openWorld` (hints que gobiernan
paralelización y reintentos; sin hints el puente es conservador),
`isError` → payload `{ error }` estructurado (el modelo lee el motivo y puede
corregir; no quema el turno). Los nombres se sanea a `^[a-z_][a-z0-9_]{0,63}$`
con prefijo del servidor — un servidor MCP nunca puede ensombrecer una tool
nativa ni a `ask_user`. Con `maxTools` (32 por defecto) se acota el menú que
llega a la ventana de contexto. Demo: `node demo/demo-11-mcp.mjs`.

### El contexto que Ollama sirve DE VERDAD (instancia cargada)

Ollama reutiliza el modelo ya cargado aunque el request pida más `num_ctx`: si
otra herramienta (o un arranque anterior) lo cargó a 4096, todo prompt de 5000
tokens recibe `HTTP 400 "request (N tokens) exceeds the available context size
(4096 tokens)"` hasta que alguien descargue el modelo. El kit no puede evitarlo
(es el servidor), pero ya no lo disfraza:

- **Código estable**: ese 400 llega al envelope como
  `PROVIDER_CONTEXT_OVERFLOW` (recoverable) con
  `details: { httpStatus, requestedTokens, servedTokens }` — el host decide
  compactar/reintentar sin parsear prosa. Cualquier otro fallo HTTP del
  provider lleva también `details.httpStatus`.
- **`provider.loadedContext()`**: el contexto de la instancia REALMENTE
  cargada (`GET /api/ps`), no el máximo del modelo (`/api/show`). Devuelve
  `{ loaded, contextLength, model }`; nunca lanza.
- **`provider.ensureContext(numCtx)`**: si lo servido es menor que lo pedido,
  descarga el modelo (`POST /api/generate` con `keep_alive: 0`, el equivalente
  HTTP documentado de `ollama stop`); la siguiente llamada lo recarga ya con el
  `num_ctx` pedido. Devuelve `{ reloaded, servedContext }`.
- **Autocura opcional**: `createOllamaProvider({ contextMismatch: "reload" })`
  detecta el 400 de contexto, descarga el modelo y reintenta UNA vez sola.
  Default `"error"`: mapea y no toca nada (comportamiento predecible; la cura
  agresiva es decisión del host).

```js
const provider = createOllamaProvider({ model: "lfm3-omni:2b", options: { num_ctx: 32768 } });
const served = await provider.loadedContext();      // { loaded: true, contextLength: 4096, ... }
if (served.loaded && served.contextLength < 32768) await provider.ensureContext(32768);
```

### Fábrica con baterías incluidas (`tools/batteries.js`)

Para no cablear cada tool a mano, `createBatteriesTools` / `createBatteriesAgent` / `createBatteriesRuntime` (este último en `compose/batteries-runtime.js`)
registran las tools estándar según configuración. Las que requieren
parametrización/infra externa quedan **desactivadas** si no se configuran: no se
registran (el modelo no las ve). Tras el incidente 1.2.x→1.3.0 (el movimiento de
`createBatteriesRuntime` rompió los imports estáticos de los hosts),
`compose/batteries-runtime.js` es el **entry point único del dominio**: también
re-exporta `createBatteriesTools` y `createBatteriesAgent`, así un import desde
ese módulo sobrevive a futuras reubicaciones.

```js
import { createOllamaProvider } from "@rdsslab/agentkit";
import { createBatteriesAgent } from "@rdsslab/agentkit/tools/batteries.js";

const agent = createBatteriesAgent({
  provider: createOllamaProvider({ model: "qwen3.5:4b" }),
  // activas por defecto: calculator, webSearch, fetchPage, createFile
  webSearch: { /* opciones de createWebSearchTool */ }, // o false para desactivar
  runCommand: { allowedBinaries: ["ls", "uname"] },     // opt-in (requiere config)
  speak: { baseUrl: "http://127.0.0.1:8001", voice: "F1" },      // opt-in
  transcribeAudio: { baseUrl: "http://127.0.0.1:8080" },         // opt-in
  // clarification: true (default) => ask_user también queda registrada
});
```

Para un bot/host multi-conversación (Telegram, Slack, etc.) usa `createBatteriesRuntime` (no `createBatteriesAgent`):

```js
import { createOllamaProvider, createFileStore } from "@rdsslab/agentkit";
import { createBatteriesRuntime } from "@rdsslab/agentkit/compose/batteries-runtime.js";

const runtime = createBatteriesRuntime({
  provider: createOllamaProvider({ model: "qwen3.5:4b" }),
  store: createFileStore({ dir: "./state" }),
  limits: "auto", // timeout derivado del modelo/host que el provider ya conoce
  // misma config de tools:
  runCommand: { allowedBinaries: ["ls"] },
  speak: { baseUrl: "http://127.0.0.1:8001" },
  hooks: { onEvent: (e) => console.log(e.type, e.scopeId) },
});

const { envelope, deduped } = await runtime.send({ scopeId: String(chatId), messageId: String(msgId), text });
// runtime.send() devuelve { envelope, deduped, replayable, scopeId } (NO el envelope directo).
```

- `true` activa con defaults (para tools sin config externa); `false`/`null` desactiva.
- `runCommand`, `speak` y `transcribeAudio` requieren un objeto de configuración (o un `speaker`/`transcriber` ya construido); si no se pasan, quedan fuera.
- `createBatteriesTools(config)` devuelve solo el array de tools, útil con `createAgent`/`createRuntime` o dentro de `createAgentFor(scopeId)` (que debe devolver opciones, no un Agent).
- `limits: "auto"` deriva los timeouts del modelo/host conocidos en memoria; `createBatteriesRuntimeAsync` refresca antes la detección Ollama (auto completo, *best-effort*). Ver la sección de timeouts.

### `web_search` (Bing por defecto, SearXNG recomendado)

Por defecto usa scraping público (Bing, con fallback a DuckDuckGo). Es conveniente pero puede bloquearse por anti-bot. Para uso confiable —y sobre todo **para citar**— se recomienda **SearXNG** local (self-hosted, sin API key, JSON):

```js
import { createWebSearchTool, searxngSearch, bingSearch, autoWebSearch } from "@rdsslab/agentkit/tools/web-search/index.js";

// Recomendado (SearXNG local)
const web = createWebSearchTool({ search: (q) => searxngSearch({ baseUrl: "http://127.0.0.1:8888", ...q }) });

// Por defecto (sin config): auto scraping (Bing → DuckDuckGo)
const webDefault = createWebSearchTool(); // usa autoWebSearch por defecto

// La interfaz inyectable recibe el contexto de tool como 2º argumento
// (scopeId/sessionId/messageId/callId/signal): útil para cachear por scope o
// capturar resultados (p. ej. validación de fuentes citadas) sin envolver la tool.
const captura = new Map(); // scopeId → resultados del último search
const webConCaptura = createWebSearchTool({
  search: async (input, ctx) => {
    const out = await searxngSearch({ baseUrl: "http://127.0.0.1:8888", ...input });
    if (ctx?.scopeId) captura.set(ctx.scopeId, out.results);
    return out;
  },
});
```

Nota: además del provider, los resultados estructurados de `web_search` (`output: "json"`) llegan al consumidor como bloque `json` del envelope (`block.tool === "web_search"`), así que la captura post-turno por mensaje también es posible sin envolver nada.

**Citas y wrappers de Bing (1.7.0).** Bing devuelve los resultados orgánicos envueltos en `https://www.bing.com/ck/a?...&u=a1<base64url>`; ese wrapper responde **200 con una página de redirección JavaScript sin contenido**, así que citarlo no sirve y `fetch_page` no obtiene nada (el modelo acaba repitiendo la búsqueda y agotando rondas). El extractor los desenvuelve al destino real y descarta los wrappers sin destino válido; si Bing se queda sin resultados utilizables, `autoWebSearch` cae a DuckDuckGo. Aun así, para producción y citas fiables: SearXNG o `httpJsonSearch`.

SearXNG: habilitar `format: json` en `settings.yml` y exponerlo solo en localhost.

### `speak` (texto a audio, Supertonic TTS)

Requiere un servidor Supertonic TTS corriendo (ver repo de Docker arriba). La tool devuelve un artefacto de audio (el host confirma la entrega).

```js
import { createSupertonicSpeaker, createSpeakTool } from "@rdsslab/agentkit/tools/speech/supertonic-tts/index.js";

const speak = createSpeakTool({
  speaker: createSupertonicSpeaker({ baseUrl: process.env.AGENTKIT_SUPERTONIC_URL ?? "http://127.0.0.1:8001" }),
});
```

### `transcribe_audio` (audio a texto, Whisper local)

Requiere un servidor whisper-local corriendo. La transcripción se hace sobre adjuntos vinculados por el host (el modelo no puede inventar rutas).

```js
import { createWhisperLocalTranscriber, createTranscribeAudioTool } from "@rdsslab/agentkit/tools/speech/whisper-local/index.js";

const transcribe = createTranscribeAudioTool({
  transcriber: createWhisperLocalTranscriber({
    baseUrl: process.env.AGENTKIT_WHISPER_URL ?? "http://127.0.0.1:8080",
    apiKey: process.env.AGENTKIT_WHISPER_API_KEY ?? null, // opcional
  }),
});
```

### `media/frames` (video → fotogramas + audio)

Helper del host (no es una tool del modelo): extrae fotogramas acotados con `ffmpeg` y opcionalmente transcribe audio con un STT inyectado. Útil para modelos con visión cuando el input es video.

```js
import { createVideoFrameExtractor, prepareVideoAttachments } from "@rdsslab/agentkit/tools/media/frames/index.js";

const extractor = createVideoFrameExtractor({ maxFrames: 4, width: 512 });
const extracted = await extractor.extractFrames({ data: videoBytes, mimeType: "video/mp4" });
const { attachments, contextText } = prepareVideoAttachments(extracted, { label: "video.mp4" });
// enviar attachments + contextText en session.send(...)
```

## Evaluación

```bash
node scripts/eval.mjs --provider scripted --suite core.v1 --output results/          # offline
node scripts/eval.mjs --provider ollama --model qwen3.5:4b --suite core.v1 --output results/   # live opt-in
node scripts/compare.mjs results/…/<run-a> results/…/<run-b> --output results/       # comparar
```

Corpus versionado (`eval/core.v1.json`): 23 casos en 11 familias (español e
inglés). Resultados inmutables con manifiesto; el comparador marca cambios de
modelo/dataset. Ver `eval/README.md` y los resultados medidos en
`docs/PASO7_INFORME_ENTREGA.md`.

## CLI interactivo de pruebas

```bash
node scripts/cli.mjs --provider ollama --model qwen3.5:4b --tools calculator,web_search
node scripts/cli.mjs --provider ollama --model qwen3.5:4b --ask "¿Cuánto es 7*6?"
node scripts/cli.mjs --analyze results/cli/<log>.jsonl      # análisis del log
```

El timeout del turno va con `--timeout-ms auto` (por defecto): se deriva del
perfil del modelo detectado (240 s para un 0.8B, 600 s para un 4B en CPU…);
un entero (`--timeout-ms 120000`) lo fija explícito. El log de sesión registra
los límites resueltos.

REPL con `you>`: muestra `status`, texto, uso de **tools verificado por turno**
(🔧 ok/✖ código + duración), artefactos **guardados en disco** (el CLI actúa
como consumidor y confirma la entrega), warnings y usage. Comandos:
`/tools` (capacidades efectivas), `/history`, `/exit`. Cada sesión queda en un
**log JSONL** (`results/cli/…`, gitignored) con config + eventos del harness +
envelope completo por turno — analyzable con jq o con `--analyze`, que reporta
uso de tools, histograma de warnings y oportunidades de mejora (tools
alucinadas, respuestas vacías, timeouts). Herramientas disponibles por flag:
`--tools calculator,create_file,web_search,run_command,speak,transcribe_audio`
(`run_command` requiere `--allow-binaries`, vacía = inerte).

## Seguridad (resumen — detalles en `docs/SECURITY.md`)

- El núcleo no hace red salvo al endpoint del proveedor: sin disco, shell ni
  herramientas privilegiadas por defecto.
- Las tools se autorizan por reglas del host; el modelo no puede
  auto-autorizarse; una tool alucinada nunca se convierte en ejecución.
- Contenido de tools/web/adjuntos = datos no confiables; eventos
  metadata-only; secretos jamás en logs ni errores.
- `AbortSignal` no garantiza detener handlers que lo ignoren: los efectos
  externos requieren controles propios del host.

## Runbook de operación

**SearXNG fijado a localhost (búsqueda web live):**
```bash
docker rm -f searxng 2>/dev/null || true
docker run -d --name searxng --restart unless-stopped \
  -p 127.0.0.1:8888:8080 searxng/searxng:latest
# Habilitar JSON dentro del contenedor (si falta) y reiniciar:
docker exec searxng sh -c "grep -q 'json' /etc/searxng/settings.yml || cat >> /etc/searxng/settings.yml <<'Y'
search:
  formats:
    - html
    - json
Y"
docker restart searxng && sleep 5
curl -s "http://127.0.0.1:8888/search?q=test&format=json" | head -c 120
```
Para producción local, montar un volumen en `/etc/searxng` y pin la imagen por digest (`docker inspect --format='{{index .RepoDigests 0}}' searxng/searxng:latest`).

**Límites de sesión (Paso 3):** `maxTurnsPerSession`, `maxToolCallsPerSession` y
`maxWallClockMsPerSession` (todos opcionales, `null` = desactivado). Al exceder
se devuelve un envelope `failed` con `error.code`:
`SESSION_LIMIT_TURNS`, `SESSION_LIMIT_TOOL_CALLS` o
`SESSION_LIMIT_WALLCLOCK`. Los contadores se exponen en
`session.exportState().sessionUsage`.

**Leer logs de una sesión CLI:**
```bash
node scripts/cli.mjs --analyze results/cli/<proveedor>/<modelo>/<run>.jsonl
```
El log JSONL incluye versión, proveedor/modelo, herramientas, límites, y los
códigos de warning/error por turno. Nunca contiene secretos ni argumentos de
tools.

**Modelo de prueba recomendado:** `qwen3.5:0.8b` (el más pequeño, ~1,3 GB) es
el más rápido y barato para iterar; `qwen3.5:4b` es el de referencia. No cargar
dos modelos a la vez en Ollama en este host (i3, 7,5 GB RAM).

## Documentación

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — módulos, dependencias y loop.
- [`docs/ORQUESTACION.md`](docs/ORQUESTACION.md) — maestro orquestador + agentes especialistas delegados (`createOrchestrator`/`createDelegateTool`, eventos `delegate.*`, límites).
- [`docs/DECISIONS.md`](docs/DECISIONS.md) — decisiones de diseño con justificación.
- [`docs/SECURITY.md`](docs/SECURITY.md) — límites y responsabilidades del host.
- [`docs/MIGRATION_FROM_V0.md`](docs/MIGRATION_FROM_V0.md) — qué se conservó, portó y descartó del repo previo.
- [`docs/PASO7_INFORME_ENTREGA.md`](docs/PASO7_INFORME_ENTREGA.md) — informe honesto de entrega (§13).

## Licencia y atribución

MIT (véase `LICENSE`). Proyecto previo y motor de cálculo: rdsslab/libAgentKit.
`whisper-local` y `supertonic-tts` son proyectos propios empaquetados en
Docker (MIT; pesos de Supertonic 3 bajo OpenRAIL-M dentro de la imagen).
