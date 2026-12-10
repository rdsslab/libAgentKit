# Campos de sesión y contrato 1.0

Referencia de campos para `libAgentKit` 1.0 (agnóstico de canal). Fuente: `docs/informe-libAgentKit-v4-agnostico.md`.

## Principio

El harness no sabe de chats, grupos, hilos o botones. Solo conoce:
- `scopeId`: frontera de aislamiento (opaca).
- `actorId`: quién habla (opaco, opcional, trazabilidad/hooks).
- `messageId`: identidad del mensaje entrante (idempotencia).
- `text`, `attachments`, `quoted`: contenido del turno.
- `envelope`: salida que el adaptador convierte al canal.

## SessionState (v2)

| Campo | Tipo | Lo pone | Para qué sirve | No asumir |
|---|---|---|---|---|
| `version` | `2` | harness | Versión de esquema | No es semver |
| `kind` | `"agentkit.session-state"` | harness | Discriminador de validación | — |
| `exportedAt` | ISO-8601 | harness | Momento de serialización | No es fecha de conversación |
| `scopeId` | string <=256 | host | Frontera de aislamiento | Opaco; no interpretar |
| `sessionId` | string | harness | Identidad interna | No usar como clave de aislamiento |
| `policyFingerprint` | string | harness | Detecta config incompatible | Si cambia: estado descartado (`SESSION_RESET`) |
| `system` | string\|null | host | Instrucciones del agente | Se reinyecta cada turno |
| `history` | Entry[] | harness | Turnos efectivos | Sin adjuntos bytes ni tool results |
| `summary` | objeto | harness | Contexto derivado compactado | `derived:true`; no es verdad garantizada |
| `pendingQuestion` | objeto | harness | Pregunta `ask_user` pendiente | Caduca por TTL/ciclo de vida |
| `toolNames` | string[] | harness | Tools registradas (auditoría/fingerprint) | No autoriza ejecución |
| `limits` | objeto | host | Límites efectivos | Se reevalúan con config actual |
| `sessionUsage` | `{turns,toolCalls,wallClockMs}` | harness | Cuotas por sesión | En grupo la cuota es compartida |
| `auditDroppedCount` | number | harness | `q>0` purgados por tope | Auditoría parcial por límite |
| `updatedAt` | ISO-8601 | harness (runtime) | Base para TTL/LRU | — |

Sidecar `state.__runtime` (lo escribe el runtime al persistir): `recentMessageIds` (string[] ≤256, dedupe persistente) y `policyFingerprint` (sha256 de la configuración). Si al cargar el fingerprint no coincide, el estado se descarta (`SESSION_RESET`); si la versión del estado no es 2, se descarta con warning `STATE_INCOMPATIBLE`.

## Entry (historial)

| Campo | Tipo | Lo pone | Para qué sirve | No asumir |
|---|---|---|---|---|
| `messageId` | string | host/harness | Trazabilidad/dedupe | Puede repetirse entre scopes |
| `role` | `user` \| `assistant` | harness | Autoría | No hay `system` en historial |
| `text` | string | host/modelo | Único contenido reenviado al modelo | Citas van en `quoted` del turno, no en historial |
| `status` | status | harness | Resultado/auditoría | No decide contexto |
| `q` | 0..255 | host (`markMessage`) | Calidad: `q>0` malo/ignorado | No borra contenido ya resumido salvo stale-summary |
| `attachments` | metadata[] | harness | Auditoría de adjuntos | **Nunca** bytes; solo metadata (`name,mimeType,sizeBytes,sha256,ref?`) |
| `at` | ISO-8601 | harness | Tiempo | — |

Campos eliminados en 1.0 del historial y del envelope: `replyToMessageId` y `threadId` (usar `scopeId` + `quoted` efímero). El input de `session.send()` acepta aún `replyToMessageId` con un único propósito de control: reanudar una `pendingQuestion` (`ask_user`) respondiendo al `messageId` de la pregunta; no recupera contexto ni se persiste.

## Entrada de turno (`send` / `runtime.send`)

| Campo | Obligatorio | Semántica |
|---|---|---|
| `scopeId` | runtime: sí | Ámbito de aislamiento |
| `messageId` | recomendado | Idempotencia de reintentos |
| `text` | sí si no hay adjuntos | Texto del usuario |
| `quoted` | no | Contexto citado efímero (`{text, from?, at?}`), acotado |
| `actorId` | no | Quién habla (hooks/rate-limit externo) |
| `attachments` | no | Bytes del turno; al historial solo metadata |
| `meta` | no | Metadatos de canal, no interpretados |
| `signal` | no | Cancelación |

## Envelope (v2 objetivo)

| Campo | Para qué sirve |
|---|---|
| `version` | Validación (`2`) |
| `status` | `completed` \| `needs_input` \| `failed` \| `cancelled` |
| `scopeId` | Eco del ámbito |
| `messageId` | Id del mensaje del agente |
| `inReplyTo` | Trazabilidad (no recupera contexto) |
| `content` | Bloques `text/json/artifact/question` |
| `toolExecutions` | Auditoría (incluye `truncated`) |
| `warnings` | Degradaciones explícitas |
| `usage` | Tokens/coste (`inputTokens` puede venir de `prompt_eval_count`) |
| `error` | Error estructurado (`recoverable`) |

## Códigos relevantes

- `SESSION_BUSY` (recoverable): cola del scope llena.
- `INPUT_DUPLICATE_MESSAGE`: **eliminado** del código (no se lanza nunca). Antes devolvía error; ahora la detección de mensaje duplicado devuelve `cancelled` + `DUPLICATE_SUPPRESSED` en el envelope.
- `SESSION_QUEUED` (evento): turno encolado.
- `SUMMARY_TRUNCATED` (warning): resumen recortado por presupuesto.
- `SUMMARY_STALE_NOT_INJECTED` (warning): resumen invalidado por redacción y no inyectado.
- `CONTEXT_TRUNCATED_SUSPECTED` (warning): prompt cerca del `num_ctx`.
- `QUOTED_UNRESOLVED` (warning): cita recibida pero no usable.
