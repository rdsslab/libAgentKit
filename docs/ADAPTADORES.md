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

## Ciclo de vida (`lifecycle`)

El runtime aplica evicción y retención según `options.lifecycle` de `createRuntime()`; el parámetro público es
`lifecycle` (pasar `life` no tiene efecto). Detalle completo en `CAMPOS_SESION.md` §Ciclo de vida. Lo que importa en un
adaptador:

- **`retention`** (por defecto `"keep"`): la evicción TTL/LRU solo libera memoria y conserva el estado persistido. Si se pone `"none"`, además borra el estado del store. Esto afecta al tamaño del disco en bots de larga vida.
- **`sweep`** (`"lazy"` por defecto, o `"timer"`): con `"lazy"` el barrido corre al inicio de cada turno, así que no hace falta cron ni llamar a `sweepNow()`. `"timer"` añade un `setInterval` de 60 s con `.unref()` que barre aunque no entre tráfico; `runtime.close()` lo limpia solo.
- **`maxSessions`** y **`idleTtlMs`**: `maxSessions` es el tamaño de la caché en memoria de sesiones (la concurrencia la fija `queue.maxConcurrent`); al superarse se desaloja por LRU. `idleTtlMs` (30 min por defecto) desaloja por TTL las sesiones sin actividad durante el barrido.
- **`close()`**: debe llamarse en `SIGTERM` o apagado para volcar el estado pendiente (`persist`) y limpiar el intervalo de sweep si está activo. Cerrar sin persistir deja los scopes en estado inconsistente.

Estos campos no forman parte del contrato de `envelope`, pero son críticos para el correcto funcionamiento de un bot en producción, especialmente el modo `"timer"` y el `retention`.

### Capacidad (`queue`)

`queue.maxConcurrent` (por defecto **1**) decide cuántos turnos se generan a la vez en todo el proceso: con un modelo
pequeño en CPU, subirlo es lo único que reparte el tiempo entre usuarios, y el default significa que el segundo usuario
espera al primero. `queue.maxDepthPerScope` (8) es lo que produce `SESSION_BUSY` bajo ráfaga. Detalle en
`CAMPOS_SESION.md` §Cola de turnos.

### Ventana de contexto

El presupuesto de entrada se calcula con el `num_ctx` del proveedor (`createOllamaProvider({ options: { num_ctx } })`)
o con `context.numCtx`; si no hay ninguno, con el máximo del modelo. En hardware pequeño el `num_ctx` real es 4096–8192
y el máximo del modelo suele ser mucho mayor: **configura `num_ctx` o `context.numCtx`**, o el primer envelope traerá
`CONTEXT_UNKNOWN` y la compactación por tokens no se activará. Detalle en `CAMPOS_SESION.md` §Presupuesto de contexto.

## Flujo recomendado

1. Normalizar update del canal -> `{ scopeId, messageId, text, quoted, actorId, attachments }`.
2. Llamar `runtime.send(...)`.
3. Si `deduped=true`, no reenviar efectos secundarios ya aplicados.
4. Renderizar `envelope.content` al canal.
5. Si `status=needs_input`, mostrar el bloque `question` y responder **al `questionId` de ese bloque** (o al
   `messageId` del envelope que lo contiene — se aceptan los dos) pasándolo como `replyToMessageId` en el siguiente
   `send()`. Es el único mecanismo de reanudación: sin él la sesión emite `QUESTION_EXPIRED`, cierra la pregunta y
   trata la respuesta como un mensaje nuevo. `QUESTION_EXPIRED` no es un fallo: es «el usuario contestó a otra cosa»,
   y el adaptador debe seguir el turno con normalidad.
6. Si `envelope.error.recoverable=true`, ofrecer reintento/backoff. Ojo: `SESSION_BUSY` y `RATE_LIMITED` **se lanzan**
   como excepción antes de producirse un envelope (ver paso 7), así que hay que capturarlas alrededor de `send()`.
7. Revisar `envelope.warnings` y `envelope.status` para warnings conocidos:
   - `RATE_LIMITED`: **se lanza como error** desde `runtime.send()` (no llega en `warnings`). El backoff va en el
     adaptador, envolviendo la llamada en `try`/`catch`; nunca dentro de `hooks.onTurnStart`, que es justamente quien
     rechaza el turno. El envelope no tiene `retryAfterMs`: si necesitas una espera explícita, usa
     `SESSION_BUSY.details.retryAfterMs`.
   - `SUMMARY_REDACTED`: el resumen fue redactado (solo una vez por turno).
   - `AUDIT_TRUNCATED`: se purgaron entradas por límite de auditoría.
   - `DUPLICATE_SUPPRESSED`: el mensaje fue un reintento duplicado sin nuevo trabajo.
8. `runtime.send()` devuelve `{ envelope, deduped, replayable }`: `replayable=true` significa que el turno se ejecutó
   entero y puede repetirse sin duplicar efectos; `replayable=false` (dupeo) no tiene nada nuevo que entregar.
9. Si el host valida las respuestas y rechaza una, márcala **antes de reintentar** (ver
   «Rechazar una respuesta» más abajo): sin marca, la compactación la resumirá como un hecho más.

## Rechazar una respuesta (`markMessage`)

El kit commitea cada turno al historial (D-02) salvo `CANCELLED`/`FAILED`: si el adaptador valida la
respuesta (p. ej. *grounding*: cada dato factual debe estar respaldado por las fuentes recuperadas en
el turno) y la rechaza, el rechazo **no** llega solo al kit. Márcalo tú:

```js
session.markMessage(envelope.messageId, { q: 1 });   // 0 normal; >0 malo/ignorado
// …y repite el turno con el mensaje correctivo (id derivado único, p. ej. `<id>-r1`).
```

- Un mensaje `q>0` queda para auditoría/export pero **sale del contexto del modelo y de los resúmenes**
  de compactación: nunca se resume, nunca se inyecta.
- Marca en cuanto detectas el problema. Si el mensaje ya fue compactado al resumen, `markMessage` redacta
  **quirúrgicamente**: quita del resumen su línea de CRONOLOGÍA, sus CLAVES (solo si todos sus orígenes
  están marcados) y el OBJETIVO si ese mensaje lo originó; el resto del contexto queda intacto y el turno
  siguiente avisa `SUMMARY_REDACTED { mode: "surgical", removed }`. Resúmenes sin estructura (legacy o de
  un `summarizer` propio del host) no tienen traza por mensaje: ahí la única vía segura sigue siendo
  invalidar el resumen entero (`stale`: el turno siguiente avisa `SUMMARY_REDACTED { mode: "stale" }` y el
  contexto previo se pierde); puedes forzarla con `markMessage(id, { q: 1, staleSummary: true })`.
- `markMessage` es API de `AgentSession`; desde el runtime se alcanza con
  `await runtime.getSession(scopeId)`. Para el caso más común (rechazar antes
  de que la respuesta exista en el historial) el propio `send()` acepta ahora
  `confirm(envelope)` — ver D-16 en `docs/PASO2_CONTRATOS_LOOP.md`.

## Ejemplo mínimo

```js
import { createRuntime, createMemoryStore } from "@rdsslab/agentkit";

const runtime = createRuntime({ provider, store: createMemoryStore() });

export async function onChannelMessage(msg) {
  let result;
  try {
    result = await runtime.send({
      scopeId: `mychan:chat:${msg.chatId}`,
      messageId: `mychan:${msg.chatId}:${msg.id}`,
      actorId: `mychan:user:${msg.userId}`,
      text: msg.text,
      quoted: msg.replyText ? { text: msg.replyText, from: msg.replyUserId } : undefined,
    });
  } catch (err) {
    // RATE_LIMITED y SESSION_BUSY se lanzan: no hay envelope que inspeccionar.
    if (err?.code === "RATE_LIMITED" || err?.code === "SESSION_BUSY") {
      return scheduleRetry(msg, err.details?.retryAfterMs ?? 1000);
    }
    throw err;
  }

  const { envelope, deduped, replayable } = result;
  // Duplicado: ya se procesó y los efectos secundarios ya se aplicaron en el canal.
  if (deduped) return;
  // replayable=false: no hay trabajo nuevo que entregar, no reencolar a ciegas.
  if (!replayable) return;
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

## Patrones de host de referencia (bot puente OpenFusionAPI, issue #20)

Patrones que el bot puente acumuló durante el bucle de automejora 2026-12-16/17
(y que costaron loops enteros diagnosticar). Son **política de host**, no
comportamiento del kit: el kit da las señales, el host decide qué hacer con
ellas. Se documentan aquí para que otro host no los reimplemente a ciegas.

1. **Trigger de idioma**: desde 1.14.0/1.15.0 el kit lo cubre —
   `send({ language })` + `LANGUAGE_DEVIATION` + `detectConservativeLanguage()`
   (function words, ignora acentos: el caso "Raúl" ya no etiqueta inglés como
   `es`). El refinamiento que queda en el host es **ignorar pasajes citados**
   al detectar el idioma del mensaje del usuario (una cita larga EN dentro de
   un mensaje ES sesga cualquier recuento).
2. **Unwrap de valla exterior**: cuando el modelo vuelca el contenido dentro de
   una valla ```text de adorno (en vez de llamar `create_file`), el host puede
   desenvolver la valla para entregar el contenido. Es decisión de entrega del
   host: el kit informa creación/respuesta, la presentación la decide el bot.
3. **Rescate de archivo desde la valla cuando `create_file` sale unmet**:
   mismo origen que (2) — el pedido explícito de archivo se cumplió "en texto".
   Señal del kit: `REQUIRE_TOOL_UNMET` / ausencia de la ejecución en
   `envelope.toolExecutions`.
4. **Frase decorativa EN suprimida con artefacto**: si el turno produce un
   artefacto válido pero la frase que lo acompaña está en otro idioma (y el
   host pidió uno), suprimirla es política de entrega del host — la señal es
   `LANGUAGE_DEVIATION` + `envelope.sources`/artefacto presentes.

### Ejemplo: `attachmentImageResizer` para JPEG (ffmpeg)

El núcleo reduce PNG con `node:zlib` sin dependencias; JPEG requiere
re-codificar (fuera del núcleo a propósito). El hook del host encaja ffmpeg —
la misma dependencia opcional que ya usa el extractor de fotogramas:

```js
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

async function ffmpegImageResizer(bytes, info) {
  const { mimeType, maxEdge } = info;
  const ext = mimeType === "image/png" ? ".png" : ".jpg";
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ak-resize-"));
  const src = path.join(dir, `in${ext}`);
  const dst = path.join(dir, `out${ext}`);
  try {
    await fs.writeFile(src, bytes);
    // scale=min(maxEdge…): ffmpeg reduce solo si hace falta; -2 preserva paridad.
    await new Promise((resolve, reject) => {
      execFile("ffmpeg", [
        "-y", "-loglevel", "error", "-i", src,
        "-vf", `scale='if(gt(iw,${maxEdge}),${maxEdge},iw)':'if(gt(ih,${maxEdge}),${maxEdge},ih)':'-2'`,
        "-q:v", "5", dst,
      ], { timeout: 20_000 }, (error) => (error ? reject(error) : resolve()));
    });
    return await fs.readFile(dst);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

createAgent({
  provider,
  limits: { attachmentImageMaxEdge: 1280 },   // política tiny/small con visión en CPU
  attachmentImageResizer: ffmpegImageResizer, // JPEG y compañía
});
```

Si el hook lanza o devuelve algo que no reduce, el kit emite
`ATTACHMENT_IMAGE_UNRESIZED` y envía la imagen tal cual: nunca pierde el
adjunto en silencio.

## Cambio de modelo y límites del scope (`switchModel`)

`runtime.switchModel(scopeId, { model, keepHistory, provider, limits })` cambia el
provider/modelo de un scope. **Ojo con los límites**: la sesión se crea con el
presupuesto del modelo con el que nace el scope, y cambiar el provider NO lo
re-ajusta por sí solo. Sin la opción `limits`, la elección es invisible y
sorprende: la sesión conserva `timeoutMs`/`maxToolRounds` del modelo viejo —
evidencia del issue #22: `lfm3-omni:2b → bonsai-2` con "turno 900 s" previsto y
`TURN_TIMEOUT` a los 360 s exactos.

El host debe decidir de forma EXPLÍCITA, una de tres:

```js
// 1) Conservar historial Y adoptar el presupuesto del modelo nuevo (recomendado):
await runtime.switchModel(scopeId, {
  model: "bonsai-2:latest",
  provider: createOllamaProvider({ baseUrl, model: "bonsai-2:latest" }),
  limits: limitsForModel("bonsai-2:latest"),   // ej. suggestLimits(...).limits
});

// 2) Conservar historial consciente de que los límites quedan obsoletos:
await runtime.switchModel(scopeId, { model: "…", provider: … }); // sin limits

// 3) Perder el historial y nacer limpio con el presupuesto nuevo:
await runtime.switchModel(scopeId, { model: "…", provider: …, keepHistory: false, limits: … });
```

Detalles del contrato (capacidad `kitCapabilities().switchModelLimitsRefit`):

- `limits` se **fusiona** sobre los vigentes (las claves no pasadas conservan su
  valor) y se valida ANTES de cualquier efecto (un `timeoutMs: -1` no deja el
  scope a medias). Un `timeoutMs` solo arrastra `providerTimeoutMs` (regla de
  `suggestLimits`): el deadline por llamada no se queda con el del modelo viejo.
- El override **sobrevive a eviction+recarga** (igual que el provider): la
  recarga reconstruye el agent con los límites efectivos, no con los defaults.
- Cambiar límites **no resetea** la conversación (`includeLimits: false` en el
  fingerprint, política B4: los límites son política del host).
- Con turno en vuelo lanza `PROVIDER_BUSY` (setProvider va primero);
  `session.setLimits()` existe para hosts que gestionan la sesión directamente
  (lanza `SESSION_CONCURRENT` si hay turno en vuelo).
- Sin fábrica de límites propia, `suggestLimits({ parameterSizeB, host })` +
  `overrides` es el generador estándar; el perfil deriva timeouts alineados y,
  para tiny/small con visión en CPU, `attachmentImageMaxEdge: 1280`.

## Router de intenciones en dos etapas ("doble llamada", issue #23)

Los modelos pequeños no usan sus tools de forma fiable aunque el manifest las
declare. El host puente midió un flujo de **dos etapas** y lo adoptó (bot
v339): una pasada barata de clasificación (una palabra: `FILE|SEARCH|CALC|NONE`)
con un provider APARTE, y el turno real con el forzado vía `requireTool`
según la clasificación. El kit da ahora el mecanismo; el host elige y mide el
modelo clasificador.

```js
const runtime = createRuntime({
  provider: createOllamaProvider({ baseUrl, model: "lfm3-omni:2b" }), // producción
  intentProvider: { provider: "ollama", baseUrl, model: "qwen3.5:4b",
    options: { temperature: 0, num_predict: 16, num_ctx: 4096 },
    // think: false — ver trampas abajo
  },
  tools: [webSearch, createFile, calculator],
  // intentRouting: "auto" (default) | "on" | "off"
});
// Sin flags por turno: todos los send() rutean. Overrides:
//   send({ intents: "auto" })  → fuerza la pasada este turno
//   send({ intents: "off" })   → ni keywords ni clasificador este turno
//   send({ intents: ["file"] }) → keywords del #23 (bypassan el clasificador)
```

### Contratos

- **`intentProvider`**: instancia de provider O config (se resuelve como el
  provider principal). Sin él no hay routing (comportamiento histórico). Se
  inyecta una vez al construir (`createAgent`/`createRuntime`/fábricas de
  baterías).
- **`intentRouting`** (default `"auto"`): `"on"` clasifica siempre; `"off"`
  nunca; `"auto"` omite la pasada cuando el provider de producción expone
  `modelInfo().parameterSizeB > 3` (clases medium/large: los modelos grandes
  manejan bien el menú y la pasada es costo evitable). Tiny/small/DESCONOCIDO
  → rutear (default true). Se evalúa por turno: `switchModel` a un modelo
  grande desactiva la pasada sin estado extra. **No** se usa la capability
  `toolCalling`: el 2B medido la declara "supported" y falla igual — la señal
  fiable es el tamaño.
- **Mapeo**: `FILE→create_file`, `SEARCH→web_search`, `CALC→calculator`
  (nombres known de batteries; tools renombradas del host no se fuerzan —
  misma limitación documentada de `intents`). Si la tool mapeada no está
  registrada, no hay forzado.
- **Prompt y parseo son artefactos medidos** (apéndice reproducible del issue
  #23): system v2 con énfasis en NONE + parseo por prefijo del primer token;
  **todo fuera de esquema cae a NONE** (fallback seguro: sin forzado).
- **Timeout acotado** (30 s, constante): protege el turno de un clasificador
  colgado. La pasada lleva la señal del usuario (cancelación → turno
  cancelado, sin warning).
- **Fallo del clasificador** (provider caído/timeout): warning
  `INTENT_CLASSIFY_FAILED { code }` y el turno sigue SIN forzado.
- **Capacidad**: `kitCapabilities().intentsClassifier`.

### Criterio de adopción (medición del host, reproducible en el issue #23)

Un router se adopta solo si: **falsos positivos sobre NONE = 0** (o ≤1%) **y
recall de FILE ≥ 8/9**. Medido (30 mensajes reales con typos, temperatura 0):
`qwen3.5:4b` + prompt v2 = 97%, 0/13 FP (adoptado); el modelo de producción
2b como router = 77%, 4/13 FP (RECHAZADO — forzar `create_file` en "Y de
Quito?" es peor que no forzar). **La métrica de seguridad de un router es la
tasa de falsos positivos sobre mensajes NONE, no la exactitud global**: forzar
una tool en un saludo es una regresión; no forzar cuando tocaba, solo una
oportunidad perdida.

### Trampas medidas (ahorrar debugging)

1. **`think` es top-level en la API de Ollama**, no dentro de `options` (el
   provider del kit ya lo trata como root field: `keep_alive`/`format`/`think`).
   Con `num_predict` corto, los híbridos con razonamiento (familia qwen3.5)
   gastan el presupuesto en thinking y devuelven `content` vacío: la medición
   parecería "todo NONE".
2. **`num_predict: 8` es demasiado corto** incluso sin thinking; 16 deja sitio
   para la palabra y nada más.
3. **Carga fría**: 4B en CPU ≈ 23-25 s la primera carga (> timeout de 30 s
   marcado por carga). Usar `keep_alive` en el provider clasificador para
   mantenerlo caliente; con `keep_alive: "0"` cada pasada paga la recarga.
4. **Latencia por turno**: la pasada mide 0,6-1,2 s (0.8b), 1,3-1,8 s (2b-q8)
   y 3-5 s (4b) en caliente. Es costo real por turno en CPU — el modo "auto"
   la omite para modelos grandes; desactivadla (`"off"`) si vuestro modelo
   maneja bien el menú.
