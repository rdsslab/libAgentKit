# Medición de las mejoras del harness (R1–R7)

Fecha: 2026-11-29. Publicado en v0.5.0; la medición se hizo sobre `1f4ca57`.

## 1. Pruebas ejecutadas

| Prueba | Resultado |
|---|---|
| `npm test` | **215/215** (31 tests nuevos: R2–R7, perfilador, puente textual, guías filtradas y estrategia web) |
| `node --check` en `src/**/*.js`, `tests/e2e/run_canonical.mjs`, tests tocados | limpio |
| `git diff --check` | limpio |
| Replay de 3 modelos guardados con las reglas actuales | `RESUMEN_REPLAY_MEJORAS__mejoras-harness.md`, `resultados_por_modelo/resumen_replay_mejoras-harness.json` |
| Corrida real corta con flags activados (`quality`, `lfm3-omni:2b`) | `RESUMEN_FLAGS_SMOKE__flags-smoke.md`: 75% · func 100%, 0 fallos; `requireSelfContained: true`, `continueWeb: true`, `maxContinuationTokens: 3072` en metadata |

El replay **no llama a ningún modelo**: vuelve a puntuar respuestas crudas ya
guardadas. Por eso sirve para medir el efecto del harness sin el ruido de la
regeneración. La corrida corta confirma que los flags nuevos se registran y no
rompen una tarea `code` (donde no deben actuar).

## 2. Replay: mejora medible en artefactos de 3 modelos

| Modelo / prueba | Calidad antes → ahora | Funcional antes → ahora | Cambios |
|---|---|---|---|
| lfm3-omni:2b · P05/javascript | 75 → 75 | 100 → 100 | — |
| lfm3-omni:2b · P05/python | 75 → 75 | 100 → 100 | — |
| lfm3-omni:2b · P06/landing | 83 → 83 | **57 → 86** | `+js_referencia_dom`, `+selectores_coinciden`; se retiran los dos IDs antiguos |
| deepseek-r1:1.5b · P05/javascript | 75 → 75 | 0 → 0 | — |
| deepseek-r1:1.5b · P05/python | 75 → 75 | 0 → 0 | — |
| deepseek-r1:1.5b · P06/landing | 43 → **56** | **29 → 57** | mismos selectores; la corrección de bloques también sube la calidad |
| qwen2.5-coder:3b · P05/javascript | 75 → **100** | **0 → 100** | 5 casos de email pasan; sale `ejecucion` del conteo funcional |
| qwen2.5-coder:3b · P05/python | 100 → 100 | **50 → 100** | `archivo_existente`: ✗ → ✓ |
| qwen2.5-coder:3b · P06/landing | 87 → 87 | 100 → 100 | mismos selectores |

**Conclusión:** las mejoras del harness ya producen ganancias medibles sobre
respuestas idénticas: hasta **+29 puntos funcionales** en P06 de lfm3, **+28** en
deepseek y **+100** en el JS de qwen2.5-coder. Ninguna corrida empeoró. Estas
ganancias vienen de las fases P0–P4 (parser de bloques, selectores DOM y
reparaciones); las fases R2–R7 se validan abajo con artefactos y tests.

## 3. Artefactos de la comparación de landing pages

Rúbrica objetiva de 20 checks. Se excluye el falso positivo del namespace SVG
(`http://www.w3.org/2000/svg`) para que la puntuación mida dependencias reales.

| Artefacto | Score | `</html>` | Etiquetas desbalanceadas | Self-contained | Secciones | `@media` | `<label>` | `<form>` real | `<script>` |
|---|---:|---|---|---|---:|---:|---:|---|---|
| LFM3 `index.html` (crudo) | 65/100 | sí | ninguna | **✗: `style.css`, `script.js`** | 7 | 0 | 4 | sí | sí |
| Qwen `index.html` (crudo, truncado) | 80/100 | **no** | `html`, `body`, `section` (1), `div` (2) | ✓ | 5 | 10 | 0 | no | no |
| Qwen `index_continued.html` | **95/100** | sí | ninguna | ✓ | 8 | 10 | 5 | sí | sí |

### Qué aportan R2 y R3

- **R2 detecta lo que la rúbrica antigua no veía:** LFM3 declara `style.css` y
  `script.js`, pero su respuesta es un único bloque HTML. El check antiguo
  `noExternalUrls: true` lo daba por bueno; `validateSelfContainedWeb()` lo
  marca con 2 problemas y score 50. Es una mejora de *detección*, no de calidad
  del modelo.
- **R3 convierte una respuesta incompleta en completa:** el Qwen crudo no cierra
  `html`/`body` y le faltan 3 cierres de etiqueta; tras la continuación acotada
  cierra todo, gana 15 puntos (80 → 95), añade 3 secciones, 5 labels, `<form>`
  y `<script>`. Las reparaciones se registran como acciones del harness:
  `removed duplicated malformed quote span`, `converted role=form div to a real
  form`, `replaced form.focus() with scrollIntoView()` (`continuation.json`).
- **Coste de la continuación:** 2.288 tokens y 884.744 ms adicionales
  (~14,7 min) sobre el primer intento de 1.673.379 ms / 6.144 tokens. Por eso
  `--continue-web` es opt-in y está acotado a una sola continuación; el raw se
  conserva como evidencia.
- **R4/R5/R6/R7 no cambian la salida:** añaden `streamedOutput.truncatedBy`,
  tiempos por fase (`loadDurationMs`, `promptEvalDurationMs`, `evalDurationMs`),
  alias en inglés y un perfil de runtime genérico. R7 sólo actúa con configuración
  explícita, detector registrado o señal observada. Sus 22 tests cubren esos
  contratos; el smoke real con flags activados mantuvo 75% · func 100%.

## 4. Límites de esta medición

- No se repitió la suite local completa de 3 modelos con generación nueva: el
  modelo Qwen tardó ~28 min solo en la primera respuesta de la landing, y el
  objetivo de esta ronda era medir el harness, no comparar modelos otra vez.
- La mejora de score de Qwen tras la continuación se mide sobre artefactos
  guardados con la misma rúbrica; no es una puntuación de una corrida E2E nueva.
- `requireSelfContained` y `continueWebTruncation` están desactivados por defecto:
  los baselines anteriores siguen siendo comparables.

## 5. Estado

Todos los flags nuevos (`--require-self-contained`, `--continue-web`,
`--max-continuation-tokens`) y el perfil de R7 son opt-in o aditivos. Sin
commit ni push.
