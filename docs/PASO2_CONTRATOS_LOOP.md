# Paso 2 — Contratos, loop y límites de seguridad

> Normativo para la implementación. Marco:
> `guide/instrucciones_agente_libAgentKit_desde_cero_v2.md` (§5, §6, §7, §11).
> Continuación de `docs/PASO1_INVENTARIO_PREVIO.md`. Todo ejemplo JSON es de
> forma, no de valores: los tamaños y hashes se calculan siempre de los bytes.

---

## 1. Decisiones de diseño explícitas

Cada decisión se lista con su justificación; contradecir alguna exige
actualizar este documento primero.

| # | Decisión | Justificación |
|---|---|---|
| D-01 | **Concurrencia: rechazar.** Un segundo `send()` sobre la misma sesión mientras hay un turno activo falla con `SESSION_CONCURRENT` | §5 pide rechazar o serializar explícitamente; rechazar es determinista y no esconde colas al host |
| D-02 | **Commit atómico al final del turno.** El envelope que se devuelve al consumidor es el MISMO objeto que se confirma en el historial (referencias compartidas); nada se reescribe después. **1.7.4:** el host puede pasar `confirm(envelope)` — si lo rechaza, la entrada del asistente **no** se commitea y el envelope avisa `RESPONSE_REJECTED`. El envelope devuelto sigue siendo idéntico a lo comunicado: la no-commit es una decisión explícita del host, no un post-proceso silencioso | §5: «el resultado definitivo persistido no debe diferir silenciosamente del comunicado». Sin post-proceso silencioso (lección de `response-repair/cleaner` del repo previo) |
| D-03 | **Pregunta aclaratoria = tool integrada `ask_user`.** El modelo la llama como cualquier tool; su ejecución termina el turno con `needs_input`. Sin detección léxica de preguntas | §4 prohíbe reglas léxicas de intención; hereda el mecanismo probado `request_user_input` del repo previo. Es desactivable por el host |
| D-04 | **Cambio de proveedor con turno activo: rechazar** con `PROVIDER_BUSY` | §11.4 exige elegir rechazar o esperar; rechazar es el contrato más simple de razonar para el host |
| D-05 | **Encogimiento de contexto al cambiar proveedor:** compactar; si aún no cabe, fallar con `CONTEXT_OVERFLOW`. Nunca truncado silencioso | §11.4: «no truncar silenciosamente información crítica» |
| D-06 | **Historial crudo del host:** se valida (IDs, orden, roles, referencias); los mensajes `tool` deben conservar `tool_call_id` o se rechazan con `HISTORY_INVALID` | §11.2 + fix H16 del repo previo (payload inválido para OpenAI) |
| D-07 | **Capacidad ausente ≠ error.** Imagen para modelo sin visión → el adjunto se omite, warning `CAPABILITY_UNSUPPORTED` y nota explícita al modelo; nunca fingir análisis | §11.4/§13: degradación explícita con comportamiento verificable |
| D-08 | **Rondas agotadas ≠ fallo.** `maxToolRounds` agotado → `status: "completed"` con warning `TOOL_LIMIT_ROUNDS` y el último texto del modelo (posible respuesta parcial vacía → warning `EMPTY_RESPONSE`) | §5 pide definir si una respuesta parcial es válida: lo es, y se declara |
| D-09 | **Reintentos:** ninguna tool se reintenta automáticamente salvo que el host la declare `idempotent: true` y defina política. Los errores de proveedor de red sí pueden reintentarse (máx. 2, solo lectura del turno) | §5: no reintentar efectos secundarios |
| D-10 | **Export/import:** `state` y `history` son mutuamente excluyentes → error `STATE_AND_HISTORY` (sin precedencia silenciosa); `system`/`tools` sí pueden sobrescribirse sobre `state` y queda documentado | §11.2 pide reglas claras de precedencia |
| D-11 | **Uso de tokens:** solo lo que reporte el proveedor (`usage` con `reportedBy`); si no hay reporte, `usage: null`. Nunca inventar métricas | §5: «usage puede ser desconocido; no inventes métricas» |
| D-12 | **Bloques `json`:** solo aparecen si una tool declara `output: "json"` y su resultado serializa. Prosa del modelo que «parece» JSON es `text` | §11.3: sin adivinanzas para el consumidor |
| D-13 | **Cancelación:** `AbortSignal` cancela el turno → `status: "cancelled"`; el usuario queda en el historial, la respuesta parcial no. Lo no comunicable va en warnings. Los efectos externos de handlers siguen siendo responsabilidad del host | §5/§9: AbortSignal no garantiza detener handlers que lo ignoren |
| D-15 | **Andamiaje del host por canal propio (1.7.4).** `send({ hostPrefix })` llega al modelo en SU turno (antepuesto al texto, separado por `---`) pero no se persiste como conversación: la entrada del usuario guarda el texto limpio y el prefijo viaja como metadato (`entry.hostPrefix`, para auditoría). Nunca entra en resúmenes ni se reinyecta en turnos futuros | Issue #4/2d: hornear el andamiaje en el texto del usuario lo convertía en OBJETIVO/CLAVES del resumen y en orden permanente. El canal separado lo vuelve efímero por contrato |
| D-16 | **Rechazo en commit opt-in (1.7.4).** `confirm(envelope)` solo aplica a turnos con respuesta final (`completed`); `ask_user`/`cancelled`/`failed` siguen su propio ciclo. Si el hook lanza, se trata como rechazo explícito (warning con `details.threw: true`), nunca como `failed` a posteriori | Issue #3/1e: sin gancho, el contenido rechazado por el host se compactaba como un hecho más. El rechazo del host debe poder llegar al kit ANTES del commit |

## 2. API pública (superficie mínima)

```js
import {
  createAgent,
  createOllamaProvider,
  createOpenAICompatibleProvider,
} from "@rdsslab/agentkit";

const agent = createAgent({
  provider: createOllamaProvider({ baseUrl: "http://127.0.0.1:11434", model: "qwen3.5:4b" }),
  tools: [searchTool],                 // tools por defecto para las sesiones
  limits: { maxToolRounds: 4, timeoutMs: 60_000 },
  clarification: true,                 // registra la tool integrada `ask_user` (D-03)
  onEvent,                             // instrumentación opcional (metadata-only)
});

const session = agent.createSession({
  id: "host-supplied-id",              // opaco; si falta, se genera
  conversationId: "conversation-1",    // por defecto = id o generado
  system: "Eres un asistente útil y honesto.",
  history: [/* importado, validado (D-06) */],
  // state: {...},                     // alternativo a history (D-10)
  summary: null,                       // resumen importado = contexto derivado
  tools: null,                         // override de sesión; null = hereda agente
  limits: null,                        // override de límites
  thread: { policy: "warn", maxDepth: 16, resolveExternal: null },
  onEvent,
});

const result = await session.send({
  messageId: "host-supplied-message-id", // opaco; si falta, se genera
  text: "…",
  replyToMessageId: "assistant-m-2",     // opcional (§11.1)
  attachments: [],                       // imagen/texto según capacidades
  signal,                                // AbortSignal opcional
});

await session.setProvider(providerConfig); // §11.4 (D-04, D-05)
await session.compact({ reason: "manual" }); // §11.2
const state = session.exportState();        // versionado, sin secretos
const caps = session.capabilities();        // efectivas, con fuente
const pending = session.pendingQuestion();  // pregunta vigente o null
```

Reglas de herramientas (§5): la configuración de **sesión prevalece** sobre la
de agente; el modelo **no puede** autorizarse herramientas; la lista efectiva
queda fija al inicio del turno.

## 3. Envelope del resultado (versión 1)

```jsonc
{
  "version": 1,
  "status": "completed",              // completed | needs_input | failed | cancelled
  "conversationId": "conversation-1",
  "messageId": "assistant-m-2",       // estable, referenciable después (§11.1)
  "inReplyToMessageId": "user-m-1",   // ID interno al que responde (o null)
  "content": [ /* bloques, §4 */ ],
  "toolExecutions": [ /* §6 */ ],
  "warnings": [ /* §7 */ ],
  "usage": null,                       // o §8
  "error": null                        // o §9 (obligatorio si status=failed)
}
```

- `content` es la **única** fuente de salida para el consumidor; no existen
  campos paralelos `text`/`artifacts` que puedan desincronizarse (§11.3).
- El envelope se construye una vez por turno (D-02).

## 4. Bloques de contenido (esquemas exactos)

```jsonc
// texto (el único tipo que el modelo produce libremente)
{ "type": "text", "text": "Aquí está el resultado." }

// JSON real, solo si una tool lo declara (D-12)
{ "type": "json", "value": { "ok": true }, "tool": "calculator" }

// artefacto pequeño: contenido inline (base64) + checksum de los bytes
{
  "type": "artifact",
  "artifactId": "a-1",
  "filename": "index.html",          // saneado, sin rutas ni ".." (§6)
  "mimeType": "text/html",           // explícito, nunca inferido de la extensión
  "sizeBytes": 125,
  "transfer": { "mode": "inline", "encoding": "base64",
                "checksum": { "algorithm": "sha256", "value": "<hex>" } },
  "content": "<base64 de los bytes>"
}

// artefacto grande: sin contenido aquí; partes por eventos (§10)
{
  "type": "artifact",
  "artifactId": "a-2", "filename": "report.pdf", "mimeType": "application/pdf",
  "sizeBytes": null,                  // null hasta el manifiesto final
  "transfer": { "mode": "chunked", "protocolVersion": 1, "chunkSize": 524288 }
}

// pregunta (status = needs_input)
{
  "type": "question",
  "questionId": "q-1",
  "text": "¿Para qué ciudad quieres el pronóstico?",
  "options": ["Quito", "Guayaquil"],  // opcional; null = solo texto libre
  "freeText": true,
  "resumeState": { /* opaco, generado por el núcleo */ }
}
```

Los bloques pueden combinarse y repetirse (texto + N archivos). `needs_input`
incluye exactamente un bloque `question`. Un archivo JSON es un `artifact` con
su MIME; no se convierte automáticamente en bloque `json`.

**Reanudación (§5):** el host responde con
`session.send({ replyToMessageId: <messageId del mensaje de la pregunta>, … })`.
Si la sesión tiene pregunta pendiente y llega un mensaje que NO la responde, la
pregunta se cancela con warning `QUESTION_EXPIRED` y el turno continúa como
normal. `pendingQuestion()` permite consultarla; ninguna promesa queda abierta.

## 5. Mensaje de entrada

```jsonc
{
  "messageId": "user-m-1",             // opaco, host o generado
  "conversationId": "conversation-1",  // lo fija la sesión; el input no lo cambia
  "role": "user",
  "content": "…",                      // texto; Unicode intacto (§11.7)
  "createdAt": "2026-12-05T10:00:00Z", // opcional
  "replyToMessageId": "assistant-m-0", // opcional (§11.1)
  "attachments": [ { "kind": "image", "data": <bytes>, "mimeType": "image/webp",
                     "name": "map.webp" } ]
}
```

Los metadatos del canal (chat_id de Telegram, etc.) viven en el host: el
contrato es neutral y no interpreta formatos de canal (§11.1).

## 6. Ejecuciones de herramientas (metadatos)

```jsonc
{ "callId": "c-1", "tool": "web_search", "round": 1, "ok": true,
  "durationMs": 120, "resultBytes": 300, "error": null }
// en error: { "ok": false, "error": { "code": "TOOL_EXECUTION_ERROR", "message": "…" } }
```

Por defecto **no** incluyen argumentos ni resultados (privacidad, §9); el host
puede pedir `events: "full"` por sesión, y aun así los handlers no deben
colocar secretos en los argumentos. Las ejecuciones son metadatos acotados,
no prueba automática de éxito de la tarea (§11.3).

## 7. Warnings y errores: códigos estables

| Código | Dónde | Recuperable |
|---|---|---|
| `INPUT_INVALID` | error | no (error del host) |
| `INPUT_TOO_LARGE` | error | no |
| `SESSION_CONCURRENT` | error | sí (reintentar tras el turno activo) |
| `PROVIDER_BUSY` | error | sí (D-04) |
| `PROVIDER_UNAVAILABLE` | error | sí |
| `PROVIDER_TIMEOUT` | error | sí |
| `PROVIDER_PROTOCOL` | error | sí (respuesta malformada) |
| `CONTEXT_OVERFLOW` | error | sí (compactar o sesión nueva) |
| `HISTORY_INVALID` / `STATE_INVALID` / `STATE_AND_HISTORY` | error | no (host) |
| `THREAD_REFERENCE_MISSING` | warning | — (§11.1) |
| `THREAD_REFERENCE_FOREIGN` | warning | — (sin exponer contenido ajeno) |
| `THREAD_REFERENCE_COMPACTED` | warning | — |
| `CAPABILITY_UNSUPPORTED` | warning | — (adjunto omitido, D-07) |
| `TOOL_UNKNOWN` / `TOOL_NOT_AUTHORIZED` / `TOOL_SCHEMA_INVALID` | resultado→modelo + warning | — |
| `TOOL_ARGS_TOO_LARGE` / `TOOL_RESULT_TOO_LARGE` | warning (acotado/truncado) | — |
| `TOOL_EXECUTION_ERROR` | resultado→modelo + warning | según handler |
| `TOOL_LIMIT_ROUNDS` / `EMPTY_RESPONSE` | warning (D-08) | — |
| `QUESTION_EXPIRED` | warning | — |
| `TURN_TIMEOUT` | warning | — (cancelación por timeout del turno) |
| `ARTIFACT_TOO_LARGE` / `ARTIFACT_INCOMPLETE` | error/warning | — |
| `SUMMARY_DERIVED` | warning (al usar resumen importado/derivado) | — |

`error` en el envelope: `{ code, message (seguro, sin secretos ni rutas),
recoverable, source: "input"|"provider"|"tool"|"session" }`.

## 8. Usage

```jsonc
{ "inputTokens": 0, "outputTokens": 0, "totalTokens": 0, "reportedBy": "ollama" }
```
Solo valores reportados por el proveedor; si falta alguno, `null` y
`reportedBy: "provider-incomplete"`. Sin estimaciones presentadas como uso real.

## 9. Contrato de tool

```js
{
  name: "calculator",                  // único, ^[a-z_][a-z0-9_]{0,63}$
  description: "Evaluación aritmética exacta.",   // breve, va al modelo
  parameters: { /* JSON Schema 2020-12 */ },
  output: "text",                      // "text" | "json" (D-12)
  idempotent: true,                    // habilita reintentos (D-09)
  handler: async (args, ctx) => result,
}
// ctx: { sessionId, conversationId, messageId, callId, signal, policy }
//      mínimo por §5: sin secretos ni historial.
```

Validación previa obligatoria: nombre registrado → `parameters` compilado con
ajv → `additionalProperties` respetado → tamaño de args → permisos del host.
El error estructurado (código + mensaje acotado) vuelve al modelo como
resultado de tool; la tool no ejecutada nunca se presenta como ejecutada.

## 10. Artefactos: protocolo de partes (§6)

Eventos por artefacto grande (correlación por `artifactId`):

```jsonc
{ "type": "artifact.start",  "artifactId": "a-2", "filename": "report.pdf",
  "mimeType": "application/pdf", "totalBytes": null, "chunkSize": 524288 }
{ "type": "artifact.chunk",  "artifactId": "a-2", "index": 0, "totalParts": null,
  "bytesLength": 524288, "encoding": "base64", "content": "<base64>" }
{ "type": "artifact.end",    "artifactId": "a-2", "totalBytes": 1234567,
  "totalParts": 3, "checksum": { "algorithm": "sha256", "value": "<hex>" } }
```

Reglas del consumidor: decodificar **cada parte por separado** y concatenar
bytes por `index` (nunca concatenar cadenas base64); `totalBytes: null` = total
desconocido al inicio; duplicadas → ignorar con aviso, ausentes/fuera de orden
→ error del consumidor; el checksum final valida el archivo completo.
Cancelación a mitad: evento `artifact.end` con `"aborted": true` y warning
`ARTIFACT_INCOMPLETE` en el envelope. Umbrales: `artifacts.inlineMaxBytes`
(default 256 KiB) y `chunkSize` (default 512 KiB) configurables.

## 11. Proveedores y capacidades (§7)

```js
createOllamaProvider({ baseUrl, model, timeoutMs? })          // fetch nativo + NDJSON
createOpenAICompatibleProvider({ baseUrl, model, apiKey?, headers?, timeoutMs? })
```

```jsonc
// capabilities(): cada capacidad con su fuente (§7/§11.4)
{ "vision":       { "value": "supported",   "source": "detected" },
  "toolCalling":  { "value": "supported",   "source": "detected" },
  "contextWindow":{ "value": 32768,         "source": "detected" },
  "detectadoDe":  "GET /api/tags @ 2026-12-05T10:00:00Z, TTL 60s" }
```

- `value`: `"supported" | "unsupported" | "unknown"`; `source`: `"declared" |
  "detected" | "host-override"`. El override del host siempre gana.
- Detección: Ollama vía `/api/tags` con caché por `(baseUrl, model)`, TTL 60 s,
  invalidación explícita y en `setProvider` (idea del repo previo, H14).
  OpenAI-compatible: sin endpoint estándar de capacidades → `unknown` salvo
  declaración. `unknown` nunca se trata como soporte (D-07).
- Distinguir **ventana máxima** del modelo de la **ventana configurada** de
  ejecución; la segunda manda para presupuestos.
- Timeout: un solo knob por proveedor que alimenta al fetch/SDK (lección H17).
- Las credenciales solo van al `baseUrl` configurado; jamás a logs ni eventos.

## 12. Hilos de conversación (§11.1)

- Estado interno por sesión: índice acotado de `{messageId, role, at,
  replyToMessageId}` por `conversationId`, con poda a `thread.maxDepth` (16).
- `replyToMessageId` resuelve la cadena de ancestros (con ramas preservadas y
  procedencia); el historial cercano puede complementar como contexto marcado,
  nunca como parte de la cadena.
- Referencia inexistente/compactada/foránea → warning correspondiente (§7) y
  continuación con lo recuperable; `thread.policy: "strict"` convierte los tres
  en error. Nunca se expone contenido de otra conversación.
- `thread.resolveExternal` (opcional, del host): `(ref, authContext) => mensaje
  | null`. La biblioteca exige el `authContext` provisto por el host y valida
  ámbito; guarda anti-ciclos (set de IDs), profundidad máxima y colisiones.

## 13. Compactación y estado (§11.2)

- `compact({ reason })`: manual o automático por presupuesto de tokens
  estimados y/o número de mensajes (`limits.compactAtTokens` /
  `compactAtMessages`). Estrategia inyectable; la determinista (truncado +
  resumen plano) no requiere segunda llamada al modelo.
- El resumen se marca como **derivado** (warning `SUMMARY_DERIVED` al usarlo),
  conserva procedencia cuando se conoce y distingue hechos confirmados /
  afirmaciones del usuario / asuntos pendientes en lo posible.
- Compactar libera referencias reales (mensajes, bytes de adjuntos, índices);
  se emiten estadísticas antes/después. Documentado: el GC decide la
  liberación real y no hay borrado de copias en logs/proveedores.
- `exportState()`:

```jsonc
{ "version": 1, "kind": "agentkit.session-state", "exportedAt": "…",
  "session": { "id": "…", "conversationId": "…", "system": "…",
               "history": [/* validada */], "summary": null,
               "pendingQuestion": null, "toolNames": ["web_search"],
               "limits": { /* efectivos */ } } }
```

Importar valida IDs, orden, roles, límites y referencias (D-06, D-10).

## 14. Diagrama del loop

```text
session.send(input, signal)
  │
  ├─ validar entrada (IDs, tamaños, adjuntos) ──────✗→ INPUT_*  (failed)
  ├─ resolver hilo replyToMessageId ────────────────✗→ warnings/strict (§12)
  ├─ armar mensajes: system + resumen derivado + historial acotado + turno
  │
  ▼
╔══════════ bucle acotado (round ≤ maxToolRounds) ═══════════╗
║  provider.chat(messages, tools, signal)                   ║
║    ├─ ✗ PROVIDER_UNAVAILABLE/TIMEOUT/PROTOCOL             ║
║    │      └─ ¿reintento de red permitido? (≤2) ─✗→ failed ║
║    ├─ texto y sin toolCalls ────────────────→ fin de loop ║
║    └─ toolCalls[] por llamada:                            ║
║          nombre registrado? ─✗→ TOOL_UNKNOWN al modelo    ║
║          esquema ajv OK?    ─✗→ TOOL_SCHEMA_INVALID       ║
║          autorizada + tamaño? ─✗→ TOOL_NOT_AUTHORIZED     ║
║          handler(ctx, args, signal)  [sin reintentos      ║
║             automáticos salvo idempotent, D-09]           ║
║          resultado acotado → mensaje tool → siguiente     ║
║          ronda (o TOOL_LIMIT_ROUNDS y fin, D-08)          ║
║          ask_user ejecutada → fin con needs_input (D-03)  ║
╚═══════════════════════════════════════════════════════════╝
  │
  ├─ construir bloques content[] (texto; json declarado; artefactos
  │  inline o inicio del protocolo de partes, §10)
  ├─ construir envelope v1 UNA vez (D-02)
  ├─ confirmar en historial el MISMO objeto
  └─ devolver result  (completed | needs_input | cancelled | failed)
```

## 15. Límites por defecto y supuestos de seguridad

| Límite | Default | Nota |
|---|---|---|
| `maxToolRounds` | 4 | rondas modelo→tool→modelo (§5) |
| `maxToolCallsPerTurn` | 8 | total de llamadas por turno |
| `timeoutMs` | 120 000 ms | turno completo; es el deadline que gobierna (desde 1.5) |
| `providerTimeoutMs` | 120 000 ms | por llamada; sigue a `timeoutMs` salvo explícito, y se clampa si lo excede (invariante 1.5; lección H17) |
| `maxArgBytes` | 32 KiB | por llamada a tool |
| `maxToolResultBytes` | 64 KiB | acotado estructurado, nunca secreto |
| `maxHistoryMessages` | 200 | con compactación obligatoria al superar |
| `maxAttachmentBytes` | 20 MiB | por adjunto; tipos validados, sin bombas de descompresión |
| `artifacts.inlineMaxBytes` | 256 KiB | mayor → protocolo de partes |
| `artifacts.maxBytes` | 512 MiB | rechazo con `ARTIFACT_TOO_LARGE` |
| `finalAnswerWithoutTools` | `false` | desde 1.7: al agotar rounds, una llamada final con `tools: []` para redactar (H5); conserva D-08 si el host no lo activa |

Supuestos de seguridad (§4, §8, §9):

1. El núcleo no hace red salvo hacia el endpoint del proveedor; sin disco, sin
   shell, sin ejecución de comandos por defecto.
2. Ninguna tool privilegiada viene registrada; el host autoriza; el modelo no
   puede auto-autorizarse ni ampliar permisos.
3. Contenido de tools/web/adjuntos = **datos no confiables**: viajan delimitados
   y sin capacidad de cambiar permisos ni revelar información de otras sesiones.
4. Eventos metadata-only por defecto; secretos jamás en logs, eventos ni
   errores (los mensajes de error son seguros por contrato, §7).
5. SSRF: solo aplica a la tool web opcional (guard del repo previo); el núcleo
   no habilita fetch arbitrario.
6. Una tool alucinada nunca se convierte en ejecución de binarios (lección H9).
7. El host es responsable de: almacenamiento, autorización multiusuario,
   idempotencia de efectos externos, entrega real de archivos y retención/
   borrado. La biblioteca solo informa creación/disponibilidad, nunca entrega.

## 16. Abierto para pasos siguientes

- Formato exacto del corpus de evaluación y evaluadores (paso 5).
- Adaptador de video por frames: contrato detallado en su módulo opcional.
- Nombres/ergonomía finales se ajustan al implementar; cualquier cambio de
  capacidad (no de nombre) actualiza este documento.

## 17. Ampliación 2.1 — permisos por recurso y anotaciones (patrón Claude Code/OpenCode)

Tras comparar el contrato de tools con los harness de referencia, se adoptan
cuatro extensiones retrocompatibles:

1. **Reglas de permiso por recurso** (opción `permissions` de agente/sesión):
   reglas ordenadas `{ tool, resource, effect }` evaluadas por
   **última-coincidencia-gana**, con comodines `*`/`?` (y la excepción de
   OpenCode: `cmd *` también coincide con el comando sin argumentos). Sin
   coincidencia → `defaultEffect` (default `"allow"` por compatibilidad;
   `"deny"`/`"ask"` para despliegues fail-closed). `ask` sin
   `onPermissionAsk` configurado → **denegado** (fail closed). El recurso lo
   declara cada tool con `resource: (args) => string`.
2. **Anotaciones de tool** (estilo MCP): `annotations: { readOnly,
   destructive, openWorld }`. `readOnly` alimenta paralelización y reintentos;
   `destructive`/`openWorld` elevan la verbosidad de auditoría del host.
3. **Paralelización segura**: si TODAS las toolCalls de una ronda son
   `readOnly`, se ejecutan en paralelo (`Promise.allSettled`) preservando el
   orden de los mensajes `tool`; cualquier tool no-readOnly fuerza la vía
   secuencial (incluida `ask_user`, marcada a propósito no-readOnly).
4. **Timeout por tool y reintento medido**: `timeoutMs` declarado por tool
   (el loop toma el mínimo con el turno) y **un** reintento solo para tools
   `idempotent` **y** `readOnly` (refinamiento de D-09). Un handler colgado
   produce error acotado `timed out` y el turno continúa; el handler zombi
   sigue siendo responsabilidad del host (AbortSignal no garantiza detenerlo).
