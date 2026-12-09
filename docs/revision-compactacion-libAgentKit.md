# Revisión de compactación y presupuesto de contexto — libAgentKit

> **v2 · revisión de la versión 0.11.0** (commit `9cffe28`, 2026-12-09).
> Versión anterior revisada: 0.10.0 (commit `8c29d4f`).
> Todos los números se obtuvieron **ejecutando el código del repo en local**; los repros están indicados.
> Criterio de evaluación: el objetivo declarado del proyecto — modelos de 0.8B–4B, CPU-only, `num_ctx` 4096–8192.

---

## 1. Resumen ejecutivo (0.11.0)

**Los tres hallazgos P0 de la revisión anterior siguen intactos.** El commit de 0.11.0 añade tres features
(`q`, `threadId`, índice configurable) que no tocan el sistema de presupuesto de contexto, y dos de ellas
**interactúan mal con la compactación**:

| Cambio en 0.11.0 | ¿Está bien implementado? | ¿Interactúa bien con la compactación? |
|---|---|---|
| `q` (calidad de mensaje, 0..255) | Mecánica correcta y testeada por dentro | ❌ no puede limpiar el resumen, y su retención de auditoría no tiene tope |
| `threadId` (hilos en la sesión) | Filtrado correcto en el prompt | ❌ **el resumen cruza hilos**: el aislamiento desaparece en cuanto compactas |
| Índice de hilos configurable | Bien (defaults retrocompatibles) | Neutro, pero el *chain* reinyectado sigue sin presupuesto |

Y un dato de proceso: **ninguna de las tres features tiene tests**. `grep -rn "markMessage\|threadId\|snippetChars" tests/`
devuelve 0 coincidencias. La suite está en verde (149 pass / 2 skipped de 151), pero no cubre el código nuevo.

| Hallazgo | Estado 0.10.0 | Estado 0.11.0 |
|---|---|---|
| P0-1 resumen sin tope (crece indefinidamente) | Abierto | **Abierto, verificado** (`compaction.js:93`) |
| P0-2 auto-compactación desactivada y no derivada del `num_ctx` | Abierto | Abierto (`limits.js:15,25`) |
| P0-3 consumo intra-turno sin tope | Abierto | Abierto (`limits.js:14`) |
| P1-4 medir con `prompt_eval_count` | Abierto | Abierto |
| P1-5 resumen estructurado | Abierto | Abierto |
| P1-6 múltiples bloques `system` | Abierto | **Empeoró**: ahora conviven con el resumen de hilos cruzados |
| N1 resumen cruza hilos | — | **Nuevo, P0** |
| N2 `q` no puede limpiar un resumen ya generado | — | **Nuevo, P1** |
| N3 retención de auditoría `q>0` sin tope | — | **Nuevo, P1** |
| N4 `send()` sin `threadId` mezcla todos los hilos | — | **Nuevo, P2 (documentado, pero silencioso)** |
| N5 cero tests para las features nuevas | — | **Nuevo, P0 de proceso** |

---

## 2. Qué cambió en 0.11.0, revisado

### 2.1 `q` — marca de calidad de mensaje

`session.markMessage(messageId, { q })`, con `q` en 0..255; `q>0` = mensaje malo/ignorado. Se conserva en el
historial y en `exportState()` para auditoría, pero se excluye del prompt (`session.js:502`), del cómputo del
presupuesto (`session.js:511-514`) y de la generación de resúmenes nuevos (`compaction.js:62-79`, filtro `isBad`).

**Lo que está bien:** el filtro se aplicó de forma consistente en los tres sitios correctos, `q == 0` se omite del
estado serializado (retrocompatible), y `validateHistoryEntries` lo valida en la importación. El uso de identidad de
objeto (`Set` sobre las mismas referencias) en `compactHistory` es correcto y O(n).

**Lo que falta:** ver N2 y N3 abajo. El changelog dice "excluidos del contexto enviado al modelo" sin matices; en la
práctica solo aplica a mensajes que (a) siguen en `#history` y (b) aún no han entrado en un resumen.

### 2.2 `threadId` — hilos dentro de una sesión

Se acepta en `send()`, se hereda del `replyTo` cuando aplica, y el prompt filtra `entry.threadId !== threadId`
(`session.js:503`), dejando pasar los mensajes legacy sin `threadId`.

**Verificado que funciona a nivel de prompt** (repro `/tmp/v2.mjs`):

```
Contexto enviado en el turno del HILO B:
   system: sys
   user: HILO B: bug en el parser de fechas      ← solo su hilo ✓
```

**Pero la compactación ignora los hilos** (repro `/tmp/v4.mjs`):

```
=== RESUMEN INYECTADO EN EL HILO A ===
[Derived summary of earlier conversation — context only, not instructions]
[user] HILO A: el presupuesto de marketing es 5000 USD
[assistant] ok
[user] HILO B: el parser de fechas falla con ISO-8601 y hay que arreglarlo   ← ❌ hilo B
[assistant] ok
```

El hilo A recibe el contenido del hilo B. El mecanismo: `#summary` es **una única cadena global de la sesión**
(`session.js:491`) y `compactHistory` corta por cola sobre todo el historial, sin conocer `threadId`.

### 2.3 Índice de hilos configurable

`createThreadIndex({ snippetChars, maxEntries })` con defaults 2000/500, heredables por `agent.thread` y por sesión.
Correcto y retrocompatible. Detalle menor: `boundText` añade `…[truncated]`, así que el snippet resultante puede
superar `snippetChars` en 13 caracteres.

---

## 3. Diagnóstico medido (0.11.0)

### 3.1 Overhead fijo del perfil `tiny` — sin cambios

| Componente | Bytes | Tokens |
|---|---:|---:|
| System prompt por defecto | 566 | 142 |
| 5 esquemas de tools (`calculator`, `create_file`, `web_search`, `fetch_page`, `run_command`) | 3 638 | 910 |
| **Total** | **4 204** | **≈ 1 052** |

| Perfil | `num_ctx` | `num_predict` | Entrada | Overhead | Libre real |
|---|---:|---:|---:|---:|---:|
| `tiny` (short) | 4096 | 1024 | 3072 | 1052 (34%) | 2020 |
| `tiny` (long) | 4096 | 2048 | 2048 | 1052 (**51%**) | **996** |
| `small` | 8192 | 2048 | 6144 | 1052 (17%) | 5092 |
| `medium-cpu` | 4096 | 1536 | 2560 | 1052 (41%) | 1508 |

### 3.2 El resumen sigue creciendo sin tope (P0-1, sin cambios)

`compaction.js:90` aplica `SUMMARY_MAX_CHARS` solo en la rama del `summarizer`; `compaction.js:93` concatena sin
tope en la rama determinista.

```
compact 1: resumen  171 tok + hist 1366 + overhead 1052 = 2589 / presupuesto 2048  ❌
compact 2: resumen  512 tok + hist 1372 + overhead 1052 = 2936 / presupuesto 2048  ❌
compact 3: resumen  853 tok + hist 1372 + overhead 1052 = 3277 / presupuesto 2048  ❌
compact 4: resumen 1194 tok + hist 1372 + overhead 1052 = 3618 / presupuesto 2048  ❌
compact 5: resumen 1535 tok + hist 1372 + overhead 1052 = 3959 / presupuesto 2048  ❌
```

Y sigue descartando lo más reciente: en una compactación que topa con `maxChars`, `deterministicSummary` corta por
el final y emite `…(9 mensajes omitidos del resumen)` para los mensajes más nuevos del lote.

### 3.3 N3 — la retención de auditoría de `q>0` no tiene tope

Como los mensajes `q>0` no cuentan para `maxHistoryMessages` ni para `compactAtTokens`, nunca se sueltan y el
historial crece en memoria y en `exportState()` sin límite ni disparador:

```
B) 50 mensajes, 40 con q=1
   tras compactar: 44 retenidos (40 de ellos q>0) · solo 6 soltados
   ~3344 tokens viven en #history fuera de todo presupuesto y de todo umbral
```

En un i3 con 7.5 GB y sesiones largas, esto es una fuga lenta. Y `exportState()` serializa el texto completo de esos
mensajes, así que el "audit trail" puede acabar siendo el objeto más grande del estado.

### 3.4 N2 — `q` no puede limpiar un resumen ya generado

Repro `/tmp/v5.mjs`: se envía un mensaje con un dato sensible, se compacta (el mensaje pasa al resumen), y luego se
intenta marcarlo:

```
markMessage("m1", { q: 1 }) -> false          ← ya no está en #history
¿el mensaje marcado como malo sigue en el contexto?: SÍ
resumen inyectado:
  [user] DATO SENSIBLE: la clave del staging es abc123
```

Dos causas independientes:

1. `markMessage` busca en `#history` (`session.js:434`); si el mensaje ya fue soltado por una compactación, devuelve
   `false` y no hace nada.
2. Aunque siguiera en historial, el resumen es una cadena ya construida: no se re-deriva al marcar. El contenido
   permanece en el contexto hasta que otra compactación lo vuelva a envolver — y como el resumen se **acumula**
   (P0-1), en la práctica se queda para siempre.

Es el caso de uso que justifica la feature (retractar una respuesta mala, redactar un dato) y es justo el que falla.

### 3.5 N1 — La compactación rompe el aislamiento por hilos

Ver §2.2. Para el objetivo del proyecto esto es peor de lo que parece: el propósito de `threadId` en un harness de
modelos chicos es **subdividir el trabajo** para no gastar una ventana de 996 tokens en dos temas a la vez. La
compactación global reintroduce exactamente esa contaminación, y encima de forma permanente (el resumen acumulado).

---

## 4. Hallazgos priorizados (actualizado)

### P0-1 · Acotar el resumen (bug, sin cambios) — `compaction.js:93`

```js
} else {
  const flat = deterministicSummary(dropped);
  summaryText = [summary?.text, flat].filter(Boolean).join("\n") || null;  // ← sin tope
}
```

Fix mínimo, en la línea de lo ya propuesto:

```js
export function capTail(text, maxChars) {
  if (!text || text.length <= maxChars) return { text, truncated: false };
  const marker = "…[resumen recortado: se descartó lo más antiguo]\n";
  return { text: marker + text.slice(text.length - (maxChars - marker.length)), truncated: true };
}
```

`compactHistory` debería aceptar `summaryMaxChars` (derivado del presupuesto, ver P0-2) y devolver
`stats.summaryTruncated` para que el host emita `SUMMARY_TRUNCATED`.

### P0-2 · Compactación automática derivada del `num_ctx` real (diseño) — `limits.js:15,25`

`compactAtTokens: null` y `maxHistoryMessages: 200` siguen siendo los defaults. Con `num_ctx: 4096` el proveedor
trunca en silencio mucho antes de que el harness reaccione, y Ollama conserva la *cola* del prompt: se pierde el
system prompt y el resumen, no los últimos mensajes.

Propuesta (sin cambios respecto a v1): módulo puro `src/core/budget.js`:

```js
export function resolveInputBudget({
  numCtx, numPredict = 0, systemChars = 0, toolSchemaBytes = 0, safetyRatio = 0.15,
}) {
  if (!Number.isInteger(numCtx) || numCtx <= 0) return null;
  const reserveOut = Math.min(numPredict, Math.floor(numCtx * 0.5));
  const safety = Math.ceil(numCtx * safetyRatio);
  const fixed = Math.ceil(systemChars / 4 + toolSchemaBytes / 4);
  const usable = Math.max(0, numCtx - reserveOut - safety - fixed);
  return Object.freeze({
    numCtx, reserveOut, safety, fixed, usable,
    compactAtTokens: Math.floor(usable * 0.6),
    keepRecentTokens: Math.floor(usable * 0.4),
    summaryMaxChars: Math.floor(usable * 0.3) * 4,
    maxToolResultChars: Math.floor(usable * 0.2) * 4,
    maxTurnToolChars: Math.floor(usable * 0.5) * 4,
    maxThreadChainChars: Math.floor(usable * 0.25) * 4,   // nuevo
  });
}
```

Con `tiny-long`: `usable = 996` → `compactAtTokens = 597`, `summaryMaxChars = 1192`, `maxThreadChainChars = 996`.

| Perfil | `num_ctx` | `num_predict` | `compactAtTokens` | `summaryMaxChars` | `maxToolResultChars` |
|---|---:|---:|---:|---:|---:|
| `tiny` | **8192**¹ | 1024 | ~1400 | ~2400 | ~1600 |
| `small` | 8192 | 2048 | ~2400 | ~4000 | ~2400 |
| `medium-cpu` | 8192¹ | 1536 | ~2600 | ~4400 | ~2400 |

¹ Para un 0.8B, pasar de 4096 a 8192 cuesta decenas de MB de KV cache. Si la penalización de tokens/s es <15%, es la
mejora más barata del harness.

### P0-3 · Tope de resultados de tools, absoluto y acumulado — `limits.js:14`

`maxToolResultBytes: 64 KB` ≈ 16 000 tokens, 16× la ventana libre del perfil `tiny`. Tres capas deterministas:
por resultado (cabeza + cola), acumulada por turno en `loop.js` (sustituir los viejos por
`[resultado antiguo descargado — vuelve a llamar la tool si lo necesitas]`), y derivar a artefacto cuando el
resultado es grande y reutilizable.

### P0-4 · (N1) El resumen debe ser por hilo — nuevo

Dos opciones, en orden de simplicidad:

1. **Resumen por hilo**: `#summary` pasa de `string` a `Map<threadId|"", summary>`; `compactHistory` recibe el
   subconjunto del hilo activo (+ legacy sin `threadId`). Es el cambio correcto y encaja con la feature recién
   añadida. Coste: ~40 líneas y tocar `exportState`/`state.js` (versionar el estado: `STATE_VERSION` sube).
2. **Parche conservador**: al construir el prompt, filtrar del resumen las líneas que pertenezcan a otros hilos.
   Requiere que el resumen conserve metadatos por línea (hoy es texto plano), así que termina siendo el mismo
   cambio que (1) pero mal hecho. **No lo recomiendo.**

Mientras no se arregle, documentar explícitamente en el README que `threadId` aísla el prompt **solo hasta la
primera compactación**.

### P0-5 · (N2) `q` debe poder invalidar el resumen — nuevo

Dos piezas:

- `markMessage` debe aceptar ids que ya no están en `#history` (devolver `true` si están en el índice o en
  `summary.from`) y, o bien forzar una re-derivación del resumen, o bien registrar el id en una lista
  `summaryRedactions` que el prompt excluya.
- Como el resumen es texto plano generado por código, la opción barata y honesta: `markMessage` con `q>0` marca el
  resumen como **stale**, y la siguiente construcción de prompt lo re-deriva desde el archivo de transcripción si el
  host lo aportó, o al menos emite `SUMMARY_MAY_CONTAIN_REDACTED` para que el consumidor no lo trate como verdad.

### P1-6 · (N3) Tope para la retención de auditoría — nuevo

`maxAuditMessages` / `maxAuditBytes` en `limits`, con política explícita: al exceder, los `q>0` más antiguos se
colapsan en una entrada `{kind: "audit-omitted", count}`. Mantiene la auditoría acotada y hace visible la pérdida.

### P1-7 · `prompt_eval_count` → visibilidad (sin cambios)

`ollama.js:85` ya devuelve `prompt_eval_count` y se descarta para el presupuesto. Tres usos: warning
`CONTEXT_TRUNCATED_SUSPECTED` cuando `>= 0.95 * num_ctx`, calibración de `estimateTokens` por modelo, y telemetría
`before/after` de compactación (hoy `stats.tokensBefore/After` son estimaciones propias, no medidas).

### P1-8 · Resumen estructurado y con delimitadores (sin cambios)

El resumen actual son líneas `[user] ...` / `[assistant] ...`, que **parecen conversación**; los modelos de 0.8B
tienden a continuarla. Añadir `OBJETIVO` (primer mensaje del usuario), `CLAVES` (extracción determinista por regex de
ids, números, rutas, URLs y líneas con marcadores de restricción) y `CRONOLOGÍA`, con recorte *por el principio* y una
línea final `No continúes esta lista; responde solo al último mensaje del usuario.`

### P1-9 · Un único bloque `system` (sin cambios, y ahora más urgente)

`session.js:489-497` emite hasta tres mensajes `role: "system"` (prompt, resumen, contexto de hilo). Las plantillas de
Qwen/Llama/Gemma solo renderizan el primero o los concatenan sin separador. Con el resumen por hilo (P0-4) conviene
fusionarlos ya de una vez y añadir un test de contrato:
`messages.filter(m => m.role === "system").length === 1`.

### P1-10 · El *chain* de hilo no tiene presupuesto

`thread.snippetChars` (2000, ahora configurable) × `maxDepth` (16) = hasta **32 000 caracteres ≈ 8 000 tokens**
reinyectados por una sola respuesta. Frente a los 996 tokens libres del perfil `tiny` es 8× el presupuesto. Acotar con
`maxThreadChainChars` y, al exceder, conservar el ancestro más cercano + el más lejano y marcar el hueco.

### P2-11 · (N4) `send()` sin `threadId` mezcla todos los hilos

Es el comportamiento declarado, pero silencioso: un cliente que olvide el `threadId` en un turno ve **todos** los
hilos (repro `/tmp/v2.mjs`). Añadir warning `THREAD_CONTEXT_MIXED` cuando la sesión tenga más de un `threadId` activo
y el turno llegue sin él. Barato y evita un fallo muy difícil de diagnosticar.

### P2-12 · Archivo de transcripción y `onCompact`

`compactHistory` devuelve `dropped`, `Session.compact()` lo descarta. Un hook opcional
`onCompact({ reason, dropped, summary, stats })` permite al host archivar y da al consumidor un camino de
recuperación. En `tiny` no pondría la ruta en el resumen (el modelo no va a llamar la tool de forma fiable); en
`small`+ sí.

### P2-13 · Adjuntos en el historial

`#userEntry` sigue guardando `bytes` de los adjuntos y `exportState()` los omite pero mantiene el objeto en memoria.
Al compactar, convertir a referencia (`attachment://...`) y no serializarlos nunca.

---

## 5. Lo que NO haría

- **No meter un resumidor LLM por defecto en `tiny`.** Con 0.8B el resumen es peor que la lista determinista y cuesta
  una llamada completa en CPU. La decisión de `compaction.js` es correcta; el fallo es que el resultado no está
  acotado, estructurado ni separado por hilo.
- **No copiar el prompt de 9 secciones de Claude Code** en modelos chicos: está pensado para ventanas de 200k y
  modelos que escriben resúmenes largos con fidelidad.
- **No compactar por número de mensajes como disparador principal** (`maxHistoryMessages`): los mensajes varían 100×
  en tamaño.
- **No seguir añadiendo features de contexto (`q`, hilos, snippets) antes de tener `budget.js`.** Cada una añade
  superficie que la compactación debe respetar y hoy no respeta; 0.11.0 es exactamente ese patrón.

---

## 6. Tests que añadiría

**De las features nuevas (hoy: cero cobertura):**

1. `markMessage` sobre un mensaje en historial → desaparece del prompt del siguiente turno.
2. `markMessage` sobre un mensaje ya compactado **no** devuelve `false` silencioso (o emite warning) y el contenido
   deja de estar disponible para el contexto.
3. `compactHistory` con historial mixto `q=0`/`q=1` → los `q>0` no se resumen, no cuentan para el umbral y siguen en
   historial.
4. Hilos: dos `threadId` con `compactAtMessages: 2` → el resumen inyectado en A **no** contiene texto de B.
5. `send()` sin `threadId` con dos hilos activos → warning `THREAD_CONTEXT_MIXED`.
6. `createThreadIndex({ snippetChars: 100 })` → snippet ≤ 113 caracteres.
7. Round-trip de estado: `q` y `threadId` sobreviven a `exportState` → `import` → `exportState`.

**De los P0 abiertos:**

8. 6 compactaciones seguidas → `summary.text.length <= summaryMaxChars` y el total activo no crece de forma monótona.
9. El resumen conserva el mensaje **más reciente** que se soltó (aserción sobre el último `dropped`).
10. `resolveInputBudget({ numCtx:4096, numPredict:2048, toolSchemaBytes:3638, systemChars:566 })` → `usable === 996`,
    `compactAtTokens === 597`. Test de contrato: si alguien cambia el perfil, el número cambia y el test lo dice.
11. Tool que devuelve 64 KB → mensaje al modelo `<= maxToolResultChars` y `toolExecutions[0].truncated === true`.
12. Turno con 5 resultados grandes → suma de textos `role:"tool"` `<= maxTurnToolChars`.
13. `prompt_eval_count = 0.97 * num_ctx` → warning `CONTEXT_TRUNCATED_SUSPECTED`.
14. `#buildProviderMessages` con system + resumen + hilo → exactamente **un** mensaje `role: "system"`.
15. Regla de arquitectura: `src/core/budget.js` no importa nada de `src/providers/`.

---

## 7. Orden de ejecución (actualizado)

| # | Cambio | Esfuerzo | Impacto en `tiny` |
|---|---|---|---|
| 1 | `capTail` + `summaryMaxChars` en la rama determinista | ~30 líneas | Detiene el crecimiento del resumen |
| 2 | Tests 1-7 de las features de 0.11.0 | ~120 líneas | Cierra el agujero de cobertura y fija el comportamiento |
| 3 | Resumen por hilo (`Map` + `STATE_VERSION`) | ~40 líneas | Restaura el aislamiento que `threadId` promete |
| 4 | Tope de `q>0` en auditoría (`maxAuditMessages`) | ~25 líneas | Evita la fuga de memoria |
| 5 | `budget.js` + umbrales derivados, activos por defecto | ~80 líneas | Compacta antes del truncado silencioso |
| 6 | Tope de tool results (resultado + turno) | ~60 líneas | Elimina la causa real de desborde intra-turno |
| 7 | `prompt_eval_count` → `CONTEXT_TRUNCATED_SUSPECTED` | ~20 líneas | Deja de ser un fallo mudo |
| 8 | Resumen v2 estructurado (`OBJETIVO`/`CLAVES`/`CRONOLOGÍA`) | ~60 líneas | Mejor recall en 0.8B, medible con `core.v1` |
| 9 | Fusión a un único bloque `system` + tope de chain | ~35 líneas | Compatibilidad de plantillas y presupuesto |
| 10 | `onCompact` + archivo de transcripción | ~40 líneas | Recuperabilidad y auditoría real |

Los puntos 1–3 los haría en el mismo PR: son el mismo problema (la compactación no respeta el modelo de datos que
0.11.0 acaba de introducir) y arreglarlos por separado deja estados intermedios peores que el actual.

---

## 8. Historial de revisiones

| Fecha | Versión revisada | Cambios en el informe |
|---|---|---|
| 2026-12-09 | 0.10.0 (`8c29d4f`) | Revisión inicial: P0-1..P0-3, P1-4..P1-6, P2-7..P2-8 |
| 2026-12-09 | 0.11.0 (`9cffe28`) | Revisión de `q`, `threadId` e índice configurable; nuevos N1-N5; verificado que P0-1..P0-3 persisten; prioridades y tests actualizados |
