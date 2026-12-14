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
| `summary` | objeto | harness | Contexto derivado compactado | `derived:true`; no es verdad garantizada. Campos: `text`, `from`, `createdAt`, `truncated`, `carried` (compactaciones sobrevividas; las CLAVES arrastradas expiran tras `CLAVES_CARRY_TTL=2`, el OBJETIVO no expira), `sections` (OBJETIVO/CLAVES/CRONOLOGÍA estructuradas con procedencia por mensaje), `refs` (token↔messageId, la base de la redacción quirúrgica) y `maxChars`. URLs de CLAVES citadas solo por el asistente van marcadas `(no verificada)`; el OBJETIVO no conserva frases imperativas dirigidas al modelo |
| `pendingQuestion` | objeto | harness | Pregunta `ask_user` pendiente | Caduca por TTL/ciclo de vida |
| `toolNames` | string[] | harness | Tools registradas (auditoría/fingerprint) | No autoriza ejecución |
| `limits` | objeto | host | Límites efectivos | Se reevalúan con config actual |
| `sessionUsage` | `{turns,toolCalls,wallClockMs}` | harness | Cuotas por sesión | En grupo la cuota es compartida. **Nota:** `wallClockMs` mide la vida del proceso, no el trabajo acumulado; no se restaura al importar estado antiguo. |
| `auditDroppedCount` | number | harness | `q>0` purgados por tope | Auditoría parcial por límite |
| `updatedAt` | ISO-8601 | harness (runtime) | Base para TTL/LRU | — |

Campos del runtime dentro de `state.session` (los escribe el runtime al persistir): `policyFingerprint` (sha256 de la configuración estructural: `promptVersion`, provider, modelo y nombres de tools; si no coincide al cargar, el estado se descarta con `SESSION_RESET`) y `recentMessageIds` (`string[]` ≤256, dedupe que sobrevive al reinicio). **No existe `state.__runtime`**: se eliminó en 1.0.1 y el runtime ya no lo lee.

## Entry (historial)

| Campo | Tipo | Lo pone | Para qué sirve | No asumir |
|---|---|---|---|---|
| `messageId` | string | host/harness | Trazabilidad/dedupe | Puede repetirse entre scopes |
| `role` | `user` \| `assistant` | harness | Autoría | No hay `system` en historial |
| `text` | string | host/modelo | Único contenido reenviado al modelo | Citas van en `quoted` del turno, no en historial |
| `status` | status | harness | Resultado/auditoría | No decide contexto |
| `q` | 0..255 | host (`markMessage`) | Calidad: `q>0` malo/ignorado | Si el mensaje ya fue compactado, `markMessage` redacta **quirúrgicamente** su traza del resumen (línea de CRONOLOGÍA, CLAVES cuyos orígenes quedan todos marcados y OBJETIVO si lo originó); `{staleSummary: true}` invalida el resumen entero (`stale`) |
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

## Ciclo de vida (`lifecycle`)

El runtime aplica evicción y retención según `options.lifecycle` de `createRuntime()` (internamente, `life`). El nombre
público es solo `lifecycle`: pasar `life` no tiene efecto y no produce ningún aviso. Las opciones son:

| Campo | Tipo | Por defecto | Comportamiento |
|------|------|-------------|----------------|
| `retention` | `"keep"` \| `"none"` | `"keep"` | `"keep"`: la evicción TTL/LRU solo libera memoria, conserva el estado persistido. `"none"`: además borra el estado persistido del store. |
| `sweep` | `"lazy"` \| `"timer"` | `"lazy"` | `"lazy"`: el barrido (TTL + LRU) corre al inicio de cada turno, dentro de la cola del scope; no hace falta cron ni llamar a `sweepNow()`. `"timer"`: además programa un `setInterval` de 60 s con `.unref()` que barre aunque no entre tráfico. `close()` limpia ese intervalo automáticamente. `sweepNow()` fuerza un barrido en cualquier modo. |
| `maxSessions` | número entero > 0 | `200` | Tamaño máximo de la **caché en memoria** de sesiones (no confundir con concurrencia: eso es `queue.maxConcurrent`). Al superarse, el barrido LRU desaloja las sesiones con `updatedAt` más antiguo. |
| `idleTtlMs` | número entero ≥ 0 | `30 * 60_000` (30 min) | Si es finito y > 0, las sesiones inactivas más viejas que este intervalo son eviccionadas por TTL durante el barrido. |

`durableWrites` **no** es una opción de `lifecycle`: pertenece al store, ver §Store de ficheros.

### `close()` — cierre de runtime

`runtime.close({ timeoutMs })` es idempotente y realiza las siguientes acciones:

1. Llama a `clearInterval(sweepTimer)` si hay un intervalo activo (solo en modo `"timer"`).
2. Fija `closed = true` para que `runtime.send()` lance `INPUT_INVALID: "runtime is closed"`.
3. Persiste el estado pendiente de todos los scopes (`promise.tail` en raza con `timeoutMs`).
4. Limpia `scopes.clear()` al finalizar.
5. Es seguro llamar `close()` varias veces sin excepción.

Un turno que ya estuviera en vuelo al llamar a `close()` **no se cancela**: termina y persiste su estado después del
cierre. Si necesitas que no queden escrituras posteriores, espera a que `send()` resuelva antes de cerrar.

**Importante para adaptadores**: ante `SIGTERM` o intención de apagado, el adaptador debe llamar a `runtime.close()` para volcar el estado pendiente antes de que el proceso termine. Cerrar sin persistir deja los scopes en estado inconsistente.

### `__debug` — solo para depuración

| Campo | Descripción |
|------|-------------|
| `__debug.scopes()` | Devuelve el `Map` completo de scopes (solo uso desarrollo/debug). |
| `__debug.pendingLoads()` | Devuelve el `Map` de cargas pendientes. |

Estos campos **no forman parte del contrato público** y pueden cambiar entre versiones.

## Adjuntos (`attachments`)

`sender.send({ attachments })` acepta imágenes en el núcleo (`kind: "image"`); documentos, audio y vídeo son módulos
opcionales. Tres topes, en este orden:

| Límite | Por defecto | Qué hace |
|---|---|---|
| `maxAttachmentBytes` | 20 MiB | Por adjunto. Superarlo lanza `INPUT_TOO_LARGE`. |
| `maxAttachmentsPerMessage` | 8 | Cuántos adjuntos se procesan por mensaje. El resto se descarta **antes de decodificarlo**. |
| `maxAttachmentBytesPerMessage` | 40 MiB | Suma de bytes por mensaje; también corta antes de decodificar el siguiente. |
| `visionTokensPerImage` | 576 | Tokens que se descuentan del presupuesto de contexto por imagen aceptada. Depende del modelo y del proyector: es una estimación conservadora y el host puede ajustarla. |

Si se recorta algo, el envelope trae **`ATTACHMENTS_TRUNCATED`** una sola vez con `details.kept`, `details.dropped`,
`details.reason` (`maxAttachmentsPerMessage` o `maxAttachmentBytesPerMessage`: el tope que disparó el corte),
`details.droppedNames` (hasta 10 nombres de los adjuntos descartados, si los traían) y los dos topes aplicados. El
adaptador debería decirle al usuario cuántos adjuntos se ignoraron («máximo 8 imágenes por mensaje»), no fingir que se
procesaron todos; con `reason` y `droppedNames` puede recortar y reintentar en vez de adivinar.

**Presupuesto de visión.** Una imagen ocupa ventana aunque no sea texto, y el estimador de contexto solo cuenta
caracteres. Antes de enviar, la sesión descuenta `imágenes aceptadas × visionTokensPerImage` del espacio que queda tras
el historial compactado y el propio mensaje. Si no caben, se envían las que quepan y el envelope trae
**`CONTEXT_IMAGES_OVER_BUDGET`** con `details.kept`, `details.dropped`, `usable`, `usedByHistoryAndText` y `numCtx`. Sin
ventana conocida (`numCtx` desconocido) no se recorta nada: sin dato, un recorte a ciegas sería peor.

El tope va **antes** de normalizar a propósito: cada adjunto se convierte en un `Buffer` en memoria, así que sin tope
un mensaje con 50 imágenes materializa 50 × bytes antes de que nadie decida nada. El coste de esos bytes en el prompt
tampoco entra en el presupuesto de contexto (`budget.js` cuenta caracteres de texto): con `num_ctx` pequeño, una
imagen ocupa ventana sin avisar.

## Presupuesto de contexto (`context`)

`createAgent({ context })` — y `createSession({ context })` por sesión — fijan la ventana con la que se calcula el
presupuesto de entrada (compactación, recorte de resultados de tools, `num_ctx` que se le pasa al bucle).

| Campo | Tipo | Por defecto | Para qué sirve |
|------|------|-------------|----------------|
| `numCtx` | entero > 0 | `null` | Ventana **efectiva** en tokens. Es lo que hace que la compactación se dispare a tiempo. |
| `numPredict` | entero > 0 | `0` | Tokens que se reservan para la respuesta; se descuentan del presupuesto. |
| `safetyRatio` | 0–1 | `0.15` | Colchón sobre la ventana para el error del estimador (chars/4). |

**De dónde sale `numCtx`, en orden de precedencia:**

1. `context.numCtx` explícito — el host sabe con qué se sirve su despliegue. Gana siempre.
2. `provider.options.num_ctx` — lo que el proveedor va a enviar en la petición (el adaptador de Ollama lo expone).
   Es el valor real cuando el host hace `createOllamaProvider({ options: { num_ctx: 4096 } })`.
3. `capabilities().contextWindow` — la ventana **máxima del modelo** (`context_length` de `/api/show`). Último recurso:
   en un modelo de 32k servido a 4096 esto es 8× de más.

Si ninguna de las tres existe, la compactación por tokens no puede dispararse (solo queda `maxHistoryMessages`) y el
primer envelope trae el warning **`CONTEXT_UNKNOWN`**. No es un fallo: es el aviso de que el recorte lo va a hacer el
servidor sin contárselo a nadie.

## Cola de turnos (`queue`)

`createRuntime({ queue })` decide cómo se encolan los mensajes. Hay dos niveles: una cola FIFO **por scope** y un
semáforo **global** por encima.

| Campo | Tipo | Por defecto | Comportamiento |
|------|------|-------------|----------------|
| `maxConcurrent` | entero > 0 | `1` | Turnos generándose a la vez en **todo el proceso**. Con el default, un usuario espera a que termine el turno de otro. Es la perilla de capacidad que más importa: súbela cuando el hardware lo permita (CPU para un modelo local, cuota del proveedor en la nube). |
| `maxDepthPerScope` | entero > 0 | `8` | Mensajes esperando en un scope (el que se está procesando no cuenta). Al superarlo, `send()` lanza `SESSION_BUSY` (`recoverable: true`, `details.retryAfterMs: 1000`). |

Los mensajes del **mismo** scope se procesan siempre en orden, con independencia de `maxConcurrent`: el semáforo solo
decide cuántos scopes distintos avanzan en paralelo. `SESSION_BUSY` no es un fallo del modelo: el adaptador debe
responder «ocupado, prueba en un momento» y reintentar.

## Store de ficheros (`createFileStore`)

`createFileStore({ dir, mode?, durableWrites? })` guarda cada scope en `<sha256(scopeId)>.json` dentro de `dir` (el
`scopeId` nunca aparece en claro en el nombre del fichero).

| Campo | Tipo | Por defecto | Comportamiento |
|------|------|-------------|----------------|
| `dir` | string | — (obligatorio) | Directorio de trabajo; se crea con `mode 0o700` si no existe. |
| `mode` | número | `0o600` | Permisos de cada fichero de estado. |
| `durableWrites` | boolean | `false` | Con `true`, `atomicWrite` hace `fsync` del fichero y del directorio antes del `rename`: sobrevive a un corte de energía. Por defecto es atómico ante *crashes* del proceso, no ante pérdida de energía. **No** es una opción de `lifecycle`. |

### Índice y `list()`

`list()` no recorre el directorio: lee un sidecar `_index.json` que actualizan `save()` y `delete()`. Es O(1) en vez de
leer y parsear cada `.json`, a cambio de una restricción que conviene tener presente:

- El directorio es de **un solo escritor**. Si otro proceso añade o borra `.json` por su cuenta, el índice no lo refleja:
  un fichero borrado sigue apareciendo en `list()` (entrada fantasma) y uno añadido no aparece.
- `store.rebuildIndex()` reconstruye el índice desde el directorio **y lo persiste**. Es lo que hay que llamar tras
  restaurar un backup o tocar los ficheros a mano.
- Si `_index.json` falta o está corrupto, `list()` lo reconstruye solo en la siguiente llamada.
