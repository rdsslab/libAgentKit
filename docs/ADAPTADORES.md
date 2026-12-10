# Adaptadores de canal (contrato)

El núcleo de `libAgentKit` es agnóstico de canal. Cada adaptador traduce un canal (Telegram, WhatsApp, Teams, CLI, etc.) al contrato del runtime.

## Contrato mínimo

| Capacidad | Obligatoria | Contrato | Si falta |
|---|---|---|---|
| Identificar ámbito | sí | `scopeId` estable | error de configuración |
| Entregar mensajes | sí | consumir `envelope.content[]` y artefactos | — |
| Id del mensaje entrante | recomendado | `messageId` | runtime genera id (sin idempotencia) |
| Identidad del hablante | no | `actorId` | solo trazabilidad/hooks |
| Mensaje citado | no | `quoted: {text, from?, at?}` | sin contexto citado |
| Adjuntos | no | `attachments: [{name,mimeType,bytes}]` | turno solo texto |
| Preguntas/opciones | no | renderizar bloque `question` | degradar a texto numerado |
| Artefactos | no | manejar `artifact` inline/chunked | descargar por protocolo de chunks |
| Eventos en vivo | no | `onEvent` | ignorar |

## Qué NO hace el harness

- No interpreta `scopeId` (no lo parsea por `:`).
- No asume formato de `messageId`.
- No reintenta envíos ni aplica rate limits del canal.
- No renderiza UI específica del canal.

## Mapeo ilustrativo (no normativo)

| Canal | `scopeId` | `actorId` | `messageId` | `quoted` |
|---|---|---|---|---|
| Telegram DM | `tg:chat:<id>` | `tg:user:<id>` | `tg:chat:<id>:<msg_id>` | `reply_to_message.text` |
| Telegram foro | `tg:chat:<id>:topic:<thread_id>` | `tg:user:<id>` | `tg:chat:<id>:<msg_id>` | idem |
| WhatsApp | `wa:<phone_number_id>:<wa_id>` | `<wa_id>` | `wamid.<...>` | resolver `context.id` |
| Teams canal | `teams:<team>/<channel>/<thread>` | `<aadObjectId>` | `<activity.id>` | reply citado |
| CLI local | `cli:default` | `user:local` | generado | ninguno |

## Reglas de seguridad

- `scopeId` es el invariante de aislamiento: un `scopeId` mal calculado mezcla contextos.
- **Aislamiento de tools (R-18)**: las instancias de tool (y su estado interno, p. ej. la caché de `fetch_page`) viven en el agent. `createAgentFor(scopeId)` del runtime crea **un agent por scope**: cada chat tiene tools y cachés propias, y la evicción LRU/TTL libera todo junto. Si compartes un agent entre scopes, compartes el estado de las tools entre esos scopes — solo hazlo si las tools son stateless o reciben `ctx.scopeId` para cachear por tenant.
- No incluir secretos en `meta`.
- No persistir bytes de adjuntos en estado.
- Aplicar rate limit por persona en `hooks.onTurnStart({ scopeId, actorId })` (cuotas del núcleo son por sesión).

## Flujo recomendado

1. Normalizar update del canal -> `{ scopeId, messageId, text, quoted, actorId, attachments }`.
2. Llamar `runtime.send(...)`.
3. Si `deduped=true`, no reenviar efectos secundarios ya aplicados.
4. Renderizar `envelope.content` al canal.
5. Si `status=needs_input`, mostrar pregunta/opciones y responder con el mismo `scopeId`.
6. Si `error.recoverable=true` o `SESSION_BUSY`, ofrecer reintento/backoff.
7. Revisar `envelope.warnings` y `envelope.status` para warnings conocidos:
   - `RATE_LIMITED`: **se lanza como error** (no está en `warnings`). Aplicar backoff y reintentar en `hooks.onTurnStart`. El campo `retryAfterMs` no está en el envelope; usar `SESSION_BUSY.details.retryAfterMs` si está disponible.
   - `SUMMARY_REDACTED`: el resumen fue redactado (solo una vez por turno).
   - `AUDIT_TRUNCATED`: se purgaron entradas por límite de auditoría.
   - `DUPLICATE_SUPPRESSED`: el mensaje fue un reintento duplicado sin nuevo trabajo.
8. Si `envelope.replayable=true`, el mensaje puede reintentarse de forma segura.

## Ejemplo mínimo

```js
import { createRuntime, createMemoryStore } from "@rdsslab/agentkit";

const runtime = createRuntime({ provider, store: createMemoryStore() });

export async function onChannelMessage(msg) {
  const { envelope, deduped, replayable } = await runtime.send({
    scopeId: `mychan:chat:${msg.chatId}`,
    messageId: `mychan:${msg.chatId}:${msg.id}`,
    actorId: `mychan:user:${msg.userId}`,
    text: msg.text,
    quoted: msg.replyText ? { text: msg.replyText, from: msg.replyUserId } : undefined,
  });
  if (deduped) return;
  if (replayable) {
  // El mensaje es idempotente: seguro reenviar sin riesgo de efectos secundarios duplicados.
  // Se puede renderizar directamente o acumular en cola de reintentos.
}
return renderEnvelopeToChannel(msg.chatId, envelope);
}
```

## Multi-tenant: un agent por conversación

Para un bot que sirve muchos chats/grupos, usa `createAgentFor(scopeId)`:
cada conversación recibe **su propio agent** (system prompt, tools, límites y
cachés de tool independientes), mientras el provider se comparte. El LRU/TTL
del runtime desaloja agent+caché+estado juntos cuando el chat queda inactivo.

```js
import { createRuntime, createFileStore } from "@rdsslab/agentkit";

const runtime = createRuntime({
  provider, // compartido: es stateless respecto a la conversación
  store: createFileStore({ dir: "/var/lib/mybot/sessions" }),
  // Default para todos los scopes:
  system: "Eres un asistente útil y honesto.",
  tools: [calculator],
  // Overrides por scope (devuelve un objeto de opciones o null):
  createAgentFor: (scopeId) => {
    if (scopeId === "tg:chat:-100200300") {
      return { system: "Eres el asistente de soporte de ACME.", tools: [calculator, webSearch] };
    }
    return null; // usa el default
  },
});
```

El `policyFingerprint` se calcula por scope con las opciones efectivas: si las
tools de un chat cambian, solo ese chat se reinicia (`SESSION_RESET`).
