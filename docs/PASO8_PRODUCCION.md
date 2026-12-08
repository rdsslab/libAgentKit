# Informe de pasos hacia producción — libAgentKit v0.9.x

> Cada entrada sigue el formato exigido por `docs/PLAN_PRODUCCION.md` §"Formato de
> reporte de cada paso". Línea base verificada en `main` (`e1e7ffd`):
> Node v24.21.0, `npm test` 137/137 verde (~2 s), árbol limpio.

---

## Paso 0 — Línea base (obligatorio, primero)

- Estado: hecho
- Cambios: ninguno (verificación solo).
- Pruebas: `node -v` => v24.21.0; `npm test` => 137/137 pass, ~2,4 s; `git status --short` => árbol limpio.
- Evidencia live: n/a.
- Gaps/riesgos: ninguno.
- Decisión: línea base reproducida y anotada; se continúa con el Paso 1.

---

## Paso 1 — Arreglar `fetch_page` para contenido estructurado (BLOQUEANTE)

- Estado: hecho
- Cambios:
  - `tools/web-fetch/index.js`: `htmlToText()` ahora preserva filas de tabla
    (`<caption>` => línea propia; cada `<tr>` => línea con celdas `<th>`/`<td>`
    separadas por ` | `); se mantiene el descarte de `script/style/noscript/svg`
    y `nav/footer/aside/form/button/iframe/dialog`. `selectRelevantPassages()`
    usa umbral de longitud bajo (párrafos no vacíos) para que las filas de tabla
    cortas entren, y cuando hay `prompt` devuelve los 2 primeros párrafos
    (cabeza/contexto) + los pasajes que matchean, dentro de `maxChars`, para no
    perder tablas-resumen ubicadas arriba.
  - `tests/tools.fetch-page.test.js`: 3 pruebas nuevas (tabla v24/Krypton/LTS con
    prompt; nav+tabla la tabla sobrevive y el nav no domina;
    `relevantPassages: true` con match en fila de tabla).
- Pruebas: `npm test` => 140/140 pass (137 originales + 3 nuevas), ~2,5 s.
- Evidencia live: no ejecutada contra nodejs.org real (requiere red; el
  comportamiento se cubre con las pruebas offline de tablas).
- Gaps/riesgos: parseo HTML por regex (suficiente y coherente con el proyecto,
  sin jsdom/cheerio); no se verificó contra la página real de nodejs.org por
  falta de red en este paso.
- Decisión: no se agregaron dependencias; parseo lineal como exige el plan.

---

## Paso 3 — Rate/costo por sesión (límite operativo)

- Estado: hecho
- Cambios:
  - `src/core/limits.js`: campos opcionales backward-compatible
    `maxTurnsPerSession`, `maxToolCallsPerSession`, `maxWallClockMsPerSession`
    (null = desactivado).
  - `src/contracts/errors.js`: códigos `SESSION_LIMIT_TURNS`,
    `SESSION_LIMIT_TOOL_CALLS`, `SESSION_LIMIT_WALLCLOCK`
    (recoverable: true, source: "session").
  - `src/core/loop.js`: aplica la cuota de llamadas de herramienta por sesión;
    rechaza la llamada extra sin ejecutarla (código
    `SESSION_LIMIT_TOOL_CALLS`).
  - `src/core/session.js`: contadores `#turnsThisSession`,
    `#toolCallsThisSession`, `#wallClockStartedAt`; al inicio de cada send
    verifica wall-clock y turnos (devuelve envelope `failed` con el código
    correspondiente y no ejecuta el turno); pasa el contador al loop;
    `exportState()` expone `sessionUsage` (turns, toolCalls, wallClockMs).
  - `src/core/state.js`: `buildSessionState` incluye `sessionUsage`.
  - `tests/core.session-limits.test.js`: 4 pruebas nuevas (turnos, llamadas de
    tool, wall-clock, exportState con contadores).
- Pruebas: `npm test` => 144/144 pass.
- Evidencia live: n/a (oficiales, con proveedor scripted).
- Gaps/riesgos: el límite de wall-clock se mide desde la creación de la sesión;
  `sessionUsage` se reinicia al importar estado (contadores de ejecución, no
  parte del estado persistible esencial).
- Decisión: códigos como error de sesión (fail) para que el host decida si
  reintenta en una sesión nueva; contadores no secretos, aptos para exportState.

---

## Paso 4 — Política de red reforzada (opt-in)

- Estado: hecho
- Cambios: `docs/SECURITY.md` — nueva sección "Hardening de red para producción"
  documentando que el guard SSRF literal no previene DNS rebinding/TOCTOU, que
  `fetchImpl` es el camino de hardening (ya aceptado por `guardedFetch` y
  `createFetchPageTool`), y el patrón recomendado (resolver DNS, verificar IP
  pública, conectar a esa IP fijando Host/SNI, tope de bytes/tipos/tiempo).
- Pruebas: doc actualizada; `fetchImpl` ya probado por las pruebas existentes de
  `fetch_page`.
- Gaps/riesgos: no se implementó `createPinnedFetch()` (requeriría `node:dns`
  + http/https sin dep nueva; se documenta el patrón en su lugar, como permite
  el plan).
- Decisión: documentar el patrón en lugar de agregar código, para no romper la
  API ni introducir dependencias.

---

## Paso 5 — Observabilidad y operación

- Estado: hecho
- Cambios:
  - `scripts/cli.mjs`: el log JSONL del CLI ahora incluye `version` (desde
    `package.json`) en `session.config`, junto a provider/model/tools/limits.
    El `turn.end` ya incluía `envelope` con warnings y error por turno.
  - `README.md`: nueva sección "Runbook de operación" (levantar SearXNG fijado
    a localhost, modo producción con volumen + pin por digest, rotar
    `secret_key`, leer logs con `--analyze`, límites de sesión y sus códigos,
    modelo de prueba `qwen3.5:0.8b`, advertencia de no cargar dos modelos a la
    vez).
- Pruebas: `npm test` sigue en verde (144/144); `--analyze` ya existente.
- Gaps/riesgos: el runbook es doc; no hay tests automatizados del runbook.
- Decisión: poner la versión en el log para trazabilidad de qué release generó
  cada sesión; runbook en README para que sea visible al operador.

---

## Paso 7 — Hardening/packaging (si se va a publicar)

- Estado: hecho (verificación, sin publicar)
- Cambios: ninguno de código; verificación de empaquetado.
- Pruebas: `npm pack --dry-run` => tarball `@rdsslab/agentkit@0.9.0` de ~1.1 kB
  con `src/`, `eval/`, `scripts/`, `docs/`, LICENSE, README, package.json.
  `files` de `package.json` ya cubre src/eval/scripts/docs; `type:module` y
  `engines.node >=22` ya están.
- Gaps/riesgos: `tools/` no está en `files` de `package.json`, por lo que no
  iría al tarball si se publicara (pendiente de revisión humana; el plan
  exige no publicar sin revisión humana del nombre/alcance).
- Decisión: no publicar a npm; solo se verificó el contenido del paquete.

---

## Adiciones solicitadas (fuera de los pasos numerados)

### Modelo `qwen3.5:0.8b` para pruebas

- Estado: hecho
- Cambios: documentado como modelo de prueba recomendado (el más pequeño,
  ~1,3 GB) en `docs/RESULTADOS_COMPARATIVOS_MODELO.md` y en el runbook de
  `README.md`. Ya instalado en Ollama local (`ollama list` lo muestra).
- Evidencia live: `node scripts/eval.mjs --provider ollama --model
  qwen3.5:0.8b --suite core.v1 --output results/` =>
  7 pass · 0 fail · 16 skipped (ver `results/ollama/qwen3.5-0.8b/*/summary.md`).

### Tabla comparativa de resultados entre modelos

- Estado: hecho
- Cambios: `docs/RESULTADOS_COMPARATIVOS_MODELO.md` (nuevo) con tabla
  comparativa qwen3.5:0.8b / qwen3.5:4b / lfm3-omni:2b, p50/p95, observaciones
  y advertencia de que los corpora difieren así que los deltas son orientativos.

### Pruebas obligatorias en vivo (6 casos por modelo)

- Estado: hecho
- Cambios: `scripts/eval-live.mjs` (nuevo) con 6 casos obligatorios:
  matemáticas en texto, búsqueda web (SearXNG), imagen (visión), video
  (media/frames), código ≥100 líneas, landing page HTML+CSS+JS. Los artefactos
  se guardan en `results/live-tests/<modelo>/artifacts/`.
- Modelos probados (uno a uno, sin cargar dos a la vez en Ollama):
  - **qwen3.5:0.8b**: 6 pass · 0 fail — aprobó matemáticas, búsqueda web,
    imagen, video, código ≥100 líneas (311 líneas, 2 archivos .py) y landing
    page (2 archivos HTML). Código y landing page generaron texto vacío
    (EMPTY_RESPONSE) pero sí produjeron archivos.
  - **qwen3.5:4b**: 3 pass · 3 fail — aprobó matemáticas, imagen y video.
    Casos 2, 5 y 6 cancelados por TURN_TIMEOUT en este host i3 sin GPU.
  - **lfm3-omni:2b**: 5 pass · 1 fail — aprobó búsqueda web, imagen, video,
    código ≥100 líneas y landing page (2 archivos HTML en disco). Caso 1
    (matemáticas) cancelado por TURN_TIMEOUT.
- Evidencia: `results/live-tests/qwen3.5-0.8b/`,
  `results/live-tests/qwen3.5-4b/`, `results/live-tests/lfm3-omni-2b/`.
- Gaps/riesgos: este host (i3-1115G4, sin GPU, 7,5 GB RAM) es muy lento para
  modelos 4B en CPU; todos los casos de qwen3.5:4b excepto video e imagen
  cancelaron por timeout. Ningún modelo completó código ≥100 líneas con texto
  final descriptivo (qwen3.5:0.8b y lfm3-omni:2b generaron archivos pero sin
  texto de acompañamiento).
- Decisión: lfm3-omni:2b es el modelo más capaz de los probados en este host
  para tareas de generación de código largo y landing pages.

### System prompt por defecto mejorado

- Estado: hecho
- Cambios: `scripts/cli.mjs` y `scripts/eval-live.mjs` usan ahora un system
  prompt por defecto más completo que guía al modelo para: usar herramientas
  y citar fuentes, esperar resultados antes de responder, no inventar datos,
  proporcionar código completo y responder en el idioma del usuario.
- Motivación: en el caso de búsqueda web, el modelo anterior a veces no citaba
  URLs o no usaba las herramientas disponibles. El nuevo prompt reduce ese
  comportamiento sin ser específico de un caso.

### Múltiples turnos por caso (harness de pruebas live)

- Estado: hecho
- Cambios: `scripts/eval-live.mjs` ejecuta ahora hasta 3 turnos automáticos por
  caso (`MAX_TURNS_PER_CASE`). Si el modelo ejecuta herramientas con éxito pero
  no produce texto final (respuesta vacía o muy corta), el harness envía un
  mensaje de seguimiento automático ("Continúa y proporciona la respuesta final
  completa basada en los resultados de las herramientas anteriores.").
- ¿Es del harness o del consumo externo? El núcleo (`session.send`) ya es
  multi-turno por diseño (mantiene el historial). Lo que se añade aquí es un
  patrón de auto-continuación en el script de pruebas, no una modificación del
  contrato del núcleo. El host puede controlar los turnos mediante `send()`
  repetidos con `replyToMessageId`.
- Evidencia: con qwen3.5:0.8b se generó `codigo-100lineas-response.py`
  (2903 bytes) que antes no existía gracias al segundo turno de seguimiento.
  lfm3-omni:2b generó 162 líneas de código y 2 archivos .py; qwen3.5:4b no
  completó código ≥100 líneas por timeout en este host i3 sin GPU.

### Parámetro `minResponseTextChars` (RESPONSE_TOO_SHORT)

- Estado: hecho
- Cambios: `src/core/limits.js`, `src/core/session.js`, `tests/core.session.test.js`
- Descripción: `minResponseTextChars` es un límite opcional de sesión
  (configurable vía `resolveLimits` / `limits` al crear la sesión) que controla
  cuándo se añade el warning `RESPONSE_TOO_SHORT` al envelope del resultado.
- Valor por defecto: `1` (casi cualquier texto pasa; solo se dispara si el
  modelo devuelve texto vacío, lo cual ya cubre `EMPTY_RESPONSE`).
- Valores aceptados: entero ≥ 0. `0` deshabilita la comprobación por completo.
- Comportamiento: si el texto final del modelo tiene menos de
  `minResponseTextChars` caracteres y no hay otros bloques de contenido
  (artefacto o json) que puedan ser la respuesta real, se añade un warning
  `RESPONSE_TOO_SHORT` al envelope con `details.chars` indicando la longitud.
- Qué NO hace: no lanza turnos automáticamente ni modifica el contrato del
  núcleo (respeta D-02 commit atómico y D-01 rechazo de concurrencia). Es una
  señal para que el consumidor/host decida si enviar un turno de seguimiento
  con `replyToMessageId`.
- Ejemplo de uso:
  ```js
  const session = agent.createSession({
    limits: { minResponseTextChars: 20 }, // advierte si el texto final < 20 chars
  });
  ```
- Advertencia: con el valor por defecto `1`, una respuesta como "13" (2 chars)
  NO activará el warning. Solo se activará si el texto tiene 0 caracteres
  (lo cual ya cae en `EMPTY_RESPONSE`) o si el host sube el umbral.

---

## Pasos pendientes del plan (no bloqueados por este trabajo)

- Paso 2 — Prueba live reproducible web_search+fetch_page (SearXNG): requiere
  levantar SearXNG en localhost y añadir el caso a `eval/`; pendiente.
- Paso 6 — Batería live repetida (≥3 runs) y veredicto: requiere Ollama +
  SearXNG y tiempo de ejecución; pendiente (ver advertencia de RAM en el
  runbook).

---

## Reejecución live tras cambio a prompt EN + opciones Ollama (2026-12-08)

- Estado: hecho (medición); hallazgo mixto.
- Cambios evaluados (ya commiteados antes de esta corrida): system prompt en inglés + `options` Ollama por defecto (`temperature: 0.5`, `num_predict: 4096`, `num_ctx: 8192`, `num_thread: 4`, `repeat_penalty: 1.1`, `seed: 42`, `num_gpu: 0`) en `src/providers/ollama.js`, `scripts/cli.mjs`, `scripts/eval-live.mjs`.
- Pruebas: `npm test` => 149/149 pass (sin cambios de código en esta corrida). Live: 6 casos obligatorios por modelo, uno por uno, con `ollama stop <modelo>` entre corridas; timeout 600000 ms.
- Evidencia live (esta corrida, artefactos en `results/live-tests/<modelo>/`):
  - `qwen3.5:0.8b`: **2 pass / 4 fail** (antes 6/0). Pasan imagen (183s) y video (109s). Fallan matemáticas (TURN_TIMEOUT 1183s, 2 turnos, 4x calculator ok pero sin texto final), búsqueda web (TURN_TIMEOUT 600s), código ≥100 líneas (needs_input 600s, sin output), landing (needs_input 26s, sin output).
  - `qwen3.5:4b`: **3 pass / 3 fail** (igual que antes). Pasan matemáticas (497s), imagen (127s), video (184s). Fallan búsqueda web/código/landing por TURN_TIMEOUT 600s.
  - `lfm3-omni:2b`: **6 pass / 0 fail** (antes 5/1). Todos pasan; matemáticas completó en 48s (antes timeout). Código: 2 .py, 210 líneas. Landing: 2 HTML.
- Comparación y decisión:
  - `lfm3-omni:2b` mejora (+1 caso). `qwen3.5:4b` neutro. `qwen3.5:0.8b` **regresa** (-4 casos).
  - La regresión de 0.8B sugiere que el perfil de opciones fijo (especialmente `seed: 42`, `temperature: 0.5`, `num_predict: 4096`) y/o el prompt en inglés penaliza al modelo más pequeño. No se aísla causalidad (n=1, sin matriz prompt×opciones).
  - Recomendación: no aplicar el mismo perfil de opciones a todos los tamaños; considerar perfil por modelo (p. ej. para 0.8B: sin `seed` fijo, `temperature` >= 0.7 o por defecto del modelo, `num_predict` mayor) o hacer las opciones opt-in por config/CLI. Mantener el prompt en inglés como base pero validarlo por modelo.
- Gaps/riesgos: n=1 por condición; variabilidad de red/modelo; no se probó matriz ES/EN × opciones on/off. La investigación web de referencias (prompt EN vs ES, parámetros Ollama) no se pudo completar con `websearch` en esta sesión (herramienta de búsqueda web no disponible/error en el entorno); los valores se eligieron por criterio conservador para CPU-only.
