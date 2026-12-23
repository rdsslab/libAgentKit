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
| Preguntas/opciones | no | renderizar bloque `question` (v1 texto+opciones; v2 formulario tipado — ver «Formularios estructurados») | degradar a texto numerado |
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
   y el adaptador debe seguir el turno con normalidad. Si el bloque trae `formVersion: 2` (formulario tipado), la
   respuesta estructurada viaja como `answers: { f1: "o1", … }` — ver «Formularios estructurados al usuario».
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
- Para los **perillas de comportamiento** de modelos pequeños (reintentos,
  `repeatInAnswer`, `attachmentIsolation`), `suggestBehaviorPolicy({ parameterSizeB })`
  (issue #32) recomienda la política medida por tamaño — solo recomendación, el
  host la aplica (`policy.limits` → `createAgent`, `policy.sendOptions` → `send`).
  Detalle y procedencia en el README («Política de comportamiento por tamaño»).

## Aislamiento de adjuntos por turno (issues #27 y #28)

**Medición 2026-12-18 01:31-02:03 (bot puente OpenFusionAPI, lfm3-omni:2b):**
el historial de la sesión arrastra **menciones en texto plano** de adjuntos de
turnos anteriores ("la factura de lavandería", fotos descritas en turnos
pasados) y los modelos pequeños (≤3B) no distinguen "la imagen que puedo ver
en este turno" de "las imágenes que el historial menciona":

- Turno 314: mensaje actual = mensaje citado CON imagen + "Responde"; la
  respuesta habló del problema matemático "522 dividido por 15 por 1.24" — de
  un turno anterior (309, voice, **sin imagen**). Hilos mezclados.
- Turno 318: imagen nueva (187 kB) + "guarda todos los datos en un archivo
  json"; el fence del modelo decía "la factura de lavandería" — de un turno
  anterior — y el rescate de valla del host amplificó el error (entregó el
  contenido equivocado).

La sección MEMORY AND IMAGES del prompt medido ("images belong to the current
turn") no basta en 2B: el modelo obedece la forma pero mezcla el contenido.

**Medición 2026-12-18 05:xx (misma ronda, qwen3.5:0.8b con la nota activa,
issue #28):** la nota sola **no basta en modelos <1B**. Turnos 342-347 (foto de
un aula + "enumera las personas") → respuesta con estudiantes en "uniforme
verde oscuro"; turnos 348-354 (VIDEO nuevo + "describe el video") → la
respuesta describe el video PERO sigue enumerando "vestimenta idéntica
(uniforme verde oscuro)" — contenido de la foto de dos turnos antes. El
usuario lo confirmó (turno 361: "Has mezclado las conversaciones"). Diagnóstico:
el texto del historial con las descripciones anteriores **pesa más que la nota
de sistema** en un <1B.

**El kit lo cubre con `send({ attachmentIsolation })`** (opt-in; default off =
comportamiento histórico). Cuando el turno trae adjuntos **aceptados**, se
inyecta al final de los mensajes una nota de sistema junto a la generación
(misma razón que la nota de idioma #19: el system prompt global se pierde en
contextos largos) y fuera del alcance de edición del historial. Convive con la
nota de idioma (esta última siempre última) y sobrevive a los reintentos de
recuperación. El bot puente (v346+) ya lo hacía por su cuenta con `hostPrefix`;
el knob lo estandariza para todos los hosts. Dos modos:

- **`true`** (nota): la nota de aislamiento. Desde 1.22.0 está **reforzada**
  (issue #28): además de describir el alcance, manda explícitamente
  *"IGNORE any description of images or videos found in the conversation
  history or in the summary — those belong to OTHER turns' attachments"*.
- **`"strict"`** (nota + retiro estructural, 1.22.0): además de la nota,
  **retira del contexto de la ventana** la respuesta assistant que describió un
  adjunto de un turno anterior. Señal **estructural** (no heurística de texto):
  un entry de historial con metadato `attachments` → la siguiente respuesta
  assistant es esa descripción → se sustituye por un marcador acotado
  *"[description of an attachment from a previous turn — withheld in this
  turn]"*. El par usuario/assistant queda intacto; el contenido contaminante
  sale de la ventana. **Solo afecta a la ventana de ESTE turno** — el historial
  persistido no se toca (sigue disponible para el host y para turnos futuros
  sin adjunto nuevo).

```js
await session.send({
  messageId: "m-9",
  text: "guarda todos los datos en un archivo json",
  attachments: [photo],
  attachmentIsolation: "strict",  // nota reforzada + retiro de descripciones previas
});
```

Matices medidos/diseño:

- **Solo con adjuntos aceptados**: si el gate de capacidades (D-07) u otros
  límites dejaron el turno sin imagen, la nota mentiría — eso ya lo señalan
  `CAPABILITY_UNSUPPORTED` / `ATTACHMENTS_TRUNCATED` /
  `CONTEXT_IMAGES_OVER_BUDGET`. Por eso el retiro de `"strict"` tampoco actúa
  sin adjunto nuevo (sin adjunto que proteger, redactar solo perdería contexto).
- **Trade-off de `"strict"`**: una respuesta vieja que describía un adjunto
  puede traer además contenido útil no visual; al retirarse, ese matiz se
  pierde en la ventana del turno con adjunto. El issue lo acepta ("perdería
  exactitud de turnos viejos pero el turno actual manda"). El host que necesite
  el detalle completo tiene el historial persistido intacto.
- **Lo que sigue sin implementarse (y por qué)**: el "stale de menciones de
  adjuntos" sobre **texto libre** y sobre el **resumen derivado**. La
  contaminación de texto puro (turno 309: voice SIN imagen — ningún metadato
  que detectar) solo sería detectable con heurística sobre texto frágil, y
  descartar el resumen entero (`#summary.stale`) por la llegada de una imagen
  perdería todo el contexto previo. La nota reforzada cubre esa residua (manda
  ignorar descripciones del resumen); el retiro estructural cubre la fuente
  dominante medida (la respuesta del propio modelo). Si una medición futura
  muestra filtración VÍA RESUMEN con la nota activa, el stale selectivo del
  resumen será el siguiente paso, con datos.
- Las imágenes **nunca se reenvían entre turnos** (política §11.4: pasado =
  solo texto) — el kit ya era correcto en eso; lo que faltaba era la señal
  en la ventana de generación.

## Hilos nativos: `send({ threadId })` (issue #30)

Los hosts con conversaciones entrelazadas (cadenas de "Responder" de Telegram,
topics de foros, Slack threads, tickets de soporte) necesitan contexto POR HILO
mientras comparten una base. El contorno scope-per-hilo o arrastra el historial
completo (sin aislamiento real) o arranca vacío (el usuario que abre un hilo
sobre un tema viejo se queda sin contexto), y no tiene ciclo de vida. Medido
(issue #28, qwen3.5:0.8b): un solo scope + notas de hilo en el prompt no basta —
el modelo contestaba con contenido de OTROS hilos del mismo chat (turno 361:
"Has mezclado las conversaciones").

**Desde 1.23.0 el kit lo da nativo** (opt-in; `threadId` ausente =
comportamiento 1.21.0 exacto):

```js
// Base compartida (lo de siempre): turnos sin threadId.
await session.send({ messageId: "m1", text: "recordad: el proyecto es X" });

// Hilos paralelos sobre esa base — threadId es un string OPACO: el host
// mapea `message_thread_id ?? raíz-de-la-cadena ?? principal`. El kit no
// asume que sea por usuario (un topic de supergrupo lo comparten varios).
await session.send({ messageId: "m2", text: "¿qué precio tenía?", threadId: "topic-42" });
await session.send({ messageId: "m3", text: "¿y el plazo?", threadId: "chain-108" });

// Ciclo de vida: pliega el hilo en la base y libera sus crudos.
session.threadClose("topic-42");
// o vía runtime: await runtime.threadClose(scopeId, "topic-42");
```

### Cómo funciona

- **Base + overlay**: la sesión mantiene la base (historial/resumen
  compartidos, `#history`/`#summary`, lo de siempre) + un overlay por hilo
  (`Map<threadId, { entries, summary }>`). Un turno con `threadId` commitea su
  par user/assistant AL overlay; la base no se toca.
- **Ventana de un turno con hilo**: system + base **como resumen** (si la base
  ya compactó — lo compactado ES la base compartida); si la base aún no tiene
  resumen, entra **cruda** (es pequeña: es el fondo compartido, no "otro
  hilo"). + resumen del hilo (si lo hay) + crudos del hilo + mensaje actual.
  Los crudos de OTROS hilos **nunca** entran. Los turnos sin `threadId` siguen
  viendo la base completa (compatibilidad total).
- **Nota de hilo**: se inyecta antes que la nota de idioma (que queda siempre
  última, #19): nombrar el hilo y recordar la estructura base/overlay.
- **Compactación por hilo**: mismos triggers y mecánica que la base
  (`maxHistoryMessages`/`compactAtMessages`/`compactAtTokens` vía
  `compactHistory`), sobre los entries del hilo — el overlay se acota solo.
- **`threadClose(threadId)`**: pliega el resumen del hilo (o un resumen
  determinista de sus crudos) en el resumen de la base con marca
  `[Closed thread "<id>"]`, descarta sus crudos y emite `thread.closed`.
  Reclaim de RAM/state que el contorno scope-per-hilo no puede hacer.
- **Persistencia**: `exportState()`/import incluyen los hilos
  (`session.threads`); un estado viejo sin `threads` se importa como sesión
  plana. Los hosts que persisten state no necesitan cambios.

### Matices y límites (decidir a sabiendas)

- **El plegado es texto determinista**: el resumen de la base resultante
  pierde la traza por mensaje (sections/refs), así que una redacción
  quirúrgica (`markMessage`) posterior sobre él cae a **stale** (se descarta
  entero). Si el host necesita redacción quirúrgica sobre hilos plegados, no
  lo pliegue.
- **TTL de hilos: aplazado.** El issue lo menciona como alternativa a
  `threadClose`; v1 trae solo el cierre explícito. Los overlays acotados por
  compactación + el lifecycle de scopes del runtime acotan el state; un hilo
  abandoned queda hasta que el host lo cierre (o muera la sesión).
- **Presupuesto de visión**: la comprobación `CONTEXT_IMAGES_OVER_BUDGET`
  estima sobre la base (`#history`), no sobre la ventana del hilo — en hilos
  con muchos crudos puede subestimar. Candidato a medición.
- **messageIds entre base e hilos**: la validación de duplicados es por
  array; una colisión base↔hilo (improvable con `generateId`) no se detecta.

## Formularios estructurados al usuario (issue #31)

Cuando el modelo necesita datos del usuario puede pedirlos con `ask_user`
(D-03). Desde 1.24.0 el `question` block tiene una **forma v2 auto-descriptiva**
para formularios con varias preguntas tipadas: el GUI que se esté usando sabe
con solo el JSON cómo mostrar la pregunta y cómo armar sus controles, sin
parsear texto.

### El bloque v2

```json
{
  "type": "question",
  "questionId": "question-…",
  "text": "[Form — 2 questions]\nf1 [single_select, required]: ¿De qué ciudad?\n  o1: Quito\n  o2: Guayaquil\nf2 [text, optional]: ¿Algo que añadir?",
  "options": null,
  "freeText": true,
  "formVersion": 2,
  "fields": [
    { "id": "f1", "type": "single_select", "label": "¿De qué ciudad?", "required": true,
      "options": [ { "id": "o1", "label": "Quito" }, { "id": "o2", "label": "Guayaquil" } ] },
    { "id": "f2", "type": "text", "label": "¿Algo que añadir?", "required": false }
  ],
  "resumeState": { "questionId": "question-…", "scopeId": "…" }
}
```

- `fields[]`: `id` (`f1…fN`, los asigna el kit en orden — el host responde con
  esos ids), `type` (`single_select` | `multi_select` | `text` | `number` |
  `boolean`), `label`, `description?`, `required`, `options?` (`id` `o1…oM` +
  `label` + `description?`, solo en selects) y `constraints?` (`minLength`/
  `maxLength`/`pattern` en text; `min`/`max` en number; `maxSelect` en
  multi_select). Cotas: ≤8 campos, ≤10 opciones, label ≤200, descripción ≤300,
  payload ≤4000 chars.
- `text` es el render determinista del formulario (la ruta de degradación: un
  GUI que solo sabe texto muestra opciones numeradas).
- Un bloque sin `formVersion`/`fields` es **v1** (texto + `options` planas):
  el comportamiento histórico, byte-idéntico.

### Activar el menú v2 del modelo

`createAgent({ askUserForm: true })` registra el `ask_user` integrado con el
parámetro `questions` (formulario tipado). **Opt-in a propósito**: sin la flag
el menú queda byte-idéntico al histórico (precedente H8: los menús complejos
rompen a los modelos ≤2B — medir en el banco del host antes de adoptarlo). Las
tools propias emiten v2 sin la flag: `ctx.askUser({ questions: […] })` (la
validación ocurre al levantar la señal; malformado → error legible por el
modelo, reintatable).

### Responder: `send({ answers })`

```js
const r = await runtime.send({
  scopeId, messageId,
  text: "",                                  // opcional: texto acompañante
  replyToMessageId: questionId,              // el questionId del bloque
  answers: { f1: "o1", f2: "viento fuerte" }, // id de campo → id de opción / valor tipado
});
```

- El kit valida contra el snapshot del formulario pendiente: requeridos
  presentes, ids de opción existentes, tipos y constraints. `answers` sin
  formulario pendiente (o sin `replyToMessageId` que apunte) → INPUT_INVALID.
- **Inválido/incompleto** → el formulario se re-emite (nuevo `questionId`,
  warning `FORM_FIELD_INVALID`, **sin commit a historial** — el intento fallido
  no ensucia el contexto del modelo). Tope: `limits.formRetries` (default 2).
- **Tope agotado** → aceptación tolerante (lo válido se renderiza; lo
  inválido/faltante se marca) + `FORM_FIELD_INVALID { lenient: true }`. El
  usuario nunca queda atrapado.
- **Texto crudo sin `answers`** → fallback inmediato aceptado + warning
  `FORM_RAW_ANSWER` (si el usuario prefiere teclear en vez de seleccionar, se
  respeta).
- Válido → el turno se reanuda: el modelo ve `[Form answers]` con los valores
  renderizados (labels, no ids) y el par user/assistant se commitea como
  siempre. El turno `ask_user` que originó el formulario commitea al historial
  **texto natural** (`Asked the user a form with N questions: <labels>`, issue
  #37), no la serialización máquina de `renderForm` — los modelos la parodiaban
  como respuesta en vez de llamar la tool. La serialización completa viaja por
  el bloque `question` (`text` + `fields`) que renderiza el host.

### Mapeo de renderizado por canal

El contrato es JSON serializable; el mapeo es solo de presentación:

- **Telegram**: inline keyboard (un mensaje por campo o teclados secuenciales
  con `callback_data` acotado); texto libre = responder tecleando.
- **Slack**: Block Kit (`section` + `input` por campo).
- **TUI/CLI** (estilo opencode): lista seleccionable + entrada libre. El CLI
  del kit lo hace dogfooding: `agentkit --ask-user-form` renderiza el
  formulario numerado y lo responde con `answers`.
- **Web**: JSON → formulario (cada `type` es un control estándar).
- **Degradación**: `block.text` (opciones numeradas) — cualquier canal.

### Ciclo de vida

Una pregunta/formulario pendiente por scope (invariante histórica). Sin
respuesta → `QUESTION_EXPIRED` (como siempre). El snapshot del formulario
pendiente sobrevive a `exportState`/import (se valida al importar). Compatible
con hilos (`send({ threadId })`).

## Router de intenciones en dos etapas ("doble llamada", issue #23)

Los modelos pequeños no usan sus tools de forma fiable aunque el manifest las
declare. El host puente midió un flujo de **dos etapas** y lo adoptó (bot
v339): una pasada barata de clasificación (`FILE|SEARCH|CALC|NONE`) con un
provider APARTE, y el turno real con el forzado vía `requireTool` según la
clasificación. El kit da el mecanismo; el host elige y mide el clasificador.

**`intentBackend` parametriza la capa de decisión** (issue #23, ronda
2026-12-17):

```js
// (1) MODELO DE DECISIÓN dedicado (/v1/systemone — tev1, laya, d1-omni,
//     nimble…): pasada de una llamada que devuelve choice + probabilidades
//     calibradas (nada que parsear ni que alucinar).
createRuntime({
  provider: createOllamaProvider({ baseUrl, model: "lfm3-omni:2b" }), // producción
  intentProvider: { provider: "ollama", baseUrl, model: "tev1:0.8b" },
  intentBackend: "decision",
  tools: [webSearch, createFile, calculator],
});

// (2) MODELO DE CHAT como clasificador — dedicado…
createRuntime({
  provider: createOllamaProvider({ baseUrl, model: "lfm3-omni:2b" }),
  intentProvider: { provider: "ollama", baseUrl, model: "qwen3.5:4b",
    options: { temperature: 0, num_predict: 16, num_ctx: 4096, think: false } },
  intentBackend: "chat",   // explícito u omitido (con intentProvider se deriva "chat")
  tools: [...],
});

// …o el MISMO modelo de producción para las dos tareas (capa de decisión
// pedida pero sin modelo aparte):
createRuntime({
  provider: createOllamaProvider({ baseUrl, model: "lfm3-omni:2b" }),
  intentBackend: "chat",   // sin intentProvider → self-classification
  tools: [...],
});

// (3) SIN capa de decisión: el harness/host rutea como decida (keywords
//     send({ intents: [...] }) o lógica propia). Default histórico cuando no
//     hay intentProvider ni backend.
```

Sin flags por turno, todos los `send()` rutean (cuando la capa está activa).
Overrides por turno: `send({ intents: "auto" })` fuerza la pasada;
`send({ intents: "off" })` la desactiva; `send({ intents: ["file"] })` usa
las keywords del #23 (bypassan el clasificador).

### Contratos

- **`intentBackend`** (`"decision"` | `"chat"` | `"off"`): la capa de
  decisión. `"decision"` exige un provider con `decide()` (el provider de
  Ollama lo expone: POST `/v1/systemone`; el payload de preguntas
  FILE/SEARCH/CALC/NONE es el medido por el arnés y viaja en el kit).
  `"chat"` usa `chat()` + el prompt v2 medido; **sin `intentProvider` el
  modelo de producción hace las dos tareas**. `"off"` desactiva la pasada.
  Default derivado (compat 1.18.0): provider presente → `"chat"`; ausente →
  `"off"`. Validación temprana: backend sin el método que exige lanza
  `TypeError` al construir (no a mitad de un turno).
- **`intentProvider`**: instancia de provider (chat O decisión) O config
  (`{ provider: "ollama", … }` — se resuelve como el provider principal). Se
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
- **`think: false` por llamada** (issue #24): la pasada de clasificación
  (backends `"chat"` y self-classification) manda `think: false` — parámetro
  aditivo del contrato `chat()`; providers que no lo conozcan lo ignoran. Sin
  él, los híbridos (qwen3.5…) devuelven `content` vacío con `num_predict`
  corto. Si aun así el clasificador vuelve vacío, warning
  `INTENT_CLASSIFY_EMPTY { backend }` (el turno sigue sin forzado — NONE es el
  fallback — pero el host sabe que la pasada NO decidió).
- **Forzado multi-tool** (issue #25): el clasificador sigue siendo de una
  etiqueta (FILE|SEARCH|CALC|NONE), pero `send({ requireTools: [...] })`
  (runtime y sesión) exige varias tools **en secuencia** — menú y nudge
  propios por tool, `requireToolRounds` default `N+1`. Las keywords de
  `send({ intents })` recolectan TODAS las intenciones detectadas
  (`forcedBy: "keywordIntents"`, `intent: "search+file"`). El envelope expone
  el forzado: `statusDetail` de `require_tool_unmet` lleva `requireTools`,
  `requireTool` (primera, compat 1.18), `forcedBy` (`requireTool` |
  `searchIntent` | `keywordIntents` | `intentClassifier`) e `intent`; el
  warning `REQUIRE_TOOL_UNMET` lleva `details: { tools, unmet }` con los
  nombres que faltan.
- **Budget de tools por turno** (issue #26): `limits.maxToolExecutionsPerTurn`
  (default `null` = histórico) acota las ejecuciones ACUMULADAS del turno a
  través de todos sus reintentos de recuperación. Agotado: rechazo
  `TOOL_BUDGET_EXHAUSTED` en las llamadas, los reintentos dejan de gastar
  rondas, warning `TOOL_BUDGET_EXHAUSTED { executions, cap }` y — si el turno
  queda sin texto — `statusReason: "tool_budget"` (gana a `empty`) con
  contadores en `statusDetail`. `envelope.toolExecutions` se acumula entre
  intentos (antes solo el último).
- **Capacidad**: `kitCapabilities().intentsClassifier`.

### Criterio de adopción (medición del host, reproducible en el issue #23)

Un router se adopta solo si: **falsos positivos sobre NONE = 0** (o ≤1%) **y
recall de FILE ≥ 8/9**. **La métrica de seguridad de un router es la tasa de
falsos positivos sobre mensajes NONE, no la exactitud global**: forzar una
tool en un saludo es una regresión; no forzar cuando tocaba, solo una
oportunidad perdida.

Ronda 2026-12-17 (i3-1115G4 CPU-only, Ollama 0.40.16, 30 casos del apéndice
con typos, temperatura 0 — reproducir con `scripts/eval-intent-decision.mjs`
/ `scripts/eval-intent-chat.mjs` / `scripts/eval-intent-compare.mjs`):

| modelo | tipo | exactitud | FP NONE | recall FILE | lat mediana | veredicto |
|---|---|---|---|---|---|---|
| **tev1:0.8b** | decisión | 29/30 (97%) | **0/13 ✔** | **9/9 ✔** | 587 ms | **pasa en argmax**; gate τ=0.5: FP 0 + FILE 9/9 + SEARCH 6/7 |
| qwen3.5:4b | chat (v2) | 29/30 (97%) | 0/13 ✔ | 8/9 ✔ | 3.595 ms | pasa (baseline adoptada; 6× más lenta, 4× más grande) |
| d1-omni:600m | decisión | 26/30 (87%) | 1/13 ✘ | 8/9 ✔ | 369 ms | pasa SOLO con gate τ=0.6 (FP 0, FILE 8/9, SEARCH 4/7) |
| laya:322m-multilingüe | decisión | 23/30 (77%) | 2/13 ✘ | 6/9 ✘ | 240 ms | **rechazado**: sus probabilidades no separan ("genera un archivo…" → NONE conf 0.80) |
| qwen3.5:0.8b | chat (v2) | 23/30 (77%) | 5/13 ✘ | 8/9 ✔ | 873 ms | rechazado (mismo veredicto que el host: el modelo de producción como router no pasa) |

Lecturas de la ronda:

- **tev1:0.8b** empató con la baseline chat grande a 1/4 del tamaño y ~6× la
  velocidad; resolvió el caso de typo "formato Jason" que d1-omni perdió
  (NONE 0.43 vs FILE 0.35 — diferencia mínima). Su único fallo: "significado
  de agentic workflow" (NONE 0.53 vs SEARCH 0.47, genuinamente ambiguo).
- **d1-omni:600m** es el segundo viable (más rápido, visión+audio de futuro,
  misma familia que el modelo de producción) pero **exige el gate por umbral**
  — el knob `intentThreshold` está pendiente (issue #23); hoy el kit fuerza
  por argmax.
- **laya multilingüe** descarta la hipótesis "cualquier modelo chico sirve":
  su calibración RLCD no sostiene en intenciones en español (τ=0.9 → FP 0 pero
  FILE retenido 2/9). El checkpoint inglés (`laya:latest`) podría comportarse
  distinto; el tráfico del host es español.
- Caveat de metodología: n=30, una corrida por modelo, y los casos rellenaron
  los placeholders del apéndice con texto plausible (el A/B es internamente
  consistente —mismos casos para los cinco—). Antes de adoptar en producción:
  re-correr con los mensajes reales del bot.

### Trampas medidas (ahorrar debugging)

1. **`think` es top-level en la API de Ollama**, no dentro de `options` (el
   provider del kit ya lo trata como root field: `keep_alive`/`format`/`think`).
   Con `num_predict` corto, los híbridos con razonamiento (familia qwen3.5)
   gastan el presupuesto en thinking y devuelven `content` vacío: la medición
   parecería "todo NONE". **Solo aplica al backend `"chat"`** — los modelos de
   decisión (`/v1/systemone`) no generan texto: no hay presupuesto de thinking.
   **Issue #24 — el kit ya lo resuelve**: la pasada de clasificación manda
   `think: false` POR LLAMADA (parámetro aditivo del contrato `chat()` de los
   providers; Ollama lo manda en el body top-level). Medido 2026-12-17: sin él,
   "Quiero un archivo con un resumen de la historia de Ecuador" con
   qwen3.5:4b + `num_predict: 16` devolvía `content: ""` → NONE silencioso →
   sin forzado; con `think: false`, FILE. Y si aun así el clasificador vuelve
   vacío, el turno lo deja por escrito: warning `INTENT_CLASSIFY_EMPTY`.
2. **`num_predict: 8` es demasiado corto** incluso sin thinking; 16 deja sitio
   para la palabra y nada más (backend chat).
3. **Carga fría**: el chat 4B en CPU ≈ 23-25 s la primera carga (> timeout de
   30 s marcado por carga); los modelos de decisión cargan mucho más rápido
   (tev1:0.8b ≈ 2,5 s, laya ≈ 3,4 s, d1-omni ≈ 6 s). Igual: `keep_alive` en
   el provider clasificador (el kit lo propaga en `decide()` y `chat()`); con
   `keep_alive: "0"` cada pasada paga la recarga.
4. **Latencia por turno** (en caliente): decisión 0,8b ≈ 0,24-0,59 s (laya /
   tev1 / d1-omni) vs chat 0.8b ≈ 0,87 s y chat 4b ≈ 3,6 s. La pasada de
   decisión es casi gratuita; el modo "auto" igual la omite para modelos
   grandes de producción; `"off"` si vuestro modelo maneja bien el menú.
5. **El wire de Ollama usa `content`, no el formato interno del kit (`text`)**:
   un harness propio que mande `text` recibe mensajes vacíos y el modelo
   responde chit-chat genérico — medición basura sin error visible (pasó con
   el primer arnés; el kit nunca tuvo el bug: `toWireMessage` mapea
   text→content). Ver el FIX documentado en `scripts/eval-intent-chat.mjs`.
