# Verificación 1.0.1 — 21 de 24 tareas, 2 bloqueantes

**HEAD revisado:** `ce9775b` (`1.0.1`) sobre `1167e22` — 21 commits, 19 archivos, +1696 / −109
**Suite:** `node --test tests/` → **203 tests, 201 pass, 0 fail, 2 skipped** (14,2 s)

El trabajo es bueno: **todas las correcciones de comportamiento que pedía el handoff están implementadas y las he
verificado en ejecución**, con parches quirúrgicos y tests por bug. Quedan **dos cosas sin hacer**, y una de ellas es
la que más duele en una release.

---

## 1. Estado tarea por tarea

| # | Tarea | Verificación | Estado |
|---|---|---|---|
| B1 | `pendingLoads` no envenena el scope | `store.load` falla 1 vez → 2º `send()` = `ok` | ✅ |
| B2 | Evicción TTL/LRU conserva el estado | `maxSessions:1` → estado de `A` conservado | ✅ |
| B3 | Dupeo tras reinicio = `cancelled` + `DUPLICATE_SUPPRESSED` | `cancelled`, `replayable:false`, `deduped:true` | ✅ |
| B4 | Fingerprint estructural (sin `system`/`limits`) | cambiar `system` → `reset=false` | ✅ |
| B5 | Resumen redactado no se reinyecta | `abc123` ya no reaparece tras reciclar; `SUMMARY_REDACTED` | ✅ |
| **B6** | **`sweep:"timer"` evicciona de verdad** | **`scopes=3` con `maxSessions:1`; sin `setInterval` en `src/`** | ❌ **NO HECHO** |
| B7 | Semáforo sin `maxConcurrent+1` | 12 envíos con límite 2 → pico **2** | ✅ |
| B8 | `policyFingerprint`/`recentMessageIds` en `state.session` | `state.__runtime` fuera del estado | ✅ |
| B9 | `conversationId` eliminado | solo `scopeId` en `buildSessionState` | ✅ |
| B10 | `chars` y `bytes` en su unidad, UTF-8 válido | test propio con `ñ`×100k: sin U+FFFD, ≤ ambos límites | ✅ |
| B11 | `AUDIT_TRUNCATED` en vez de poda silenciosa | warning en envelope + `auditDroppedCount=4` | ✅ |
| B12 | `onTurnStart` antes de encolar y puede rechazar | 2º turno → `RATE_LIMITED` (ver §3.6) | ✅ |
| B13 | Marcador de descarga en inglés | `[old tool result released — …]` | ✅ |
| B14 | Cuotas sobreviven a export/import | 3er turno → `SESSION_LIMIT_TURNS` | ✅ |
| B15 | Presupuesto memoizado por turno | `#finishTurn()` lo anula; no es cache de sesión | ✅ |
| B16 | `persist()` fuera del slot global | sigue dentro del `tail` del scope → sin reordenación | ✅ |
| B17 | `list()` con sidecar `_index.json` | 2 scopes OK, `delete()` correcto (ver §3.3) | ⚠️ matiz |
| B18 | `durableWrites` con fsync archivo+dir | escribe y relee | ✅ |
| B19 | `carryForward` del OBJETIVO | tras 3+ compactaciones el OBJETIVO original sigue | ✅ |
| B20 | `_scopes` → `__debug.scopes()` | getters presentes | ✅ |
| B21 | `runtime.close({timeoutMs})` | persiste, doble `close()` inocuo (ver §3.4) | ⚠️ matiz |
| **T22-T24** | **CHANGELOG 1.0.0 + 1.0.1 y docs de campos** | **`CHANGELOG.md` sigue encabezado por `[0.11.0]`** | ❌ **NO HECHO** |

`package.json` sí está en `1.0.1`.

---

## 2. Bloqueante 1 · `sweep: "timer"` sigue siendo un no-op (B6)

No hay commit para esta tarea y el código lo delata:

```js
// runtime.js:216
async function sweep() {
  if (life.sweep !== "lazy") return;      // ← "timer" cae aquí y no barre nunca
```

```js
// runtime.js:371-373 — dentro de close()
async close({ timeoutMs = 5_000 } = {}) {
// T12: si hay un intervalo de sweep activo, detenerlo.
if (typeof sweepTimer === "number") { clearInterval(sweepTimer); }
```

`setInterval` no aparece **en ningún archivo** de `src/`: `sweepTimer` no existe. `typeof` sobre un identificador no
declarado no lanza en ESM, así que la línea es inocua pero **es código muerto que promete algo que no ocurre**, con un
comentario que además se refiere a una tarea («T12») que no está en el repo.

Consecuencia: quien configure `lifecycle.sweep: "timer"` — la opción sigue anunciada en `DEFAULT_LIFECYCLE` y en el
informe v4 §6 — obtiene **cero evicción**: ni TTL ni LRU, memoria creciendo sin techo y sin ningún aviso. Verificado:
`maxSessions: 1`, tres scopes enviados → `stats().scopes === 3`.

Dos salidas, ambas de una línea de decisión:
- **Implementarlo** (`setInterval(...).unref()`, respetando el `clearInterval` que ya está escrito en `close()`), o
- **Rechazarlo**: `if (life.sweep !== "lazy") throw new AgentKitError("INPUT_INVALID", ...)`, que es lo que pedía el
  handoff como alternativa. Con esto además desaparece el código muerto de `close()` y el comentario falso.

---

## 3. Bloqueante 2 · la release no tiene notas ni contrato actualizado

`CHANGELOG.md` **no se tocó**: sigue encabezado por `[0.11.0] — 2026-12-09`, que documenta `threadId` (campo eliminado en
1.0.0) y no dice nada de 1.0.0 ni de 1.0.1. En el repo, las 21 correcciones solo existen como mensajes de commit.

Y los documentos de contrato no mencionan **ninguna** de las piezas nuevas. Búsqueda en `docs/` + `README.md`:

| Pieza nueva | Aparece en |
|---|---|
| `retention` (`"keep"`/`"none"`), `durableWrites`, `fingerprint.includeSystem`, `runtime.close()`, `replayable`, `__debug`, `_index.json` | **solo** en `docs/handoff-1.0.1-implementacion.md` (el documento de trabajo) |
| `RATE_LIMITED`, `AUDIT_TRUNCATED`, `SUMMARY_REDACTED`, `DUPLICATE_SUPPRESSED` | solo en el handoff |
| `lifecycle` (TTL, `maxSessions`, `sweep`, `retention`) | **en ningún sitio**: `CAMPOS_SESION.md` no documenta el ciclo de vida |

El daño concreto, no teórico:

- **`docs/CAMPOS_SESION.md:81`** sigue diciendo que `INPUT_DUPLICATE_MESSAGE` = «reintento con `messageId` ya procesado».
  Ese código ya **no se lanza nunca** (`grep` en `src/`: solo queda su declaración en `errors.js:12`); el reintento ahora
  devuelve `cancelled` + `DUPLICATE_SUPPRESSED`. Un host que lea el doc escribirá el manejador del código equivocado y
  tratará un `cancelled` como éxito.
- **`docs/ADAPTADORES.md:61-68`** sigue con `const { envelope, deduped } = await runtime.send(...)`; el `replayable`
  que ahora devuelve el runtime no está en ninguna guía de adaptador.
- `retention: "keep"` **cambia el comportamiento** de la evicción (antes borraba el estado en TTL/LRU). Sin entrada en el
  CHANGELOG es una regresión silenciosa para quien ya desplegó 1.0.0: el disco crece.

Es exactamente la deuda que se arrastraba desde 1.0.0 y que el handoff marcaba como T22-T24. Con `errors.js` todavía
declarando `INPUT_DUPLICATE_MESSAGE` y ninguna doc nueva, la release está implementada pero **no es consumible**.

---

## 4. Hallazgos nuevos (no estaban en el handoff)

### 4.1 `list()` confía en el sidecar: entradas fantasma y archivos invisibles — P2

`list()` lee `_index.json` y solo reconstruye si falta o está corrupto. Verificado en ejecución:

| Escenario | Resultado |
|---|---|
| `save()` ×2 → `list()` | `A,B` ✅ |
| `unlink()` del archivo de `A` fuera de banda → `list()` | **sigue devolviendo `A`** (fantasma) |
| archivo `.json` nuevo dejado en el directorio → `list()` | **invisible** |
| `store.delete("B")` → `list()` | correcto ✅ |

El rendimiento que se buscaba es real (O(1) vs. leer y parsear cada `.json`), pero el sidecar convierte el directorio en
«single-writer, no tocar a mano». Faltan dos cosas baratas: documentar esa restricción en la cabecera de `store-file.js`
y exponer un `rebuildIndex()` público para que el host repare el índice (útil tras restaurar un backup).

### 4.2 `close()` no cierra: `send()` posterior funciona — P2

```js
await rt.close();
await rt.send({ scopeId: "A", text: "…" });   // → status: "completed"
```

No hay bandera `closed`. Lo verificado es lo bueno (persiste, `historial` restaurado tras reinicio, doble `close()` sin
excepción, `close({timeoutMs:100})` no bloquea más de la cuenta), pero:

- un adaptador que cierre en `SIGTERM` y un mensaje que llegue en ese instante **resucita** el scope y lo vuelve a
  persistir;
- un turno en vuelo termina después del `scopes.clear()` y ejecuta su `persist()`, escribiendo estado **posterior** al
  cierre.

Basta con `closed = true` en `close()` y `throw new AgentKitError("INPUT_INVALID", "runtime is closed")` en `send()`
(mismo patrón que `SESSION_BUSY`), o documentar que `close()` es «flush, no apagado».

### 4.3 `duplicateResult` inventa un `assistant` id distinto en cada reintento — P3

`generateId("assistant")` dentro de la rama sin envelope cacheado: dos reintentos del mismo `messageId` producen dos
`envelope.messageId` diferentes. Con `status: "cancelled"` y `content: []` no hay efecto visible, pero un adaptador que
persista el id del envelope como id de salida generará filas distintas para el mismo mensaje.

### 4.4 `onTurnStart` ve turnos que luego rechaza `SESSION_BUSY` — P3

El hook corre antes del chequeo `entry.depth >= q.maxDepthPerScope`: con la cola llena, el contador de rate-limit del
host sube por turnos que no se van a ejecutar. Ordenar ambos chequeos (cola primero) es un intercambio de dos líneas.

### 4.5 Detalle del reporte

«203 tests in green, 0 skipped»: son **201 pass y 2 skipped** — los dos `frames` que dependen de `ffmpeg` del sistema
(integración opt-in, ya saltaban en 1.0.0). No es un problema; lo anoto para que el número no se copie a las release
notes.

---

## 5. Lo que sí quedó muy bien

Para que no se pierda entre los hallazgos:

- **B1** usa `.finally()` en vez de borrar solo en el camino feliz — la corrección correcta, no la obvia.
- **B5** ataca la causa (`previousSummary` nulo si `stale`) en lugar de limpiar el texto del resumen; el aviso
  `SUMMARY_REDACTED` se emite **una sola vez**, que es lo que evita el spam de warnings por turno.
- **B7** no se limita a «ya no se reproduce»: quita el `active += 1` del waiter, que era el bug de construcción.
- **B10** recorta por bytes **retrocediendo hasta el inicio del carácter**; el test con `ñ`×100k demuestra que no emite
  U+FFFD. Es el tipo de detalle que casi nadie cubre.
- **B16** deja el `persist()` fuera del slot global pero **dentro del `tail` del scope**, que es justo lo que evita el
  lost-update que este cambio podía introducir.
- **B19** con `carryForward` del 40 % del presupuesto: el OBJETIVO original sobrevive a compactaciones encadenadas.

---

## 6. Para cerrar 1.0.1

1. **B6**: implementar el `setInterval(...).unref()` (y borrar el `typeof sweepTimer` muerto) o rechazar `"timer"` con
   `INPUT_INVALID`. Con test: `sweep:"timer"` + `maxSessions:1` → `stats().scopes <= 1`.
2. **CHANGELOG**: entradas `1.0.0` (con lo eliminado: hilos, `conversationId`) y `1.0.1` (las 21 correcciones,
   `retention` como **Changed** y no como Fixed).
3. **Docs**: `CAMPOS_SESION.md` §ciclo de vida (`retention`, `sweep`, `maxSessions`, `idleTtlMs`), corregir la línea 81
   (`INPUT_DUPLICATE_MESSAGE` → `cancelled` + `DUPLICATE_SUPPRESSED`), añadir los 4 warnings y `RATE_LIMITED` a
   `ADAPTADORES.md` con el patrón `replayable`, y retirar `INPUT_DUPLICATE_MESSAGE` de `errors.js` si nadie lo lanza.
4. P2/P3 de §4 cuando toque: `closed`, `rebuildIndex()`, orden del chequeo de cola.

Con esos tres primeros puntos, 1.0.1 pasa de «implementada» a «entregable».
