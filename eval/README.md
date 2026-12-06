# Evaluación (v2 §10, §11.6)

Arnés independiente del runtime de producción: ejecuta casos versionados,
guarda resultados inmutables, calcula métricas y genera reportes. **Nunca
modifica políticas ni código de producción.**

## Estructura

```
eval/
  core.v1.json      corpus versionado (16 casos offline + 4 live)
  evaluators.mjs    checks deterministas declarativos (sin modelo-juez)
  fake-provider.mjs provider scripted para runs offline
scripts/
  eval.mjs          runner: crea results/<provider>/<model-slug>/<run-id>/
  compare.mjs       comparador de 2+ ejecuciones, alineadas por case id
```

## Uso

```bash
# Offline (sin red, sin modelos): mecánica del harness
node scripts/eval.mjs --provider scripted --suite core.v1 --output results/

# Live opt-in contra Ollama local (comprueba conexión y modelo; nunca descarga)
node scripts/eval.mjs --provider ollama --model qwen3.5:4b --suite core.v1 --output results/

# Comparar ejecuciones (inmutables: el reporte es un archivo nuevo)
node scripts/compare.mjs results/ollama/qwen3.5-4b/<run-a> results/ollama/qwen3.5-4b/<run-b> --output results/
```

## Familias del corpus core.v1

conversation · clarification · tools · permissions · web · artifacts ·
threading · compaction · security (inyección en resultado de tool) · limits
(cancelación, concurrencia) · live (modelos reales).

Reglas del corpus: separación por familias con **IDs estables**; español e
inglés; los casos offline usan providers scripted — **no demuestran que un
modelo real sepa usar herramientas** (§10 nivel 2); los live miden el
comportamiento real por modelo y fallan si el modelo no llama la tool o
inventa una cifra sin fuente.

## Resultados

- `results/` está excluido del repositorio (.gitignore). Cada run tiene
  `manifest.json` (versión del harness, corpus, provider/modelo/digest,
  fecha, estado por caso), `cases/<id>.json` (envelope dechecks, duraciones,
  textPreview acotado) y `summary.md` legible.
- Nunca se sobrescribe un run: los run-id llevan timestamp UTC + aleatorio
  y la creación es exclusiva (EEXIST → nuevo id).
- Sin secretos ni datos personales: los prompts del corpus son sintéticos.

## Medición honesta

El reporte declara que ninguna cifra implica ausencia de alucinaciones, que
las muestras pequeñas no permiten conclusiones fuertes y que un delta de
comparación no se atribuye al harness si también cambiaron modelo, proveedor
o dataset. El ciclo de mejora controlado (baseline → hipótesis → validación
→ holdout privado) se describe en la guía de evaluación (paso 7).
