> **Nota (1.0.6):** este informe describe el diseño tal como estaba en v4. La opción `queue.onBusy` que aparece
> en §3 se retiró en 1.0.5: nunca se leyó y configurarla no cambiaba nada. El resto del documento se conserva
> como registro histórico.

# libAgentKit 1.0 — Harness agnóstico de canal, multiusuario y con presupuesto de contexto

**Informe de arquitectura y plan de corrección — v4 (definitivo)**

> Base revisada: `rdsslab/libAgentKit` **v0.11.0** (commit `9cffe28`, 2026-12-09). Verificado ejecutando el código:
> 149 pass / 2 skipped de 151 tests.
> **Sustituye** a los informes v2 (compactación) y v3 (Telegram). Los defectos de compactación medidos en v2 siguen
> vigentes y se reenumeran en §8; el encuadre de v3 se generaliza en este documento y lo específico de Telegram pasa a
> ser **un ejemplo de adaptador** (§3.3), no parte del diseño.
>
> **Decisiones tomadas contigo y que este informe asume:**
> 1. **Hilos: fuera del harness.** Una sesión = un flujo lineal. El "responder a un mensaje" lo resuelve el adaptador
>    como contexto efímero del turno.
> 2. **Ciclo de vida de sesiones: en el núcleo**, como API de primera clase (`createRuntime`).
> 3. **Cuotas: por sesión**, como hoy. Sin contabilidad por actor en el núcleo.
> 4. **Sin retrocompatibilidad**: se puede romper el contrato. Release **1.0.0**.

---

## 1. Resumen ejecutivo

El harness tiene hoy dos virtudes que conviene no perder de vista: **el estado de conversación está encapsulado por
instancia** (no hay un solo singleton en `src/core/`, verificado) y **el núcleo no importa nada opcional**. Lo que le
falta no es aislamiento, es **el dueño del ciclo de vida**: quién crea, serializa, expira, persiste y deduplica las
sesiones. Hasta ahora eso era trabajo del bot; con la decisión 2 pasa a ser del harness, y eso es lo que convierte a
libAgentKit en un harness de bot y no en una librería de conversaciones.

**La pieza conceptual que unifica todo: `scopeId`.** Es la única frontera de aislamiento del sistema. Una sesión
existe por `scopeId`. Todo lo demás — usuarios, chats, equipos, hilos de Teams, canales de WhatsApp — se resuelve
eligiendo el `scopeId` adecuado, sin que el harness sepa nada del canal:

| Necesidad del canal | Cómo se modela | Código en el harness |
|---|---|---|
| DM de WhatsApp/Telegram | `scopeId = "<canal>:dm:<usuario>"` | ninguno |
| Grupo de WhatsApp | `scopeId = "<canal>:chat:<grupo>"` | ninguno |
| Canal de Teams con hilos | `scopeId = "<canal>:team:<t>/ch:<c>/thread:<t>"` | ninguno |
| Que cada tema tenga su propio contexto | scope más fino | ninguno |

Esto es la respuesta agnóstica al debate de los hilos: **no hay feature de hilos porque el hilo es un `scopeId` más
fino.** Y de regalo resuelve el bug N1 (el resumen cruzaba hilos): con sesiones distintas no hay resumen compartido.

**Lo que hay que arreglar** (§8): 6 P0 — idempotencia, cola, presupuesto derivado, tope del resumen, topes de tool y
gestión de ciclo de vida — más 8 P1 de operación y documentación. El presupuesto es el más urgente en términos de
calidad: **hoy el perfil `tiny` deja 380 tokens libres** para historial + resumen + turno.

---

## 2. Principio rector: agnóstico de canal

El harness **no sabe** qué es un chat, un grupo, un hilo, un mensaje citado, un botón ni una foto. Sabe de:

- **`scopeId`** — frontera de aislamiento (opaca, ≤256 chars, sin caracteres de control).
- **`actorId`** — quién habla (opaco, opcional, solo trazabilidad y hooks; **no** afecta cuotas por decisión 3).
- **`messageId`** — identidad del mensaje entrante (idempotencia).
- **`text`**, **`attachments`**, **`quoted`** — contenido del turno.
- **`out`** — el envelope de salida, que el adaptador convierte en lo que el canal entienda.

### 2.1 Contrato del adaptador (lo que cada canal debe aportar)

| Capacidad | Obligatoria | Contrato | Si el canal no la tiene |
|---|---|---|---|
| Identificar el ámbito | ✅ | `scopeId: string` estable | No se puede aislar: error de configuración del host |
| Entregar mensajes | ✅ | consumir el envelope (`content[]`) y los artefactos | — |
| Id del mensaje entrante | ✅ recomendado | `messageId: string` | El runtime lo genera (y pierde idempotencia) |
| Identidad del hablante | ⬜ | `actorId: string` | Se omite; cuotas siguen siendo por sesión |
| Mensaje citado | ⬜ | `quoted: { text, from?, at? }` | El contexto citado simplemente no existe |
| Adjuntos | ⬜ | `attachments: [{ name, mimeType, bytes }]` | Turno solo texto |
| Preguntas con opciones | ⬜ | bloques `question` del envelope | El adaptador las degrada a texto numerado |
| Artefactos | ⬜ | `artifact` inline o chunked | Se descarga por el protocolo de chunks |
| Eventos en vivo | ⬜ | `onEvent` (metadata) | Se ignoran |

### 2.2 Qué **no** debe hacer el harness

- No interpreta `scopeId` (no lo parte por `:`, no asume jerarquía).
- No sabe que `messageId` es un entero de 32 bits (Telegram) o un ULID (WhatsApp Cloud).
- No reintenta el envío ni conoce límites de tasa del canal: eso es del adaptador.
- No tiene plantillas de UI (botones, quick replies): el envelope emite `question` con `options` y el adaptador decide.

### 2.3 Ejemplos ilustrativos (no parte del diseño)

| Canal | `scopeId` | `actorId` | `messageId` | `quoted` |
|---|---|---|---|---|
| Telegram DM | `tg:chat:<id>` | `tg:user:<id>` | `<chat>:<msg_id>` | `reply_to_message.text` |
| Telegram foro | `tg:chat:<id>:topic:<thread_id>` | `tg:user:<id>` | `<chat>:<msg_id>` | idem |
| WhatsApp | `wa:<phone_number_id>:<wa_id>` | `<wa_id>` | `wamid.<...>` | `context.id` → resolver |
| MS Teams canal | `teams:<team>/<channel>[/<thread>]` | `<aadObjectId>` | `<activity.id>` | `<quotedReply>` |
| CLI local | `cli:default` | `user:local` | generado | ninguno |

---

## 3. Arquitectura propuesta: `createRuntime`

Hoy: `createAgent({provider})` → `agent.createSession()` → el host guarda la sesión donde quiera.
Propuesta: **un runtime que posee las sesiones** y expone una sola llamada de entrada.

```js
import { createRuntime, createMemoryStore, createFileStore } from "@rdsslab/agentkit";

const runtime = createRuntime({
  provider,                                    // obligatorio
  tools: [],                                   // se pueden añadir por sesión con `toolsFor(scopeId)`
  limits: { /* ver §7 */ },
  store: createFileStore({ dir: "./state" }),  // o createMemoryStore() (default)
  queue: { maxConcurrent: 1, maxDepthPerScope: 8, onBusy: "queue" | "reject" },
  lifecycle: { idleTtlMs: 30 * 60_000, maxSessions: 200, sweep: "lazy" },
  hooks: { onTurnStart, onEvict, onCompact, onEvent },
});

const { envelope } = await runtime.send({
  scopeId: "tg:chat:12345",
  messageId: "tg:chat:12345:678",
  text: "¿cuánto es 15% de 240?",
  quoted: { text: "presupuesto: 240", from: "user:99" },
  actorId: "tg:user:99",
});
```

### 3.1 Responsabilidades del runtime (y por qué en el núcleo)

| Responsabilidad | Qué resuelve | Coste |
|---|---|---|
| `getOrCreate(scopeId)` | Correspondencia `scopeId → sesión` deja de ser del host | ~20 líneas |
| **Cola FIFO por sesión** | Hoy `send()` **lanza** `SESSION_CONCURRENT` (`session.js:151`): dos mensajes seguidos = error visible | ~40 líneas |
| **Semáforo global** (`maxConcurrent`) | CPU-only sirve 1 generación; N usuarios = N timeouts | ~25 líneas |
| **Idempotencia por `messageId`** | Los reintentos del webhook son el caso normal con turnos de minutos | ~30 líneas + estado |
| **TTL + LRU** | Sin esto, un bot con 300 chats distintos nunca libera RAM (historial + adjuntos + índice) | ~40 líneas |
| **Persistencia** (`store`) | Un deploy borraba la conversación a todos los usuarios | ~30 líneas (interfaz) |
| **`policyFingerprint`** | Reutilizar un historial con tools/modelo que ya no existen genera errores silenciosos | ~15 líneas |

**Contra honesto de la decisión 2:** el núcleo pasa de ~2 800 a ~3 100 líneas y pierdePureza conceptual ("el harness
no gestiona sesiones"). Mitigaciones que propongo:

- El runtime **no importa nada nuevo**: solo *node builtins* (`node:crypto` para hashes). La regla de arquitectura
  (`tests/architecture.test.js`: el núcleo no importa `tools/`, `eval/`) **no se viola** — verificado que solo
  prohíbe importar módulos opcionales.
- Los adaptadores de persistencia no triviales (SQLite, Redis) **sí** quedan fuera del núcleo.
- Si el consumidor no quiere el runtime, `AgentSession` sigue existiendo y exportándose: el runtime es azúcar sobre
  ella, no un reemplazo. Esto mantiene el camino de escape.

### 3.2 Interfaz del store (pequeña a propósito)

```js
// src/runtime/store.js — solo node:fs, sin dependencias
export function createMemoryStore() {
  const map = new Map();
  return {
    async load(scopeId) { return map.get(scopeId) ?? null; },
    async save(scopeId, state) { map.set(scopeId, state); },
    async delete(scopeId) { map.delete(scopeId); },
    async list() { return [...map.entries()].map(([scopeId, s]) => ({ scopeId, updatedAt: s.updatedAt, bytes: 0 })); },
  };
}
export function createFileStore({ dir, mode = 0o600 }) { /* un JSON por scopeId, escritura atómica tmp+rename */ }
```

Cuatro métodos, todos `async`, todos resolubles con un `Map`. Implementaciones en el núcleo: **memoria** y **archivo**
(JSON por sesión, escritura atómica). Fuera: SQLite, Redis, S3.

Detalle que importa para multiusuario: `createFileStore` debe escribir con permisos `0o600`, nombre de archivo
**hash del `scopeId`** (no el `scopeId` en claro, que puede ser un teléfono), y **nunca** los bytes de adjuntos.

### 3.3 Cola, idempotencia y arranque en frío — el ciclo de un mensaje

```
update del canal
   ↓ adaptador valida y normaliza (scopeId, messageId, quoted, attachments)
   ↓ runtime.send()
   ├─ 1. sweep perezoso de sesiones expiradas (TTL)
   ├─ 2. dedupe: messageId ∈ recentMessageIds(≤256) → devuelve el envelope guardado  ✔ reintento del webhook resuelto
   ├─ 3. getOrCreate(scopeId): store.load → AgentSession({state}) | sesión nueva
   ├─ 4. encolar en la cola del scope (FIFO). Profundidad > maxDepthPerScope → SESSION_BUSY (recoverable, retryAfterMs)
   ├─ 5. esperar turno en el semáforo global (maxConcurrent)
   ├─ 6. hooks.onTurnStart({ scopeId, actorId, messageId, queueDepth })   ← aquí el host aplica rate limit por persona
   ├─ 7. sesión.send() → envelope (con compactación, presupuesto, etc.)
   ├─ 8. store.save(scopeId, exportState()) si policy.persistence === "always" | "on-evict"
   └─ 9. devolver envelope
```

Con esto, tres fallos que hoy son seguros dejan de serlo: **duplicados por reintento** (paso 2), **error visible al
segundo mensaje** (paso 4) y **timeouts en cascada por concurrencia** (paso 5).

### 3.4 Ciclo de vida

| Parámetro | Default | Efecto |
|---|---|---|
| `lifecycle.idleTtlMs` | 30 min | Sesión sin actividad → `onEvict({scopeId, state})` y `store.delete` |
| `lifecycle.maxSessions` | 200 | Al exceder, se desaloja la LRU (con `onEvict` antes) |
| `lifecycle.sweep` | `"lazy"` | Barrido al entrar en `send()`; `"timer"` opcional. **No** deja handles abiertos por defecto (tests y `process.exit` limpios) |
| `policy.persistence` | `"on-evict"` | `"never"` (efímero), `"on-evict"`, `"always"` (cada turno) |

`onEvict` es la pieza que hace que el TTL no destruya información: el host archiva la transcripción y el próximo turno
del usuario empieza limpio (que es exactamente el "context reset + handoff" del que hablaba Anthropic, pero por
inactividad en vez de por límite).

### 3.5 `policyFingerprint`

`sha256(providerId + model + toolNames.sort() + JSON(limits) + PROMPT_VERSION)` guardado en el estado exportado.
Si al cargar no coincide → el estado se descarta con `warning STATE_INCOMPATIBLE` y se emite `SESSION_RESET`. Evita
que un cambio de tools deje un historial con `tool_call` de tools inexistentes (una clase de bug clásica de harness).

---

## 4. Qué se elimina (breaking, release 1.0.0)

| Eliminado | Dónde | Por qué | Sustituto |
|---|---|---|---|
| `threadId` en mensajes | `session.js`, `state.js`, `thread.js` | El hilo es un `scopeId` más fino | `scopeId` |
| `createThreadIndex`, `resolveThreadChain`, `thread.js` | módulo completo | Reconstruía lo que el canal ya da | `quoted` en el turno |
| `replyToMessageId` y la recuperación de cadena | `session.js:229-262` | Cadena sin presupuesto (hasta 8 000 tok) y acoplada al canal | `quoted` |
| `limits.maxThreadDepth`, `thread.*` (opciones de constructor) | `limits.js`, `session.js:72` | Ya no aplican | — |
| `THREAD_REFERENCE_MISSING`, `THREAD_REFERENCE_FOREIGN` | `errors.js` | Ya no aplican | `QUOTED_UNRESOLVED` (warning informativo, opcional) |
| `SESSION_CONCURRENT` como error | `session.js:151` | Debe ser cola, no error | Cola + `SESSION_BUSY` solo al exceder `maxDepthPerScope` |
| `bytes` de adjuntos en el historial | `session.js:482` | Retención de datos personales en RAM y en el estado | `{name, mimeType, sizeBytes, sha256}` |
| `STATE_VERSION 1` | `state.js` | Cambia el esquema | `STATE_VERSION 2` |
| `ENVELOPE_VERSION 1` | `envelope.js` | `conversationId` → `scopeId`; `inReplyToMessageId` → `inReplyTo` (solo trazabilidad) | `ENVELOPE_VERSION 2` |

**No se elimina** `AgentSession` (queda como API de bajo nivel) ni `q` (es útil: los botones 👍/👎 del adaptador lo
alimentan), pero `q` se arregla (§8, R-15/R-16).

---

## 5. Catálogo de campos (para `docs/CAMPOS_SESION.md`)

> Esta sección es la documentación que pediste: qué es cada campo, quién lo pone, para qué sirve y qué no asumir.
> Está escrita para ser copiada tal cual a `docs/` en la release 1.0.

### 5.1 Sesión — `SessionState` (`STATE_VERSION 2`)

| Campo | Tipo | Lo pone | Para qué sirve | Qué **no** asumir |
|---|---|---|---|---|
| `version` | `2` | harness | Versionado del esquema | No es semver: es un entero de esquema |
| `kind` | `"agentkit.session"` | harness | Discriminador para validar al importar | — |
| `exportedAt` | ISO-8601 | harness | Cuándo se serializó | No es la fecha de la conversación |
| `scopeId` | `string` ≤256 | **host** | **Frontera de aislamiento**. Define de quién es el contexto | No lo interpretes dentro del harness: es opaco |
| `sessionId` | `string` | harness | Identidad interna de la instancia | No lo uses como clave de aislamiento |
| `policyFingerprint` | `string` | harness | Detecta que el estado ya no encaja con la config | Si cambia, el estado se descarta |
| `system` | `string \| null` | host | Instrucciones del agente | Se re-inyecta cada turno: **no** lo repitas en `text` |
| `history` | `Entry[]` | harness | Turnos efectivos (§5.2) | No contiene adjuntos ni tool results |
| `summary` | `{text, derived, from, createdAt, truncated}` | harness | Contexto derivado de lo compactado | **Nunca** es verdad garantizada; se marca `derived: true` |
| `pendingQuestion` | `{questionId, messageId, resumeState}` | harness | Pregunta abierta (`ask_user`) para reanudar | Caduca por TTL de sesión |
| `toolNames` | `string[]` | host→harness | Qué tools se usaron (para el fingerprint y auditoría) | No autoriza nada: los permisos son del registry |
| `limits` | `object` | host | Límites efectivos con los que se creó | No se re-aplican al cargar: se usa la config actual |
| `sessionUsage` | `{turns, toolCalls, wallClockMs}` | harness | Cuotas consumidas (por **sesión**, decisión 3) | Un grupo comparte la cuota de todos sus miembros |
| `recentMessageIds` | `string[]` ≤256 | harness | Dedupe persistente entre reinicios | Ventana acotada: no es un log |
| `updatedAt` | ISO-8601 | harness | Base para TTL y LRU | — |

### 5.2 Entrada del historial — `Entry`

| Campo | Tipo | Lo pone | Para qué sirve | Qué **no** asumir |
|---|---|---|---|---|
| `messageId` | `string` | host | Trazabilidad y dedupe | Puede repetirse entre sesiones distintas |
| `role` | `"user" \| "assistant"` | harness | Orden y autoría | No hay `system` en el historial |
| `text` | `string` | host/modelo | Contenido que se reenvía al modelo | Es lo **único** que entra al prompt: si el adaptador necesita el citado, va aquí o en `quoted` del turno |
| `status` | `EnvelopeStatus` | harness | Resultado del turno (auditoría) | No se usa para decidir el contexto |
| `q` | `0..255` | **host** (`markMessage`) | Marca de calidad: `q>0` = malo/ignorado, se excluye del prompt y de la compactación | No borra lo que ya entró en `summary` (R-16) |
| `attachments` | `[{name, mimeType, sizeBytes, sha256, ref?}]` | harness | Metadatos para auditoría | **Nunca** contiene bytes |
| `at` | ISO-8601 | harness | Tiempo del turno | — |

**Campos que ya no existen y qué usar en su lugar:** `replyToMessageId` → `quoted` en el turno (efímero, no persiste);
`threadId` → `scopeId` de la sesión.

### 5.3 Entrada del turno — `send({...})`

| Campo | Tipo | Obligatorio | Semántica | Consejo por canal |
|---|---|---|---|---|
| `scopeId` | `string` | ✅ | Ámbito de aislamiento | DM→usuario, grupo→grupo, canal con hilos→hilo |
| `messageId` | `string` | ⬜ (muy recomendado) | Idempotencia | Usa el id nativo del canal + prefijo del scope |
| `text` | `string` | ✅ si no hay adjuntos | Texto del usuario | Recorta a un máximo razonable (p. ej. 8 000 chars) |
| `quoted` | `{text, from?, at?}` | ⬜ | Contexto del mensaje respondido | Solo si el canal lo da; acótalo (≤400 chars) |
| `actorId` | `string` | ⬜ | Quién habla | Úsalo en `onTurnStart` para rate limit por persona |
| `attachments` | `[{name, mimeType, bytes}]` | ⬜ | Bytes del turno | Se envían al modelo **solo ese turno**; al historial van metadatos |
| `meta` | `object` | ⬜ | Metadatos del canal (no interpretados) | Nunca metas secretos: se copia a eventos |
| `signal` | `AbortSignal` | ⬜ | Cancelación | Conéctalo a `message.delete`/timeout del canal |

### 5.4 Salida — `Envelope` (`ENVELOPE_VERSION 2`)

| Campo | Tipo | Para qué sirve | Consejo por canal |
|---|---|---|---|
| `version` | `2` | Validación | — |
| `status` | `completed \| needs_input \| failed \| cancelled` | Resultado | `needs_input` → renderiza la pregunta con botones |
| `scopeId` | `string` | Eco del ámbito | Úsalo para enrutar la respuesta al chat correcto |
| `messageId` | `string` | Id del mensaje del **agente** | Persístelo si el canal permite editar (streaming/typing) |
| `inReplyTo` | `string \| null` | Trazabilidad | No implica recuperación de contexto |
| `content` | `Block[]` | Lo que hay que entregar | `text`, `json`, `artifact`, `question` |
| `toolExecutions` | `[{callId, tool, round, ok, durationMs, resultBytes, truncated}]` | Auditoría y telemetría | Útil para "¿por qué tardó?" |
| `warnings` | `[{code, message, details?}]` | Degradaciones explícitas | **Muéstralos al operador**, no al usuario final |
| `usage` | `{inputTokens, outputTokens, ...}` | Coste y presupuesto | Con Ollama, `prompt_eval_count` real (R-10) |
| `error` | `{code, message, recoverable, source}` | Fallo | `recoverable: true` → ofrece reintentar |

### 5.5 Códigos nuevos del contrato

| Código | Tipo | Cuándo | Qué debe hacer el adaptador |
|---|---|---|---|
| `INPUT_DUPLICATE_MESSAGE` | error (info) | `messageId` ya procesado y sin envelope guardado | Reintentar con otro id o ignorar |
| `SESSION_BUSY` | error (`recoverable`) | Cola del scope llena | Avisar "hay N mensajes por delante" |
| `SESSION_QUEUED` | evento | Turno encolado | Mostrar "escribiendo…" |
| `SESSION_RESET` | evento | `policyFingerprint` cambió | Silencioso; opcional informar |
| `QUOTED_UNRESOLVED` | warning | `quoted` presente pero vacío/ilegible | Degradar a turno sin cita |
| `STATE_INCOMPATIBLE` | warning | Estado cargado no encaja | Informar al operador |
| `CONTEXT_TRUNCATED_SUSPECTED` | warning | `prompt_eval_count ≥ 0.95 × num_ctx` | Alerta al operador (R-10) |

---

## 6. Escalado por hardware

Tu principio — *"si en una máquina muy limitada va aceptable, en una mejor irá mejor"* — se implementa con **una sola
regla**: *ningún umbral del harness puede ser una constante; todos se derivan de la ventana detectada y de la
concurrencia configurada.* Así, mejorar la máquina = subir `num_ctx` y `maxConcurrent`, sin tocar código.

### 6.1 Modelo de coste

```
coste_turno ≈ Σ_rondas [ prompt_tokens(ronda) / vel_prompt + out_tokens / vel_generación ]
```

Con historial de tamaño *h*, cada ronda re-procesa `fixed + h + tool_outputs`. Por eso **el presupuesto de contexto es
una palanca de latencia, no solo de calidad**: recortar 1 000 tokens de historial ahorra 1 000 tokens de prompt *en
cada ronda* (hasta 4).

### 6.2 Presupuesto derivado (medido con el perfil `tiny`, system 142 tok + esquemas de tools)

| Configuración | `num_ctx` | tools | Overhead | Margen 15% | **Libre** | Compactar en |
|---|---:|---:|---:|---:|---:|---:|
| `tiny` actual | 4096 | 5 | 1 053 | 614 | **380** | nunca (umbral `null`) |
| `tiny` propuesto | 4096 | 3 | 691 | 614 | **742** | 445 |
| `tiny` propuesto | **8192** | 3 | 691 | 1 229 | **4 224** | 2 534 |
| `small` | 8192 | 5 | 1 053 | 1 229 | **3 863** | 2 318 |
| servidor mejor | 32768 | 8 | ~1 700 | 4 915 | **24 100** | 14 460 |

**Consecuencia operativa:** con 380 tokens libres, el bot no sostiene más de dos turnos sin que Ollama trunque el
prompt — y como conserva la *cola*, lo que pierde es el **system prompt y el resumen**. Subir a 8 192 y bajar a 3
tools multiplica por **11** el espacio libre.

### 6.3 Capacidad esperada por clase de máquina (con tus propias mediciones)

Tu tabla comparativa da p50 ≈ 84 s por turno con `qwen3.5:0.8b` en i3-1115G4 (CPU). Con `maxConcurrent: 1`:

| Clase | `maxConcurrent` | `num_ctx` recomendado | Turnos/min teóricos | Usuarios activos cómodos* |
|---|---:|---:|---:|---:|
| i3 CPU (hoy) | 1 | 8 192 | ~0,7 | 2–3 |
| VPS 4 vCPU / 8 GB | 1–2 | 16 384 | ~1,4 | 5–8 |
| Servidor con GPU (p. ej. 24 GB) | 4–8 | 32 768 | ~12–20 | 50+ |

\* Asumiendo turnos de 1–2 mensajes cada pocos minutos. Con `maxConcurrent > 1` hay que subir `timeoutMs`, porque cada
generación compite por la misma CPU/GPU.

**Esto es lo que hay que documentar en el README**: qué tres números subir al mejorar la máquina (`num_ctx`,
`maxConcurrent`, `timeoutMs`) y qué warning vigilar (`CONTEXT_TRUNCATED_SUSPECTED`).

---

## 7. Configuración de límites propuesta (sin retrocompatibilidad)

```js
limits: {
  // turno
  maxToolRounds: 3,            // de 4: menos rondas = menos re-proceso de prompt
  maxToolCallsPerTurn: 6,      // de 8
  timeoutMs: 120_000,          // de 60_000: los turnos reales en CPU tardan más
  providerTimeoutMs: 240_000,
  providerRetries: 2,

  // contexto (derivados por budget.js, no a mano)
  compactAtTokens: "auto",     // ← derivado: 60% de lo libre
  keepRecentTokens: "auto",    // ← derivado: 40% de lo libre
  summaryMaxChars: "auto",     // ← derivado: 30% de lo libre (con tope duro)
  maxToolResultChars: "auto",  // ← derivado: 20% de lo libre
  maxTurnToolChars: "auto",    // ← derivado: 50% de lo libre

  // sesión
  maxHistoryMessages: 60,      // de 200: con 4 224 tok libres, 200 mensajes es ficción
  maxTurnsPerSession: 200,
  maxToolCallsPerSession: 400,
  maxWallClockMsPerSession: 30 * 60_000,

  // auditoría
  maxAuditMessages: 50,        // ← nuevo: tope para mensajes q>0 (R-15)
  recentMessageIdsMax: 256,    // ← nuevo: dedupe persistente (R-1)
  retainAttachmentBytes: false // ← nuevo: los bytes no viven en el historial
}
```

`sweep de perfiles`: `resolveModelProfile` ya detecta tamaño y contexto; el runtime debe **derivar** los `"auto"` de
`resolveInputBudget({numCtx, numPredict, systemChars, toolSchemaBytes})` (ver §8, R-4).

---

## 8. Qué arreglar (backlog unificado)

Leyenda: **[N]** nuevo con este informe · **[V]** del informe v2 (sigue vigente) · **[X]** obsoleto por las decisiones.

### P0 — bloqueantes

| ID | Qué | Detalle | Tamaño |
|---|---|---|---|
| **R-1** [N] | **Idempotencia por `messageId`** | `recentMessageIds` acotado (256) en el estado + mapa `messageId → envelope` (últimos 8). Repetido → mismo envelope, sin duplicar turno. Persistente entre reinicios. | 30 + test |
| **R-2** [N] | **Cola FIFO por scope** | Sustituye el `throw SESSION_CONCURRENT` de `session.js:151`. `maxDepthPerScope` → `SESSION_BUSY`. Emite `SESSION_QUEUED`. | 40 + test |
| **R-3** [N] | **Semáforo global `maxConcurrent`** | Default 1 (CPU). Con backpressure: la cola del scope no crece si no hay hueco global. | 25 + test |
| **R-4** [V] | **`budget.js`** | Derivar de `num_ctx − num_predict − overhead − margen`; **activos por defecto**. Módulo puro, sin imports del núcleo de proveedores (regla de arquitectura). | 80 |
| **R-5** [V] | **Tope del resumen** | `capTail` con recorte por el principio; `stats.summaryTruncated`; warning `SUMMARY_TRUNCATED`. Hoy crece 171→1 535 tok en 5 compactaciones (medido). | 30 |
| **R-6** [V] | **Topes de tool** | Por resultado (cabeza+cola) y **acumulado por turno** con poda intra-turno de los resultados viejos. `maxToolResultBytes: 64 KB` ≈ 16 000 tok = 42× el presupuesto libre de `tiny`. | 60 |

### P1 — operación multiusuario y documentación

| ID | Qué | Detalle |
|---|---|---|
| **R-7** [N] | **Runtime + store** (§3) | `createRuntime`, `createMemoryStore`, `createFileStore` (JSON por sesión, `0o600`, nombre = hash del scope). |
| **R-8** [N] | **TTL + LRU + `onEvict`** | Barrido perezoso en `send()`; `onEvict({scopeId, state})` para archivar transcripciones. |
| **R-9** [N] | **`policyFingerprint`** | Rechaza estados incompatibles con `warning STATE_INCOMPATIBLE` + `SESSION_RESET`. |
| **R-10** [V] | **`prompt_eval_count` → visibilidad** | Warning `CONTEXT_TRUNCATED_SUSPECTED` (`≥ 0.95 × num_ctx`) y calibración de `estimateTokens` por modelo. |
| **R-11** [N] | **`docs/CAMPOS_SESION.md`** | §5 de este informe, listo para copiar. Es el entregable que pediste. |
| **R-12** [N] | **`docs/ADAPTADORES.md`** | Contrato de §2.1 + ejemplo genérico + tabla ilustrativa de canales. Sin acoplar a ninguno. |
| **R-13** [N] | **Adjuntos como referencia** | Historial: `{name, mimeType, sizeBytes, sha256, ref?}`. Bytes solo en el turno. `exportState` nunca los incluye. |
| **R-14** [V] | **Resumen estructurado** | `OBJETIVO` / `CLAVES` (regex: ids, números, rutas, URLs, restricciones) / `CRONOLOGÍA`, con recorte por el principio y la línea "no continúes esta lista". Para 0.8B es medible. |

### P2 — calidad

| ID | Qué |
|---|---|
| **R-15** [V] | Tope de auditoría para `q>0` (`maxAuditMessages`): hoy no cuentan para ningún umbral y nunca se sueltan (medido: 40 de 44 retenidos). |
| **R-16** [V] | `q` debe poder invalidar un `summary` ya generado (hoy `markMessage` devuelve `false` si el mensaje ya fue compactado). |
| **R-17** [V] | Un único bloque `system` (hoy hasta tres: prompt + resumen + contexto de hilo). Las plantillas de Qwen/Llama/Gemma solo renderizan el primero. **Con los hilos fuera, quedan dos** — el fix es más barato ahora. |
| **R-18** [V] | **Resuelto 2026-12-09** con el modelo "1 agent por conversación": `createRuntime({ createAgentFor(scopeId) })` da a cada scope su propio agent (tools, cachés, system, límites); el provider se comparte. El fingerprint es por scope. Además los handlers reciben `ctx = { scopeId, sessionId, messageId, callId, signal }` (antes solo `callId+signal`), lo que permite cachear por tenant aun compartiendo instancias. `toolsFor(scopeId)` queda absorbido por `createAgentFor`. |
| **R-19** [N] | `onTurnStart({scopeId, actorId, messageId, queueDepth})`: el único gancho de rate limit por persona, ya que las cuotas son por sesión (decisión 3). |

### Lo que **se cae** del backlog

| ID v2/v3 | Motivo |
|---|---|
| **N1** resumen que cruza hilos | Con hilos fuera no existen hilos; y con `scopeId` fino cada tema tiene su propio resumen. |
| **N4** `send()` sin `threadId` mezcla hilos | Ya no hay `threadId`. |
| **P1-10** chain de hilo sin presupuesto (8 000 tok) | Desaparece `resolveThreadChain`. |
| **M-1..M-8** (v3) | Se convierten en R-1, R-2/R-3, R-7/R-8, R-13, R-18, R-19. |
| **P0-4** (v2) resumen por hilo | No se implementa nunca. |

**Balance:** 13 items en v2 + 8 huecos en v3 → **6 P0, 8 P1, 5 P2**, de los cuales 9 son nuevos por el cambio de
arquitectura y 9 de los viejos quedan cerrados o absorbidos.

---

## 9. Tests a añadir

**Runtime y ciclo de vida (nuevos):**
1. Dos `send()` con el mismo `messageId` → mismo envelope, historial sin duplicar (incluso tras `store.save`/`load`).
2. Dos `send()` concurrentes al mismo `scopeId` → se serializan; el historial queda en orden y completo.
3. `maxDepthPerScope: 1` + 3 mensajes → el tercero recibe `SESSION_BUSY` con `retryAfterMs`.
4. `maxConcurrent: 1` con 2 scopes → ninguna generación solapada (verificado con un provider fake que registra entrada/salida).
5. TTL: sesión inactiva > `idleTtlMs` → `onEvict` recibe el estado y `store.list()` no la incluye.
6. LRU: `maxSessions: 2` + 3 scopes → se desaloja la menos reciente.
7. `policyFingerprint` distinto → `SESSION_RESET`, historial vacío, sin excepción.
8. `createFileStore`: escritura atómica (no queda `.tmp`), permisos `0o600`, nombre de archivo ≠ `scopeId` en claro.
9. **Aislamiento de privacidad**: dos scopes con tools que devuelven contenido distinto → el prompt del segundo no contiene texto del primero (test de no-regresión).

**Contrato (nuevos):**
10. `send({quoted})` → el texto citado aparece en el prompt **solo** en ese turno y no queda en el historial.
11. Envelope v2 valida `scopeId` y `inReplyTo`; rechaza v1.
12. `STATE_VERSION 2` rechaza estados v1 con `STATE_INCOMPATIBLE` (no con un TypeError genérico).

**Presupuesto y compactación (v2, vigentes):**
13. 6 compactaciones → `summary.length <= summaryMaxChars` y el total activo no crece monótonamente.
14. El resumen conserva el mensaje **más reciente** que se soltó.
15. `resolveInputBudget({numCtx:8192, numPredict:2048, systemChars:566, toolSchemaBytes:2344})` → `usable ≈ 4224`.
16. Tool que devuelve 64 KB → mensaje `<= maxToolResultChars`, `truncated: true`.
17. Turno con 5 resultados grandes → suma `role:"tool"` `<= maxTurnToolChars`.
18. `prompt_eval_count = 0.97 × num_ctx` → warning `CONTEXT_TRUNCATED_SUSPECTED`.

**Arquitectura:**
19. `src/runtime/**` solo importa `node:` builtins y `src/core|contracts` (extender el test existente).
20. Un store de ejemplo **fuera** del núcleo (SQLite falso) demuestra que la interfaz es suficiente.

---

## 10. Plan por fases

| Fase | Contenido | Criterio de salida |
|---|---|---|
| **0 · Romper y sanear (2–3 días)** | R-1, R-2, R-3; `num_ctx` 8 192 y 3 tools en `tiny`; `maxHistoryMessages: 60`; release `1.0.0-rc.1` | 5 usuarios concurrentes y reintentos de webhook sin duplicar turnos ni timeouts en cascada |
| **1 · Presupuesto (semana 1)** | R-4, R-5, R-6, R-10 | Cero `CONTEXT_TRUNCATED_SUSPECTED`; el resumen no crece entre compactaciones |
| **2 · Runtime y docs (semana 2)** | R-7, R-8, R-9, R-11, R-12, R-13 | `docs/CAMPOS_SESION.md` y `docs/ADAPTADORES.md` publicados; deploy sin pérdida de conversaciones |
| **3 · Eliminar hilos (semana 2–3)** | Borrar `thread.js`, `replyToMessageId`, `STATE_VERSION 2`, `ENVELOPE_VERSION 2` | El núcleo baja de líneas y la suite sigue en verde |
| **4 · Calidad (semana 3+)** | R-14, R-15, R-16, R-17, R-18, R-19 | `core.v1` con mejora medible en `qwen3.5:0.8b` |
| **5 · Futuro** | Adaptadores SQLite/Redis; `maxConcurrent` por perfil; segundo canal (WhatsApp) sin tocar el núcleo | Un canal nuevo = solo un adaptador |

La fase 3 (borrar) va **después** de la 2 a propósito: primero se demuestra que el runtime funciona sin hilos, luego se
borra. Al revés se arriesga un árbol roto sin red de tests.

---

## 11. Riesgos y cosas que NO haría

**Riesgos de las decisiones tomadas (asumidos a conciencia):**

| Riesgo | Mitigación |
|---|---|
| El núcleo pierde "minimalismo" al incluir el runtime | Runtime = azúcar sobre `AgentSession`; adaptadores pesados fuera; ~200 líneas, cero dependencias nuevas |
| Cuotas solo por sesión: en un grupo, un usuario consume la cuota de todos | `onTurnStart` (R-19): 5 líneas en el host para rate limit por `actorId`. Documentarlo como responsabilidad del adaptador |
| Sin hilos, dos temas simultáneos en un chat se mezclan | `scopeId` más fino si el canal lo permite; ventana corta; comando explícito `/nuevo`; TTL de sesión |
| Un `scopeId` mal calculado por el host mezcla usuarios | Es **el** invariante de seguridad: test de privacidad (test 9) + validación de que `scopeId` no está vacío + documentación con ejemplos por canal |

**No haría:**

- **Detección de tema por modelo** (pedirle a un 0.8B que decida si es un tema nuevo): añade latencia y una fuente de
  error silenciosa. Si hace falta, comando explícito.
- **Resumidor LLM por defecto en `tiny`**: con 0.8B el resumen es peor que una lista determinista y cuesta una
  llamada de minutos. La estrategia determinista de `compaction.js` es correcta; lo que falta es acotarla.
- **Lógica de canal dentro del harness** (botones, formato, límites de tasa, reintentos de envío): todo eso es del
  adaptador. Si aparece en `src/`, es un bug de diseño.
- **`run_command` activo por defecto en un bot multiusuario**: el allowlist impide ejecutar binarios arbitrarios, no
  impide leer todo lo que el proceso puede leer. Off por defecto; si se activa, cwd por `scopeId`.
- **Persistir estados sin política de borrado**: `delete(scopeId)` explícito + TTL + `onEvict` que respete la retención
  que exija tu jurisdicción. El estado contiene texto de conversación.
- **Subir `maxToolRounds` para compensar un contexto corto**: más rondas = más re-proceso de prompt = más lento y más
  truncado.

---

## 12. Historial

| Fecha | Versión | Cambio |
|---|---|---|
| 2026-12-09 | 0.10.0 (`8c29d4f`) | Revisión de compactación: P0-1..P0-3, P1-4..P1-6, P2-7..P2-8 |
| 2026-12-09 | 0.11.0 (`9cffe28`) | Revisión de `q`, `threadId` e índice configurable; N1-N5; P0 verificados vigentes |
| 2026-12-09 | 0.11.0 | v3: encuadre Telegram multiusuario; auditoría de aislamiento M-1..M-8 |
| 2026-12-09 | 0.11.0 | **v4 (este):** agnóstico de canal; hilos eliminados a favor de `scopeId`; runtime + store en el núcleo; cuotas por sesión; sin retrocompatibilidad (1.0.0); catálogo de campos; modelo de escalado por hardware |
