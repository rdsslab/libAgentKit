# Evaluación (v2 §10, §11.6)

Arnés independiente del runtime de producción: ejecuta casos versionados,
guarda resultados inmutables, calcula métricas, compara contra una baseline y
genera reportes. **Nunca modifica políticas ni código de producción.**

## Estructura

```
eval/
  core.v2.json        corpus vigente: 30 casos (19 offline + 11 live), 12 familias
  holdout.v1.json     casos de retención: NO se usan para ajustar prompts
  core.v1.json        corpus anterior (se conserva para comparar series antiguas)
  evaluators.mjs      checks deterministas declarativos (sin modelo-juez)
  fake-provider.mjs   provider scripted para runs offline
  baselines/          baselines AGREGADAS por modelo y corpus (esto SÍ se commitea)
scripts/
  eval.mjs            runner: results/<provider>/<model-slug>/<run-id>/
  compare.mjs         comparador de 2+ ejecuciones + gate --fail-on-regression
  baseline.mjs        convierte una corrida en baseline versionable (solo agregados)
  eval-matrix.mjs     corre la suite contra ≥3 modelos y deja reporte comparativo
```

## Uso

```bash
# Offline (sin red, sin modelos): mecánica del harness. Es el gate de la CI.
node scripts/eval.mjs --provider scripted --suite core.v2 --output results/

# Live contra Ollama local (comprueba conexión y modelo; NUNCA descarga nada)
node scripts/eval.mjs --provider ollama --model qwen3.5:4b --suite core.v2 --output results/

# Repeticiones: cada caso se corre N veces; pasa solo si pasan TODAS
node scripts/eval.mjs --provider ollama --model qwen3.5:4b --suite core.v2 --repeat 3

# Matriz: los 3 modelos más pequeños ya instalados (aborta si hay menos de 3)
node scripts/eval-matrix.mjs

# Matriz explícita, con SearXNG para los casos de búsqueda web
node scripts/eval-matrix.mjs --models qwen3.5:0.8b,qwen3.5:4b,llama3.2:3b --searxng http://127.0.0.1:8888

# Fijar una baseline (a propósito, después de revisar la corrida)
node scripts/baseline.mjs results/ollama/qwen3.5-4b/<run-id>

# Gate de regresión contra la baseline commiteada
node scripts/compare.mjs results/ollama/qwen3.5-4b/<run-id> \
  --fail-on-regression eval/baselines/qwen3.5-4b/core.v2.json
```

## Qué se guarda y qué se commitea

| Artefacto | Dónde | ¿A git? |
|---|---|---|
| Corrida cruda (manifest, cases, envelopes) | `results/` (ignorado) | no |
| `metrics.json` / `insights.md` / `summary.md` | dentro de cada corrida | no |
| Baseline agregada (~2 kB por modelo y corpus) | `eval/baselines/<modelo>/<suite>.json` | **sí** |
| Reporte de matriz | `results/matrix/<id>/report.md` | no |

La baseline **no** guarda envelopes ni texto del modelo: solo totales, passRate
por caso, tokens, latencias y señales. Se actualiza a mano con
`scripts/baseline.mjs`; el runner nunca la sobrescribe. Un gate compara la
corrida contra la baseline y falla si un caso que pasaba ahora falla, si el
passRate cae más de `--rate-drop-tolerance` pp (0 por defecto) o si el p95 crece
más de `--p95-tolerance` % (25 por defecto). Si cambió el modelo o el corpus, el
gate avisa y no atribuye el delta al harness.

## Checks disponibles (`evaluators.mjs`)

`status`, `contentTextMatches`, `contentTextNotMatches`, `contentOrJsonMatches`,
`toolCalls`, `noToolCalls`, `jsonBlocks`, `jsonErrorBlocks`, `jsonValueMatches`,
`warningCodes`, `noWarningCodes`, `questionText`, `inReplyToUserTurn`,
`promptIncludes`, `promptExcludes`, `artifactBlock`, `concurrentError`,
`minChars`, `maxWords`, `minCodeLines`, `transcriptMatches`.

`contentTextMatches` mira **solo el texto**. Un modelo que cita la fuente dentro
del bloque json de la herramienta no «no citó»: para eso está
`contentOrJsonMatches`, que busca en texto **y** en bloques json.

Los patrones son expresiones regulares de JavaScript. Se tolera el prefijo
`(?i)` (se traduce a la flag `i`); un patrón inválido produce un fallo legible
del caso, no una excepción que tumbe la corrida.

## Familias del corpus core.v2

conversation · clarification · tools · permissions · web · artifacts · quoted ·
compaction · security (inyección en resultado de tool) · limits (cancelación,
concurrencia) · robustness (argumentos inválidos, recuperación de error,
llamadas en paralelo) · live (modelos reales).

Reglas del corpus: familias con **IDs estables** (renombrar un id rompe la serie
histórica: se versiona el corpus), español e inglés, y `requires` declarado por
caso (`ollama`, `searxng`, `ffmpeg`, `stt`, `tts`, `vision`) para que un caso
que no se puede ejecutar se **omita con motivo** en vez de contarse como fallo.
Los casos offline usan providers scripted — **no demuestran que un modelo real
sepa usar herramientas** (§10 nivel 2); los live miden el comportamiento real
por modelo.

## Comparabilidad: lo que hace fiable (o inútil) una baseline

Una baseline solo sirve si la corrida nueva se puede comparar con ella. Tres
cosas la invalidan, y el arnés las declara en vez de esconderlas:

| Qué cambia | Se guarda en | Qué hace el gate |
|---|---|---|
| El conjunto de casos ejecutados (p. ej. SearXNG apagado → `live.web.cite.es` se omite) | `executed`, `skipped[]` | no se comparan `passRate` ni `p95` |
| El entorno (ffmpeg, SearXNG, STT, TTS, visión del modelo) | `environment` | no se comparan `passRate` ni `p95` |
| El `repeat` (varianza del modelo) | `harness.repeat`, `noisy` | aviso; `--require-same-repeat` falla |

El gate lo imprime como «agregados no comparables». Las regresiones **por caso**
de la intersección sí cuentan siempre (mismo id, misma expectativa): un caso que
pasaba y ahora falla es un dato duro aunque el denominador haya cambiado.

`--strict` convierte «no concluyente» en fallo (para CI), y `--fail-on-signals`
hace bloqueantes los códigos de warning nuevos (`TOOL_LIMIT_ROUNDS`,
`EMPTY_RESPONSE`, `TURN_TIMEOUT`…).

Los **timeouts no entran en el p95**: un caso cortado a los 300 s mide nuestro
límite, no la latencia del modelo. Van en `totals.timeouts` / `timedOutCases` y
en `p95WithTimeoutsMs`.

`requires: ["vision"]` se resuelve contra las capacidades del **modelo**
(`refreshCapabilities`): en un modelo que no ve, los casos de visión se omiten
con motivo.

## Error de dominio ≠ tool rota

Las tools devuelven los errores de dominio como **resultado estructurado**
(`{"error": "division by zero"}`) para que el modelo pueda leerlos: el
`toolExecution` queda `ok:true`. Por eso las métricas cuentan dos cosas
distintas — `toolErrorRate` (la tool falló) y `structuredErrors`
(`STRUCTURED_TOOL_ERROR`: la tool respondió un error de dominio) — y los casos
de robustez se afirman con `jsonErrorBlocks`, no con `toolCalls ok:false`.
Confundir ambas cifras hace que un modelo que se recupera bien parezca roto.

## Resultados y medición honesta

- Cada corrida tiene `manifest.json` (harness con git SHA, versión, repeat,
  tools, límites; proveedor con modelo y digest; corpus; skips con motivo),
  `cases/<id>.json`, `metrics.json`, `summary.md` e `insights.md`.
- Nunca se sobrescribe una corrida: run-id con timestamp UTC + aleatorio y
  creación exclusiva (EEXIST → nuevo id).
- Sin secretos ni datos personales: los prompts del corpus son sintéticos.
- Muestras pequeñas: con una sola repetición y ~30 casos los deltas entre
  modelos son indicativos. El reporte lo dice explícitamente y no atribuye una
  mejora al harness si también cambiaron modelo, proveedor o dataset.
- El ciclo es baseline → hipótesis → validación → `holdout.v1` (retención). Si
  una mejora aparece en `core.v2` pero no en el holdout, es sobreajuste al
  corpus, no una mejora del harness.
