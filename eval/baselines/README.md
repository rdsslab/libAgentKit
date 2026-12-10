# Baselines de evaluación

Una baseline por **modelo y corpus**, generada con `node scripts/baseline.mjs <runDir>`.

```
eval/baselines/<modelo>/<suite>.json      p. ej. qwen3.5-4b/core.v2.json
```

Reglas:

- Solo se guardan **agregados** (totales, passRate por caso, tokens, latencias,
  señales). Nada de envelopes ni texto generado: por eso pesa ~2 kB y puede
  vivir en git.
- Se actualiza **a propósito**, después de revisar la corrida; el runner nunca
  la sobrescribe. `baseline.mjs` imprime el delta frente a la anterior y avisa
  si la nueva es peor.
- El gate (`scripts/compare.mjs <runDir> --fail-on-regression <baseline>`) falla
  si un caso que pasaba ahora falla, si el passRate cae más de 0 pp o si el p95
  crece más de 25 %.
- Si cambia el modelo o el corpus, el gate lo dice y no atribuye el delta al
  harness (§11.6).
