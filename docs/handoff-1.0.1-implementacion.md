# Handoff de implementación — libAgentKit 1.0.1

**Documento para el agente implementador.** Autocontenido: no necesitas el historial de la revisión para ejecutarlo,
aunque al final hay una matriz de trazabilidad y un anexo de repros por si quieres verificar los síntomas primero.

> Repo: `rdsslab/libAgentKit`, rama `main`, base **1.0.0** (`b3413a4`).
> Suite de base: `node --test tests/` → **178 pass, 2 skipped, 0 fail** (≈27 s).
> Objetivo: **1.0.1** — 15 correcciones de bugs/deuda técnica, 4 mejoras de rendimiento, 3 de calidad, 2 de docs.
> Resultado esperado: **190+ tests en verde, 0 dependencias nuevas, 0 cambios de API pública más allá de los listados.**

---

## 0. Cómo trabajar (léelo antes de tocar nada)

### 0.1 Reglas del proyecto (no negociables)

1. **ESM puro.** `package.json` ya tiene `"type": "module"`. Nada de CommonJS, nada de `require`.
2. **Cero dependencias nuevas.** La única dependencia de runtime es `ajv`. Si una tarea parece requerir una librería,
   la respuesta es no.
3. **El núcleo no importa módulos opcionales.** `tests/architecture.test.js` lo verifica: `src/**` no puede importar
   `tools/`, `eval/`, `examples/`. Solo `node:*` y rutas dentro de `src/`.
4. **Sin estado de módulo mutable** en `src/` salvo constantes congeladas (`Object.freeze`). Es una invariante del
   diseño multiusuario: nada compartido entre sesiones.
5. **Tests con `node:test`** (`node:test` + `node:assert/strict`), offline, sin red, sin modelos. Usa
   `tests/helpers.js` → `createFakeProvider({ script: [...] })`.
6. **Comentarios y docs en español; textos dirigidos al modelo en inglés.** Excepción a corregir: T13.
7. **No reformatees archivos completos.** Cambios quirúrgicos, diffs mínimos y legibles.
8. **No renombres API pública sin que la tarea lo diga.** La API pública está en `src/index.js`.

### 0.2 Comandos

```bash
npm install                 # ajv ya está; no añadas nada
node --test tests/          # suite completa (~27 s)
node --test tests/runtime.test.js   # un archivo
node --test --test-name-pattern="dedupe" tests/   # un caso
```

### 0.3 Flujo recomendado

1. Lee `src/runtime/runtime.js`, `src/core/session.js`, `src/core/state.js`, `src/core/compaction.js`.
2. Ejecuta la suite y confirma 178/2/0 antes de tocar nada.
3. (Opcional pero recomendado) corre los repros del Anexo A para ver los bugs en vivo.
4. Implementa **en el orden de la §2**: los P0 primero, un commit por tarea, suite verde en cada commit.
5. Al final: CHANGELOG (T24), docs (T25), suite completa y matriz de trazabilidad (§7) revisada.

### 0.4 Lo que NO debes hacer

- No introduzcas un `EventEmitter`, ni un logger, ni telemetría: el proyecto usa `hooks.onEvent` y nada más.
- No añadas dependencias de persistencia (SQLite/Redis): si hace falta, va **fuera** de `src/` como módulo opcional.
- No cambies el envelope v2 más allá de T3 (que solo usa bloques ya existentes: `warnings`).
- No "modernices" el estilo (`??=`, bucles, etc. están bien, pero mantén el estilo del archivo que toques).
- No toques `tools/` salvo T10 y T13, y solo en las líneas indicadas.
- No implementes features nuevas (hilos, multiusuario por actor, streaming). No están pedidas.

---

## 1. Mapa de tareas

| ID | Sev | Título | Archivo(s) | Depende de |
|---|---|---|---|---|
| **T1** | P0 | `pendingLoads` envenena el scope para siempre | `runtime.js` | — |
| **T2** | P0 | La evicción LRU borra la persistencia | `runtime.js` | — |
| **T3** | P1 | El dupeo devuelve un envelope FAILED al usuario | `runtime.js` | — |
| **T4** | P1 | El `policyFingerprint` incluye el `system` | `runtime.js` | — |
| **T5** | P1 | La redacción con `q>0` se deshace en la siguiente compactación | `session.js` | — |
| **T6** | P1 | `lifecycle.sweep: "timer"` desactiva toda la evicción | `runtime.js` | T21 |
| **T7** | P2 | Carrera del semáforo: admite `maxConcurrent + 1` | `runtime.js` | — |
| **T8** | P2 | `__runtime` vive fuera del contrato de estado | `runtime.js`, `state.js` | — |
| **T9** | P2 | `conversationId` muerto en el estado v2 | `state.js`, `session.js` | T8 |
| **T10** | P2 | Unidades mezcladas: bytes tratados como chars | `session.js`, `limits.js`, `tools.js` | — |
| **T11** | P2 | La poda de auditoría es silenciosa | `session.js` | — |
| **T12** | P2 | `onTurnStart` llega tarde y no puede rechazar | `runtime.js`, `session.js` | — |
| **T13** | P3 | Marcador en español dentro de un prompt en inglés | `loop.js` | — |
| **T14** | P2 | Cuotas y `auditDroppedCount` se pierden al recargar el estado | `session.js`, `state.js` | — |
| **T15** | P2 | `#effectiveBudget()` serializa los esquemas de tools en cada llamada | `session.js` | — |
| **T16** | P2 | `persist()` bloquea el slot global durante el I/O | `runtime.js` | — |
| **T17** | P3 | `store-file.list()` lee y parsea todos los archivos | `store-file.js` | — |
| **T18** | P3 | `atomicWrite` no es durable (sin `fsync`) | `store-file.js` | — |
| **T19** | P2 | Deriva del resumen: el OBJETIVO original desaparece | `compaction.js` | — |
| **T20** | P3 | `runtime.__debug` objeto con `scopes()` y `pendingLoads()`; ya no expone `_scopes` directamente | `runtime.js`, tests | — |
| **T21** | P2 | No hay `runtime.close()` | `runtime.js` | — |
| **T22** | P3 | Comentario falso sobre "un solo agente por defecto" | `runtime.js` | — |
| **T23** | P1 | `CHANGELOG.md` sin entrada de 1.0.0 | `CHANGELOG.md` | todas |
| **T24** | P1 | Docs desactualizados por los cambios | `docs/*.md` | todas |

---

## 2. Orden de ejecución

```
T1 → T2 → T3 → T4 → T5 → T6(tras T21) → T7 → T8 → T9 → T10 → T11 → T12
                                                   ↓
                            T14 → T15 → T16 → T19 → T13
                                                   ↓
                            T17 → T18 → T20 → T21 → T22 → T23 → T24
```

Racional: los P0 no dependen de nada y son de 5–15 líneas. T6 necesita `close()` (T21) para no dejar un
`setInterval` colgando en los tests. T9 necesita T8 (mismo bloque de código). T23/T24 van al final porque documentan
todo lo anterior.

**Un commit por tarea**, mensaje `fix(runtime): …` / `refactor(session): …` / `docs: …`. Suite verde en cada commit.

---

## 3. Tareas P0

### T1 · `pendingLoads` envenena el scope para siempre

**Archivo:** `src/runtime/runtime.js`, `getEntry()` (líneas ~144-168).

**Síntoma:** si `store.load()` rechaza una vez (disco lleno, JSON corrupto, NFS caído), **todas** las llamadas
posteriores de ese scope reciben la misma promesa rechazada hasta reiniciar el proceso.

**Causa:** la promesa se guarda en `pendingLoads` y solo se borra en el camino feliz.

**Parche:**

```js
// actual (líneas 148-167, resumido)
const loadPromise = (async () => {
  const loaded = await store.load(scopeId);
  ...
  scopes.set(scopeId, entry);
  pendingLoads.delete(scopeId);      // ← solo en éxito
  ...
})();
pendingLoads.set(scopeId, loadPromise);
return loadPromise;

// nuevo
const loadPromise = (async () => {
  const loaded = await store.load(scopeId);
  ...
  scopes.set(scopeId, entry);
  ...
  return entry;                       // sin delete manual
})().finally(() => {
  // Éxito o fallo: la próxima llamada debe volver a intentar la carga.
  pendingLoads.delete(scopeId);
});
pendingLoads.set(scopeId, loadPromise);
return loadPromise;
```

**Tests** (`tests/runtime.test.js`):

```js
test("runtime: a transient store.load failure does not poison the scope", async () => {
  let failures = 1;
  const store = {
    async load() { if (failures-- > 0) throw new Error("disk down"); return null; },
    async save() {}, async delete() {}, async list() { return []; },
  };
  const rt = createRuntime({ provider: createFakeProvider({ script: [{ text: "ok" }] }), store });
  await assert.rejects(() => rt.send({ scopeId: "s1", text: "hola" }));
  const { envelope } = await rt.send({ scopeId: "s1", text: "hola otra vez" });
  assert.equal(envelope.status, "completed");
});
```

**Aceptación:** el test pasa; `stats().scopes` no queda con una entrada zombi.

---

### T2 · La evicción LRU borra la conversación de disco

**Archivo:** `src/runtime/runtime.js` — `DEFAULT_LIFECYCLE` (línea 8) y `evict()` (líneas ~180-197).

**Síntoma:** con `maxSessions: 200`, el mensaje 201 de un usuario **borra su estado persistido**:

```
antes del LRU:  { guardadoA: true }
después:        { guardadoA: false }   ← pérdida de datos
```

**Causa:** `evict()` termina con `if (life.persistence !== "never") await store.delete(scopeId)` y se usa tanto para
TTL como para LRU. `life.persistence` además no existe en los defaults (es una opción fantasma).

**Parche:**

```js
// línea 8
const DEFAULT_LIFECYCLE = Object.freeze({
  idleTtlMs: 30 * 60_000,
  maxSessions: 200,
  sweep: "lazy",           // "lazy" | "timer" | "off"
  retention: "keep",       // "keep" (la evicción es solo de memoria) | "none" (borra el estado)
});

// evict(): borrar el bloque
if (life.persistence !== "never") {
  try { await store.delete(scopeId); } catch { /* ignore */ }
}

// y sustituirlo por
if (life.retention === "none") {
  try { await store.delete(scopeId); } catch { /* ignore */ }
}
```

`deleteScope()` **mantiene** su `store.delete()` explícito: el host pide borrar, no es evicción.

**Cambio de comportamiento (documentar en CHANGELOG):** tras TTL, el usuario recupera su conversación al volver.
Si se quiere el comportamiento anterior, `retention: "none"`.

**Tests:**

```js
test("runtime: LRU eviction frees memory but keeps the persisted state", async () => {
  const store = createMemoryStore();
  const rt = createRuntime({ provider: createFakeProvider({ script: [{ text: "ok" }] }), store,
    lifecycle: { maxSessions: 1, idleTtlMs: 0 } });
  await rt.send({ scopeId: "A", text: "mi color es azul" });
  await rt.send({ scopeId: "B", text: "hola" });           // dispara LRU sobre A
  assert.notEqual(await store.load("A"), null, "A debe seguir en el store");
  assert.equal((await rt.stats()).scopes, 1, "en memoria solo debe quedar una");
  const again = await rt.send({ scopeId: "A", text: "¿qué color?" });   // recarga desde disco
  assert.equal((await rt.getSession("A")).exportState().session.history.length >= 2, true);
});
```

**Aceptación:** el test pasa; con `retention: "none"` el estado sí se borra (test adicional).

---

## 4. Tareas P1

### T3 · El dupeo devuelve un envelope FAILED al usuario

**Archivo:** `src/runtime/runtime.js`, `duplicateResult()` (líneas ~235-258).

**Síntoma:** tras un reinicio, un reintento del webhook recibe `status: "failed"` con `INPUT_DUPLICATE_MESSAGE` y el
adaptador muestra un error por un mensaje **que sí fue respondido**.

**Causa doble:** (a) `recentEnvelopes` (últimos 8) vive solo en RAM, mientras `recentIds` se persiste; (b) el fallback
inventa `messageId: "duplicate:<id>"` y usa `status: failed`.

**Parche:**

```js
import { createEnvelope, addWarning, STATUS } from "../contracts/envelope.js";
import { generateId } from "../core/ids.js";

function duplicateResult(entry, scopeId, messageId) {
  const cached = entry.recentEnvelopes.get(messageId);
  if (cached) return { envelope: cached, deduped: true, replayable: true, scopeId };

  // Sin envelope guardado (reinicio, o id más antiguo que el ring de 8):
  // NO es un fallo. Es "no hay nada nuevo que entregar"; el adaptador no-op.
  const envelope = createEnvelope({
    status: STATUS.CANCELLED,          // "no se ejecutó trabajo; no hay respuesta nueva"
    scopeId,
    messageId: generateId("assistant"),
    inReplyTo: messageId,
  });
  addWarning(envelope, "DUPLICATE_SUPPRESSED",
    "messageId was already processed; no new work was performed");
  return { envelope, deduped: true, replayable: false, scopeId };
}
```

Con esto el resultado de `send()` pasa a ser `{ envelope, deduped, replayable, scopeId }`. Documenta `replayable` en
`docs/ADAPTADORES.md`: `false` → el adaptador **no debe** reenviar nada al usuario.

**Tests:**
1. Mismo `messageId` dos veces en el mismo proceso → segunda respuesta `deduped: true`, `replayable: true`, y el
   envelope es **idéntico** al primero.
2. Nuevo runtime sobre el mismo store + `messageId` repetido → `deduped: true`, `replayable: false`,
   `status: "cancelled"`, warning `DUPLICATE_SUPPRESSED`, **nunca** `status: "failed"`.
3. El historial no crece con el reintento.

**Aceptación:** ningún camino de dupeo produce `status: "failed"`.

---

### T4 · El `policyFingerprint` incluye el `system` (resetea todo al editar el prompt)

**Archivo:** `src/runtime/runtime.js`, `computePolicyFingerprint()` (líneas ~46-58) y `createRuntime` (firma).

**Síntoma:** un `system` con la fecha, el nombre del usuario o la lista de tools de ese usuario cambia solo → **todas
las conversaciones se resetean**:

```
historialAntes: 2 → historialDespues: 2, evento: session.reset:policyFingerprint
```

**Parche:**

```js
// Default: solo lo ESTRUCTURAL. Lo demás (prompt, limits) es política de runtime.
const DEFAULT_FINGERPRINT = Object.freeze({ includeSystem: false, includeLimits: false });

function computePolicyFingerprint({ provider, tools, limits, system }, fp = DEFAULT_FINGERPRINT) {
  const toolNames = (tools ?? []).map((t) => t?.name ?? t?.spec?.name).filter(Boolean).slice().sort();
  const payload = JSON.stringify({
    promptVersion: PROMPT_VERSION,
    providerId: provider?.id ?? null,
    model: provider?.model ?? null,
    toolNames,
    ...(fp.includeLimits ? { limits: limits ?? null } : {}),
    ...(fp.includeSystem ? { system: typeof system === "string" ? system : null } : {}),
  });
  return hash(payload);
}
```

- `createRuntime({ ..., fingerprint = {} })` → `const fp = { ...DEFAULT_FINGERPRINT, ...fingerprint }`.
- Propaga `fp` a `computePolicyFingerprint` en `buildAgentFor`/`getEntry`.

**Tests:**
1. Dos runtimes sobre el mismo store con `system` distinto → **sin** `session.reset`, historial conservado.
2. Con `fingerprint: { includeSystem: true }` → sí resetea (opt-in).
3. Cambiar `limits` no resetea; cambiar el nombre de una tool sí.

**Aceptación:** el reset por política solo ocurre cuando cambia algo estructural.

---

### T5 · La redacción con `q>0` se deshace sola

**Archivo:** `src/core/session.js` — `compact()` (líneas ~390-395, 439) y `#send` (warning del resumen).

**Síntoma:**

```
markMessage(m1, {q:1}) → true
tras marcar:                    resumen omitido (correcto)
tras la siguiente compactación: el texto redactado VUELVE
```

**Causa:** `compact()` pasa `summary: this.#summary` a `compactHistory`, que usa `summary.text` como `currentSummary`
sin mirar `stale`. Además, marcar `stale` borra **todo** el resumen sin decírselo a nadie.

**Parche:**

```js
// compact()
const previousSummary = this.#summary?.stale ? null : this.#summary;
const result = await compactHistory({
  history: this.#history,
  summary: previousSummary,          // ← ignora un resumen redactado
  ...
});
this.#history = result.history;
// el resumen nuevo nace sin `stale`
this.#summary = result.summary;
```

```js
// #send(), al construir el envelope (junto a los earlyWarnings):
if (this.#summary?.stale) {
  addWarning(envelope, "SUMMARY_REDACTED",
    "the derived summary was dropped because a message was redacted; earlier context is lost");
}
```

**Tests:**
1. Enviar mensaje con dato sensible → compactar → `markMessage(id, {q:1})` → `compact()` → siguiente prompt **no**
   contiene el dato.
2. El envelope del turno posterior lleva `SUMMARY_REDACTED`.
3. `markMessage` de un id inexistente sin resumen sigue devolviendo `false`.

**Aceptación:** el texto redactado no reaparece en ningún camino.

---

### T6 · `lifecycle.sweep: "timer"` desactiva toda la evicción

**Archivo:** `src/runtime/runtime.js` — `sweep()` (línea ~200), `createRuntime`, y `close()` (T21).

**Síntoma:** se acepta `sweep: "timer"` pero no hay timer: no hay TTL ni LRU, sin warning ni error.

**Parche:**

```js
// validación al crear
if (!["lazy", "timer", "off"].includes(life.sweep)) {
  throw new AgentKitError("INPUT_INVALID", `lifecycle.sweep must be "lazy" | "timer" | "off" (got ${life.sweep})`);
}

// sweep(): el guard cambia de sentido
async function sweep() {
  if (life.sweep === "off") return;
  ...  // TTL + LRU (sin cambios)
}

// timer: arrancarlo y poder pararlo
let sweepTimer = null;
if (life.sweep === "timer") {
  const every = Math.max(5_000, Math.min(60_000, Math.floor((life.idleTtlMs || 60_000) / 4)));
  sweepTimer = setInterval(() => { sweep().catch(() => {}); }, every);
  sweepTimer.unref?.();   // no mantiene vivo el proceso
}

// dentro del objeto devuelto
async close() { if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = null; } ... }   // ver T21
```

**Tests:**
1. `sweep: "timer"` + `idleTtlMs: 20` + `maxSessions: 1` → tras un `await delay(60)` y un `sweepNow()`, la sesión
   expiró (o, si el timer ya corrió, `stats().scopes` bajó).
2. `sweep: "invalid"` → `INPUT_INVALID` al crear el runtime.
3. `sweep: "off"` → nunca evicciona.
4. `close()` deja el proceso sin handles abiertos (el test termina sin `--force-exit`).

---

### T23 · `CHANGELOG.md` sin entrada de 1.0.0 (ni 1.0.1)

**Archivo:** `CHANGELOG.md`.

La última entrada es `0.11.0` y **documenta `threadId`**, eliminado en 1.0.0. `package.json` dice `1.0.0`.

**Parche:** añadir arriba dos entradas completas (texto listo en §6).

---

### T24 · Docs desactualizados

**Archivos:** `docs/CAMPOS_SESION.md`, `docs/ADAPTADORES.md`, `README.md`.

Ver §6.2 para el contenido exacto a tocar.

---

## 5. Tareas P2/P3 (detalladas)

### T7 · Carrera del semáforo — `runtime.js` líneas ~96-108

**Problema:** `releaseGlobal()` decrementa **antes** de despertar al waiter y el waiter incrementa **al** despertar.
Entre ambos hay un microtask con el slot "libre" → un `send()` nuevo puede tomarlo y el waiter también → `active`
llega a `maxConcurrent + 1`. Latente (no reproducido en 12 envíos concurrentes) pero el invariante está roto.

**Parche (transferencia de slot):**

```js
async function acquireGlobal() {
  if (active < q.maxConcurrent) { active += 1; return; }
  // El slot se hereda: NO incrementar al despertar.
  await new Promise((resolve) => waiters.push(resolve));
}

function releaseGlobal() {
  const next = waiters.shift();
  if (next) { next(); return; }        // transferimos el slot, `active` no cambia
  active = Math.max(0, active - 1);
}
```

Invariante a documentar en un comentario: `active` = (turnos ejecutándose) + (slots reservados a waiters ya
despertados).

**Test:** provider fake que registra `enter/exit`; 12 `send()` en 4 scopes con `maxConcurrent: 1`; aserción:
`maxObservedConcurrency === 1` y `stats().active <= 1` en todo momento (sondea `stats()` con `setInterval(1)`).

### T8 · `__runtime` fuera del contrato — `runtime.js` + `state.js`

**Problema:** el fingerprint y `recentMessageIds` se guardan en `state.__runtime`, que `parseSessionState` **no valida**
nadie. Además `buildSessionState` declara `policyFingerprint`/`recentMessageIds` (y `parseSessionState` los lee de
`session.*`) pero `exportState()` nunca los pasa: dos mecanismos para lo mismo, uno sin contrato.

**Parche:** usar el sitio que ya existe y está validado.

```js
// runtime.js · persist()
const state = entry.session.exportState();
state.session.policyFingerprint = entry.fingerprint;
state.session.recentMessageIds = entry.recentIds.slice(-RECENT_IDS_MAX);
state.updatedAt = new Date().toISOString();
await store.save(scopeId, state);

// runtime.js · getEntry()
const storedFp = loaded?.session?.policyFingerprint ?? null;
// makeEntry(): recentIds desde loaded?.session?.recentMessageIds
```

**Test:** `exportState()` → `store.save` → `store.load` → `parseSessionState(...)` devuelve `policyFingerprint` y
`recentMessageIds` (hoy devuelve `null`/`[]`); no existe la clave `__runtime` en el estado.

### T9 · `conversationId` muerto — `state.js`, `session.js`

Eliminar `conversationId` de `buildSessionState`, `parseSessionState` y `exportState()`; dejar solo `scopeId`.
`parseSessionState` debe seguir aceptando estados sin `scopeId` usando `session.id` como fallback.
**Ojo:** busca usos antes de borrar: `grep -rn "conversationId" src/ tests/ docs/ tools/ scripts/ demo/` y actualízalos
(no hay retrocompatibilidad que preservar). Test: el estado exportado no tiene la clave `conversationId` y
`parseSessionState` sigue funcionando.

### T10 · Unidades mezcladas — `session.js` líneas ~500-510, `limits.js` línea 15, `tools.js`

**Problema:** `maxToolResultChars: this.#effectiveMaxToolResultChars() ?? … ?? this.#limits.maxToolResultBytes` pasa
**bytes** en un campo llamado **chars**; `tools.js` repite el fallback
(`Number.isInteger(limits.maxToolResultChars) ? … : limits.maxToolResultBytes`).

**Parche:** no mezclar; aplicar cada límite en su unidad.

```js
// session.js
maxToolResultChars: this.#effectiveMaxToolResultChars() ?? this.#limits.maxToolResultChars ?? null,
// (maxToolResultBytes viaja aparte en limits y tools.js lo aplica como bytes)

// tools.js: dos límites independientes
const limitChars = Number.isInteger(limits.maxToolResultChars) ? limits.maxToolResultChars : null;
const limitBytes = Number.isInteger(limits.maxToolResultBytes) ? limits.maxToolResultBytes : null;
// 1) si limitChars != null → capHeadTail(text, limitChars) y truncated = true si recortó
// 2) después, si Buffer.byteLength(text) > limitBytes → recorte por bytes (Buffer.subarray + toString) con marcador
```

Documenta en `docs/CAMPOS_SESION.md` §limits: "`maxToolResultChars` recorta por caracteres; `maxToolResultBytes` por
bytes UTF-8; si ambos están, se aplica el más restrictivo".

**Test:** tool que devuelve 200 KB de texto → mensaje al modelo cumple **ambos** límites; `truncated: true`;
con texto multibyte (`"ñ".repeat(100_000)`) el resultado es UTF-8 válido (sin ``).

### T11 · Poda de auditoría silenciosa — `session.js` `#enforceAuditCap` (líneas ~483-497)

Añadir al final:

```js
this.#auditDroppedCount += excess;
this.#auditTruncatedThisTurn = excess;    // nuevo campo privado, se consume en #send
this.#emit(EVENT_TYPES.WARNING ?? "warning", { code: "AUDIT_TRUNCATED", count: excess });
```

y en `#send`, al montar el envelope:

```js
if (this.#auditTruncatedThisTurn > 0) {
  addWarning(envelope, "AUDIT_TRUNCATED",
    `oldest ${this.#auditTruncatedThisTurn} audit entries were dropped (maxAuditMessages)`,
    { dropped: this.#auditTruncatedThisTurn });
  this.#auditTruncatedThisTurn = 0;
}
```

**Test:** `maxAuditMessages: 2`, marcar 4 mensajes `q>0` → el siguiente envelope lleva `AUDIT_TRUNCATED` con
`dropped: 2`; `exportState().session.auditDroppedCount === 2`.

### T12 · `onTurnStart` llega tarde y no puede rechazar — `runtime.js` `runSend` (línea ~269), `session.js`

**Problema:** se invoca **dentro** del job encolado (o sea, después de que el turno anterior terminó) y su retorno se
ignora. Un rate limit por `actorId` así no puede descartar carga: cuando el hook ve el mensaje, ya está en la cola y se
va a ejecutar.

**Parche:** moverlo a `send()` **antes de encolar**, y darle poder de rechazo.

```js
// en send(), tras el dedupe rápido y antes de comprobar la profundidad:
if (typeof hooks.onTurnStart === "function") {
  const decision = await hooks.onTurnStart({
    scopeId, actorId: input.actorId ?? null, messageId, queueDepth: entry.depth,
  }).catch(() => undefined);
  if (decision === false) {
    throw new AgentKitError("RATE_LIMITED", `turn rejected by onTurnStart for scope "${scopeId}"`,
      { details: { scopeId } });
  }
}
```

- Documenta `onTurnStart` puede devolver `false` (rechaza) o `{ retryAfterMs }` (opcional).
- El hook **ya no** se llama en `runSend` (evita doble invocación).
- Añade `RATE_LIMITED` a `ERROR_CODES` como `{ recoverable: true, source: "session" }`.

**Test:** hook que devuelve `false` → `send()` rechaza con `RATE_LIMITED` y `provider.calls.length === 0`; hook que
devuelve `true` → turno normal; el hook se llama exactamente una vez por mensaje.

### T13 · Marcador en español en un prompt en inglés — `loop.js` línea 54

```js
// actual
const marker = `[resultado antiguo descargado — vuelve a llamar la tool si lo necesitas]`;
// nuevo
const marker = `[old tool result released — call the tool again if you need it]`;
```

**Test:** el marcador aparece en inglés y el mensaje sigue siendo ASCII-safe.

### T14 · Cuotas y contador de auditoría se pierden al recargar

**Problema:** `parseSessionState` no parsea `sessionUsage` y el constructor no restaura `auditDroppedCount`. Con la
política de cuotas **por sesión** (única barrera anti-abuso), un usuario que espera el TTL **resetea su cuota**.

**Parche:**

- `state.js`: `buildSessionState` ya recibe `sessionUsage`; asegúrate de escribirlo en `session.sessionUsage` y de que
  `parseSessionState` lo devuelva validado (`turns`, `toolCalls` enteros ≥ 0; `wallClockMs` se ignora).
- `session.js` (constructor, rama `if (state)`):
  ```js
  this.#turnsThisSession = Number.isInteger(parsed.sessionUsage?.turns) ? parsed.sessionUsage.turns : 0;
  this.#toolCallsThisSession = { value: Number.isInteger(parsed.sessionUsage?.toolCalls) ? parsed.sessionUsage.toolCalls : 0 };
  this.#auditDroppedCount = parsed.auditDroppedCount ?? 0;
  ```
- `wallClockMs` **no** se restaura (mide la vida del proceso); documenta el motivo en el comentario.

**Test:** sesión con `maxTurnsPerSession: 2` → 2 turnos → `exportState` → nueva sesión desde ese estado → el tercer
turno falla con `SESSION_LIMIT_TURNS`; `auditDroppedCount` sobrevive.

### T15 · `#effectiveBudget()` serializa todos los esquemas en cada llamada — `session.js`

**Problema:** se llama 4-5 veces por turno y hace `JSON.stringify(this.#registry.specs()).length` cada vez.

**Parche:** cachear por turno.

```js
#turnBudget = null;

#effectiveBudget() {
  if (this.#turnBudget) return this.#turnBudget;
  ...cálculo actual...
  this.#turnBudget = budget;
  return budget;
}
```

Invalidar (`this.#turnBudget = null`) en `#finishTurn`, en `setProvider` y en el constructor.

**Test:** con un registry instrumentado, `specs()` se llama **una** vez por turno.

### T16 · `persist()` bloquea el slot global — `runtime.js` `runSend`

Mover el `await persist(...)` **fuera** del `try/finally` que libera el semáforo:

```js
let envelope;
try {
  envelope = await entry.session.send({ ... });
  rememberEnvelope(entry, messageId, envelope);
} finally {
  releaseGlobal();
}
await persist(scopeId, entry);   // fuera del slot; el tail del scope sigue esperando
return { envelope, deduped: false, replayable: true, scopeId };
```

**Test:** store con `save()` de 20 ms; con `maxConcurrent: 1` y 2 scopes, el tiempo total no debe ser ~2× el del turno
(solo se solapan el I/O, no las generaciones). Alternativa más robusta: provider instrumentado que verifica que no hay
dos `chat()` simultáneos.

### T19 · Deriva del resumen: el OBJETIVO desaparece — `compaction.js`

**Problema:** `combined = [currentSummary, flat]` + `capTail` recorta por el principio, así que el resumen viejo (con
el OBJETIVO original) se tira primero; y `deterministicSummary` calcula el OBJETIVO desde el primer mensaje **del lote
actual**, no del inicio de la conversación. Tras 3-4 compactaciones el objetivo original se pierde.

**Parche:** arrastre estructurado.

```js
/** Conserva OBJETIVO y CLAVES del resumen anterior; descarta su CRONOLOGÍA. */
export function carryForward(previousText, maxChars) {
  if (!previousText) return "";
  const out = [];
  const objetivo = previousText.match(/^OBJETIVO:.*$/m);
  const claves = previousText.match(/^CLAVES:\n(?:- .*\n?)*/m);
  if (objetivo) out.push(objetivo[0]);
  if (claves) out.push(claves[0].trimEnd());
  return capTail(out.join("\n\n"), maxChars).text;
}

// en compactHistory (rama determinista):
const carryBudget = Math.floor(summaryMaxChars * 0.4);
const carry = carryForward(currentSummary, carryBudget);
const flat = deterministicSummary(dropped, { maxChars: summaryMaxChars - carry.length - 2 });
const combined = [carry, flat].filter(Boolean).join("\n\n");
const capped = capTail(combined, summaryMaxChars);
```

**Tests:**
1. 3 compactaciones seguidas → el `OBJETIVO:` del primer resumen sigue presente en el tercero.
2. `carryForward` no arrastra `CRONOLOGÍA`.
3. El total nunca supera `summaryMaxChars`.

### T17 · `store-file.list()` es O(n) lecturas — `store-file.js`

**Opcional.** Mantener un sidecar `_index.json` (`{ [hash]: { scopeId, updatedAt, bytes } }`) actualizado en
`save()`/`delete()`, y que `list()` lo lea solo a él. Si el sidecar falta o está corrupto → reconstruir recorriendo
una vez. **Test:** `save()` ×3 → `list()` lee **un** archivo (instrúmenta `fs.readFile`).

### T18 · `atomicWrite` no es durable — `store-file.js`

`tmp` + `rename` es atómico, pero sin `fsync` no sobrevive a un corte de energía. Dos opciones; elige una y
documéntala:

- **A (recomendada):** `durableWrites: false` por defecto (rápido) + opción `createFileStore({ durableWrites: true })`
  que haga `fh.writeFile` → `fh.sync()` → `rename` → `fsync` del directorio.
- **B:** dejar el código igual y **corregir la afirmación** en `README.md`/`docs/` (no prometer durabilidad).

**Test (solo si A):** con `durableWrites: true` se llama `sync()` (mock de `fs/promises`).

### T20 · `runtime.__debug` reemplaza a `_scopes` — `runtime.js` línea 356

Sustituir el campo público `_scopes: scopes` por:

```js
__debug: {
  scopes: () => scopes,
  pendingLoads: () => pendingLoads,
},
```

El nuevo objeto `__debug` expone getters para inspección de depuración sin
exponer la Map completa. Documentar en `docs/ADAPTADORES.md`: "API de depuración,
no establecer".

**Test:** acceso a `__debug.scopes()` devuelve la Map y `__debug.pendingLoads()`
devuelve la Set; no hay cambios en los tests existentes.

### T21 · Falta `runtime.close()` — `runtime.js`

```js
async close({ timeoutMs = 5_000 } = {}) {
  // T12: si hay un intervalo de sweep activo, detenerlo.
  if (typeof sweepTimer === "number") { clearInterval(sweepTimer); }
  const tails = [...scopes.values()].map((e) => e.tail.catch(() => {}));
  await Promise.race([Promise.all(tails), new Promise((r) => setTimeout(r, timeoutMs))]);
  if (life.retention !== "none") {
    for (const [scopeId, entry] of scopes) { try { await persist(scopeId, entry); } catch {} }
  }
  scopes.clear();
}
```

**Test:** `close()` es idempotente, persiste el estado pendiente y deja el proceso sin handles abiertos.

### T22 · Comentario falso — `runtime.js` línea ~68

Dice *"Without one, every scope shares a single default agent"*, pero `buildAgentFor()` llama a `createAgent(opts)`
**siempre**: hay un agente por scope con o sin factory. Dos opciones:

- Corregir el comentario: *"Cada scope recibe su propio agente. Con `createAgentFor` el host puede además construir
  tools por scope (cachés aisladas); sin él, las instancias de tools se comparten entre scopes aunque el agente no."*
- **Mejor:** cachear el agente por defecto (`let defaultSpec = null; if (!createAgentFor) return defaultSpec ??= …`),
  porque `createAgent()` devuelve un objeto sin estado (todo el estado vive en la sesión). Mantén el registry por
  sesión como está.

**Test:** con 3 scopes sin factory → `createAgent` se llama **una** vez (inyecta un contador con `createAgentFor`
para el caso con factory: 3 veces).

---

## 6. Documentación (T23, T24)

### 6.1 `CHANGELOG.md` — entradas a añadir

```markdown
## [1.0.1] — 2026-12-XX

### Fixed
- runtime: un fallo transitorio de `store.load()` envenenaba el scope para siempre (B1).
- runtime: la evicción LRU borraba el estado persistido de la conversación (B2). Nueva política
  `lifecycle.retention: "keep" | "none"` (default `keep`: la evicción libera solo memoria).
- runtime: un `messageId` repetido devolvía `status: "failed"`; ahora devuelve `cancelled` +
  warning `DUPLICATE_SUPPRESSED` y un flag `replayable` (B3).
- runtime: `policyFingerprint` ya no incluye el `system` por defecto; editar el prompt no resetea conversaciones (B4).
- session: la redacción de un mensaje ya compactado se deshacía en la siguiente compactación (B5).
- runtime: `lifecycle.sweep: "timer"` ahora arranca un barrido real; valores inválidos fallan al crear (B6).
- runtime: carrera del semáforo que podía admitir `maxConcurrent + 1` turnos (B7).
- session: `onTurnStart` se invoca al recibir el mensaje y puede rechazarlo devolviendo `false`
  (nuevo código `RATE_LIMITED`) (B12).
- session: `maxToolResultChars` y `maxToolResultBytes` se aplican cada uno en su unidad (B10).
- session: la poda de auditoría informa `AUDIT_TRUNCATED` en vez de perder entradas en silencio (B11).
- session: `sessionUsage` y `auditDroppedCount` sobreviven a export/import, así que esperar el TTL no resetea cuotas (B14).
- compaction: el `OBJETIVO` del resumen se conserva entre compactaciones (antes derivaba con cada una) (B19).
- store-file: `atomicWrite` con opción `durableWrites` (fsync) y afirmación de durabilidad corregida (B18).

### Changed
- `runtime.send()` devuelve `{ envelope, deduped, replayable, scopeId }`.
- El estado ya no usa `__runtime` (fuera del contrato): `policyFingerprint` y `recentMessageIds` viven en
  `state.session.*` y se validan en `parseSessionState` (B8).
- `conversationId` eliminado del estado: solo `scopeId` (B9).
- `runtime.__debug.scopes()` → inspección de la Map de scopes (API de depuración, no estable) (B20).
- Nuevo `runtime.close()` (B21).

## [1.0.0] — 2026-12-09
## Lo que se eliminó respecto a 0.11.0
- **Hilos de conversación**: `threadId`, `createThreadIndex`, `resolveThreadChain`, `limits.maxThreadDepth` y la
  recuperación por `replyToMessageId` desaparecen. El aislamiento es `scopeId`; el contexto citado se pasa por turno
  (`send({ quoted })`) y no se persiste.
- `STATE_VERSION` 2 y `ENVELOPE_VERSION` 2 (`conversationId` → `scopeId`, `inReplyToMessageId` → `inReplyTo`).

### Added
- `createRuntime()` con cola FIFO por scope, dedupe por `messageId`, TTL/LRU, semáforo global, `onEvict`,
  `policyFingerprint`, `createMemoryStore()` y `createFileStore()`.
- `src/core/budget.js`: presupuesto derivado de la ventana real (`compactAtTokens`, `summaryMaxChars`,
  `maxToolResultChars`, `maxTurnToolChars`) + `capTail`/`capHeadTail`.
- `docs/CAMPOS_SESION.md` y `docs/ADAPTADORES.md`.
```

### 6.2 Otros docs

| Archivo | Cambio |
|---|---|
| `docs/CAMPOS_SESION.md` | Añadir `replayable` (respuesta de `send`), `AUDIT_TRUNCATED`, `RATE_LIMITED`, `sessionUsage` persistido, `lifecycle.retention`, `fingerprint.includeSystem`. Quitar cualquier mención a `conversationId` y a `__runtime`. |
| `docs/ADAPTADORES.md` | Sección "Idempotencia": qué hacer con `deduped: true` y `replayable: false` (**no** reenviar nada al usuario, no mostrar error). Sección "Rate limiting": `onTurnStart` puede devolver `false` → `RATE_LIMITED`. |
| `README.md` | Snippet mínimo de `createRuntime` + los 3 números a subir al mejorar la máquina (`num_ctx`, `maxConcurrent`, `timeoutMs`). Si T18-B: corregir la afirmación de durabilidad. |
| `docs/DECISIONS.md` | Tres decisiones nuevas: (D-20) `retention: "keep"` por defecto; (D-21) fingerprint estructural; (D-22) la evicción no borra estado. |

---

## 7. Criterios de aceptación globales (DoD)

1. `node --test tests/` → **0 fail**, ≥ 190 tests, ≤ 60 s.
2. `package.json`: **sin** dependencias nuevas (`dependencies` = `{ "ajv": … }`, `devDependencies` sin cambios).
3. `tests/architecture.test.js` sigue verde **y** extendido con: `src/runtime/**` solo importa `node:*` y `src/**`
   (ya existe la regla; añade el caso si falta).
4. Ningún `status: "failed"` en el camino de dupeo (test de T3).
5. Ningún texto de resumen redactado reaparece tras compactar (test de T5).
6. Concurrencia observada por el provider `<= maxConcurrent` en todos los tests (T7).
7. `grep -rn "threadId\|replyToMessageId\|conversationId" src/ docs/` → solo apariciones en "lo que se eliminó" o
   ninguna.
8. `CHANGELOG.md` tiene entradas de `1.0.0` y `1.0.1`.
9. Los repros del Anexo A, ejecutados a mano, muestran el comportamiento corregido.

---

## 8. Matriz de trazabilidad (revisión v5 → tareas)

| Hallazgo v5 | Descripción | Tarea |
|---|---|---|
| B1 | `pendingLoads` envenenado | T1 |
| B2 | LRU borra persistencia | T2 |
| B3 | Dupeo devuelve fail | T3 |
| B4 | Fingerprint con `system` | T4 |
| B5 | Redacción se deshace | T5 |
| B6 | `sweep: "timer"` apaga evicción | T6 |
| B7 | Carrera del semáforo | T7 |
| B8 | `__runtime` fuera de contrato | T8 |
| B9 | `conversationId` muerto | T9 |
| B10 | Unidades chars/bytes | T10 |
| B11 | Poda de auditoría silenciosa | T11 |
| B12 | `onTurnStart` tarde | T12 |
| B13 | Envelope con `messageId` inventado | T3 (incluido) |
| B14/B15 | Cuotas y contador de auditoría perdidos al recargar | T14 |
| O1 | Budget serializa en cada llamada | T15 |
| O2 | `persist` dentro del semáforo | T16 |
| O3 | `list()` O(n) | T17 |
| O4 | `atomicWrite` sin fsync | T18 |
| O5 | Deriva del OBJETIVO | T19 |
| O6 | `__debug` público / sin `close()` | T20, T21 |
| O7 | Comentario falso del agente por scope | T22 |
| O8 | Marcador en español | T13 |
| O9 | CHANGELOG y docs | T23, T24 |

---

## Anexo A · Repros para verificar antes/después

Ejecuta con `node <archivo>.mjs` desde la raíz del repo. Todos usan `tests/helpers.js` (no requieren red ni modelos).

### A.1 B1 — poisoning

```js
import { createRuntime } from "./src/runtime/runtime.js";
import { createFakeProvider } from "./tests/helpers.js";
let failures = 1;
const store = { async load() { if (failures-- > 0) throw new Error("disco caído"); return null; },
                async save() {}, async delete() {}, async list() { return []; } };
const rt = createRuntime({ provider: createFakeProvider({ script: [{ text: "ok" }] }), store });
const r1 = await rt.send({ scopeId: "s1", text: "a" }).then(() => "ok", (e) => "ERROR: " + e.message);
const r2 = await rt.send({ scopeId: "s1", text: "b" }).then(() => "ok", (e) => "ERROR: " + e.message);
console.log({ r1, r2 });   // ANTES: ambos ERROR.  DESPUÉS: r1 ERROR, r2 ok
```

### A.2 B2 — LRU borra disco

```js
import { createRuntime } from "./src/runtime/runtime.js";
import { createMemoryStore } from "./src/runtime/store-memory.js";
import { createFakeProvider } from "./tests/helpers.js";
const store = createMemoryStore();
const rt = createRuntime({ provider: createFakeProvider({ script: [{ text: "ok" }] }), store,
  lifecycle: { maxSessions: 1, idleTtlMs: 0 } });
await rt.send({ scopeId: "A", text: "recuerda: azul" });
await rt.send({ scopeId: "B", text: "hola" });
console.log({ guardadoA: (await store.load("A")) !== null });   // ANTES: false.  DESPUÉS: true
```

### A.3 B4 — fingerprint con `system`

```js
import { createRuntime } from "./src/runtime/runtime.js";
import { createMemoryStore } from "./src/runtime/store-memory.js";
import { createFakeProvider } from "./tests/helpers.js";
const store = createMemoryStore(); const events = [];
const mk = (system) => createRuntime({ provider: createFakeProvider({ script: [{ text: "ok" }] }), store, system,
  lifecycle: { idleTtlMs: 0, maxSessions: 10 }, hooks: { onEvent: (e) => events.push(`${e.type}:${e.reason ?? ""}`) } });
const rt1 = mk("Eres un asistente. Hoy es 2026-12-09.");
await rt1.send({ scopeId: "A", text: "mi color es azul" });
const rt2 = mk("Eres un asistente. Hoy es 2026-12-10.");
await rt2.send({ scopeId: "A", text: "¿qué color te dije?" });
console.log({ eventos: events, historial: rt2.__debug.scopes().get("A").session.exportState().session.history.length });
// ANTES: ['session.reset:policyFingerprint'], historial 2.  DESPUÉS: [], historial 4
```

### A.4 B5 — redacción que se deshace

```js
import { createAgent } from "./src/index.js";
import { createFakeProvider } from "./tests/helpers.js";
const provider = createFakeProvider({ script: [{ text: "ok" }] });
const agent = createAgent({ provider, limits: { compactAtMessages: 2 } });
const s = agent.createSession({ system: "sys", scopeId: "A" });
await s.send({ text: "DATO: clave abc123", messageId: "m1" });
await s.send({ text: "otra", messageId: "m2" });
await s.send({ text: "mas", messageId: "m3" });
await s.compact({ reason: "t" });
s.markMessage("m1", { q: 1 });
await s.compact({ reason: "tras-redaccion" });
await s.send({ text: "sigue", messageId: "m4" });
const sys = provider.calls.at(-1).messages.filter((m) => m.role === "system").map((m) => m.text).join("\n");
console.log({ reaparece: sys.includes("abc123") });   // ANTES: true.  DESPUÉS: false
```

---

## Anexo B · Plantilla de PR

```markdown
## Resumen
Implementa el handoff `handoff-1.0.1.md`: 15 fixes (B1-B15), 4 mejoras de rendimiento y 3 de calidad.
Sin dependencias nuevas. Sin cambios de API fuera de los documentados.

## Cambios de comportamiento
- La evicción (TTL/LRU) ya no borra el estado persistido (`lifecycle.retention`, default `keep`).
- `send()` devuelve `{ envelope, deduped, replayable, scopeId }`.
- El fingerprint ya no incluye `system` por defecto (`fingerprint.includeSystem`).
- `onTurnStart` puede rechazar con `RATE_LIMITED`.

## Verificación
- [ ] `node --test tests/` → 0 fail, ≥190 tests
- [ ] Los 4 repros del Anexo A muestran el comportamiento corregido
- [ ] `grep -rn "threadId|replyToMessageId|conversationId" src/` limpio
- [ ] CHANGELOG 1.0.0 + 1.0.1
```
