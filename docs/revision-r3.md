# Revisión de la corrida real (matriz 2026-12-10) y del paquete r3

Revisión de lo que quedó en `main` después de ejecutar el paquete r3: 14 commits
(8 del paquete + 6 de la ejecución), 4 baselines de `core.v2`, el
`transcript.md` nuevo y la propuesta `docs/eval-core-v3-propuesta.md`.

Veredicto corto: **las pruebas se hicieron bien y la propuesta de `core.v3` es
sólida en 6 de sus 7 hallazgos**. Pero la serie de datos que quedó commiteada no
es comparable consigo misma, y tres de los siete hallazgos son bugs míos del
arnés, no del corpus. Esta versión (1.0.10) arregla esos tres y añade las
comprobaciones que faltaban para que el próximo que lea las baselines no saque
conclusiones falsas.

---

## 1. Verificación de los 7 hallazgos

| # | Hallazgo | Veredicto | Por qué |
|---|---|---|---|
| 1 | `needs_input` con respuesta correcta cuenta como fallo | **Confirmado, pero el diagnóstico final es otro** | El corpus es inconsistente: `live.conversation.{es,en}` aceptan `["completed","needs_input"]` y `live.tools.calculator.es` / `live.html.landing.es` no (verificado en `eval/core.v2.json`). Con repeat 3 el fallo desapareció 3/3: es estilo del modelo, no un fallo de herramienta. Aceptar `needs_input` en v3 está bien **si** se exige el valor (`jsonValueMatches`), como proponen. |
| 2 | `contentTextMatches` no ve las URLs del bloque json | **Confirmado — hueco del arnés** | Los modelos que devuelven el resultado de la tool en crudo citaban y fallaban. Implementado `contentOrJsonMatches`: mira texto **y** bloques json, así v3 puede medir «citó en cualquier sitio» sin relajar el caso duro. |
| 3 | `html.landing` mide texto inline cuando el prompt pide archivo | **Confirmado** | El caso muere por `TURN_TIMEOUT` a 300 s o falla por `<style>`; ninguno de los dos mide «hizo la landing». Partirlo en `inline` y `file` (con artefacto) es la decisión correcta. |
| 4 | `TOOL_LIMIT_ROUNDS` no corta el bucle de reintento | **Confirmado, y ahora se ve** | El gate solo miraba pass/fail: una corrida llena de `TOOL_LIMIT_ROUNDS` que aún así pasa no dejaba rastro. El gate ahora imprime señales nuevas/desaparecidas y `--fail-on-signals` las convierte en fallo cuando se quiera. |
| 5 | Exigir visión a modelos que no la tienen | **Confirmado — era mi bug, y el corpus ya lo declaraba** | `live.vision.es` **sí** lleva `requires: ["ollama","vision"]`; lo que fallaba es que `hasRequirement("vision")` caía en el `default: true`. Ahora la capacidad se pregunta al proveedor (`refreshCapabilities`) y, si es `unsupported`, los casos se **omiten con motivo**. |
| 6 | Una baseline a repeat 1 convierte el ruido en regresión | **Confirmado — era mi omisión** | La baseline ya guardaba `repeat`, pero el gate no lo miraba. Ahora el gate declara *no concluyente* si el repeat difiere, `--require-same-repeat` lo hace fallar y `baseline.mjs` avisa al fijar una baseline con `repeat < 3` (`noisy: true`). |
| 7 | La pata STT cuenta como fallo del modelo | **Confirmado** | Los fallos ahora se etiquetan por componente (`stt` / `tools` / `chat`) en `metrics.cases[].metrics.components`, así que un `transcriptMatches` fallido se puede leer como entorno y no como modelo. Separar el caso en v3 sigue siendo lo correcto. |

## 2. Lo que no se detectó en la ejecución y es más grave

### 2.1 Las 4 baselines commiteadas no son comparables entre sí

| Baseline | casos ejecutados | omitidos | repeat | gitSha | entorno |
|---|---|---|---|---|---|
| `lfm2.5-thinking-1.2b-q8_0` | 11 | 19 | 1 | `9ebf8a7` | SearXNG + STT |
| `lfm3-omni-2b` | 11 | 19 | 1 | `9ebf8a7` | SearXNG + STT |
| `qwen3.5-0.8b` | **9** | **21** | 1 | `472a898` | sin SearXNG ni STT |
| `qwen2.5-3b-instruct` | **9** | **21** | 1 | `472a898` | sin SearXNG ni STT |

El `passRate` de `qwen3.5` (88,9 %) es sobre 9 casos y el de `lfm3-omni`
(81,8 %) sobre 11: la diferencia no dice nada del modelo, dice que a unos se les
corrieron `live.web.cite.es` y `live.video.frames+stt.es` y a otros no. Además
la tabla de la propuesta atribuye 19 omisiones a los cuatro modelos, cuando dos
de las baselines commiteadas tienen 21.

Consecuencia práctica: el gate, tal como estaba, habría marcado «regresión» a
cualquier corrida hecha con SearXNG encendido contra la baseline de `qwen3.5`.

**Arreglado**: `metrics.json` y la baseline declaran `environment` (ffmpeg,
searxng, stt, tts, vision) y `executed` (ids). El gate compara primero la
configuración y, si difiere, deja de comparar los **agregados** (`passRate` y
`p95`) y lo dice: «agregados no comparables». Las regresiones **por caso** de la
intersección sí cuentan, porque miden el mismo id con la misma expectativa; y
`--strict` convierte la diferencia de configuración en fallo para CI. El reporte
de matriz avisa cuando los modelos ejecutaron distinto número de casos y deja de
rankear por `passRate`.

### 2.2 El `p95` de todas las baselines es el timeout

`300509`, `300047`, `300030` ms. No es latencia del modelo: es el
`timeoutMs: 300000` del corpus. Cualquier mejora de velocidad quedaba invisible
detrás de un número que solo medía nuestro propio límite.

**Arreglado**: los turnos cortados por timeout ya no entran en los percentiles;
se cuentan en `totals.timeouts` / `timedOutCases` y se publican aparte
(`p95WithTimeoutsMs`). El gate informa ambos.

**Refinado en 1.7.0**: el gate comparaba el `p95` aunque el mensaje dijera que
no lo hacía cuando la configuración no era comparable (conjunto ejecutado,
entorno o `repeat` distintos). Ahora el `p95` —y el `passRate`— solo se gatean
si los agregados son comparables, y además exige una base medible:
`--p95-min-ms` (50 ms por defecto). Por debajo de ese suelo el `p95` es ruido
de scheduling (corridas `scripted` de 2–5 ms) y el gate lo informa sin fallar.
Con latencias reales (Ollama en CPU) el gate funciona igual que antes.

### 2.3 Las 7 conclusiones no son reproducibles desde el repo

Los siete hallazgos citan `results/ollama/<modelo>/<run-id>/`, y `results/` está
en `.gitignore`. Quien lea la propuesta dentro de tres meses no puede verificar
nada: ni la transcripción, ni el `metrics.json`, ni la tabla de la matriz.

**Recomendación** (no implementada, requiere decisión): al citar una corrida,
commitear `docs/evidencia/<run-id>/{metrics.json,summary.md,manifest.json}` (unos
10 kB, sin prompts ni respuestas si se quiere recortar) o publicar
`results/matrix/<id>/matrix.json`. Alternativa: una rama `evidencia/` con las
corridas crudas.

### 2.4 `npm test` roto en Node 22+ (ya lo arreglaron ellos)

`node --test tests/` deja de aceptar un directorio en Node 22; lo corrigieron a
`node --test`. Se mantiene, y conviene saber que la CI con 22/24 habría fallado
exactamente ahí.

## 3. Cambios de esta versión (1.0.10)

Todos en el arnés; **el código de producción (`src/`, `tools/`) no se toca** y
`core.v2` no se modifica (sigue siendo la referencia del gate).

1. `requires: ["vision"]` se resuelve contra las capacidades del modelo, que se
   desenvuelven de `{value, source}` (el contrato las devuelve envueltas: comparar
   con cadenas da siempre falso).
2. `metrics.json` añade `environment`, `executed`, `skippedReasons`, `timeouts`,
   `timedOutCases`, `p95WithTimeoutsMs` y `components` por caso.
3. Baseline con `environment`, `executed`, `skipped[]`, `noisy` y avisos de
   ruido y de comparabilidad al fijarla.
4. Gate: comparabilidad (conjunto ejecutado + entorno + repeat), señales
   nuevas/desaparecidas, `--strict`, `--require-same-repeat`, `--fail-on-signals`.
5. Check nuevo `contentOrJsonMatches`.
6. Reporte de matriz con columna `casos`, `timeouts` y aviso de denominadores.
7. 6 tests nuevos (`tests/eval.harness.test.js`) con un Ollama falso que declara
   capacidades: visión ausente/presente, campos de baseline, gate no concluyente,
   repeat distinto y los checks nuevos.

Suite: **256 tests, 254 pass, 0 fail, 2 skipped**.

## 4. Qué pediría antes de aprobar `core.v3`

1. **Aprobar los 6 hallazgos** tal como están planteados (el 1 con la matización
   de `jsonValueMatches`). El 5 ya no necesita caso nuevo: está arreglado en el
   arnés.
2. **Re-fijar las 4 baselines en el mismo entorno y con `--repeat 3`**, y borrar
   las actuales: mientras convivan las de 9 y 11 casos, el gate no es fiable.
   Orden propuesto: correr la matriz con `--searxng` y STT activos, `--repeat 3`,
   y fijar las cuatro en la misma sesión.
3. **Decidir sobre la evidencia**: qué se commitea por corrida citada.
4. Dejar `core.v2` intacto y crear `core.v3` como corpus **adicional**; el gate
   sigue apuntando a v2 para no romper la serie.

## 5. Nota sobre la matriz como instrumento

Con 11 casos ejecutados y una repetición, la matriz sirve para detectar
categorías que fallan (visión, web, artefactos) y para nada más: los passRate de
45,5 % vs 81,8 % entre modelos con distinto denominador no son un ranking. La
única comparación honesta hoy es caso a caso, y aun así con repeat ≥ 3. Esta
revisión no afirma qué modelo es mejor; afirma qué casos están midiendo la cosa
equivocada.
