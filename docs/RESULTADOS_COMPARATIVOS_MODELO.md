# Tabla comparativa de resultados de pruebas entre modelos

> Resultado de pruebas live ejecutadas en este host (i3-1115G4, sin GPU, 7,5 GB
> RAM, Ollama local en `http://127.0.0.1:11434`). Los modelos se cargan uno a la
> vez (nunca dos a la vez). Ninguna cifra garantiza ausencia de alucinaciones;
> los casos offline prueban la mecánica del harness, no el razonamiento del
> modelo real (v2 §10).

## Modelo de prueba añadido

`qwen3.5:0.8b` (~1,3 GB) ya está disponible en Ollama local y es el más pequeño
de todos; se recomienda para iteración rápida de pruebas. `qwen3.5:4b` sigue
siendo el modelo de referencia del proyecto.

## Resultados por modelo

| Modelo | Fuente de los resultados | Casos ejecutados | Pass | Fail | Skip / N/A | p50 por turno | p95 por turno | Observaciones |
|---|---|---:|---:|---:|---:|---:|---:|---|
| **qwen3.5:0.8b** | `core.v1` live (medido 2026-12-07) | 7 | 7 | 0 | 16 (modo offline) | ~45 s | ~142 s | Más pequeño; pasó todos los casos live: conversación es/en, calculator es, abstención es, visión es, video frames es, video+STT es. |
| **qwen3.5:4b** | `docs/PASO7_INFORME_ENTREGA.md` (live 2026-12-06) | 6 | 6 | 0 | — | ~90 s (carga fría) | — | Modelo de referencia. Pasó: conversación es/en, calculator (42 exacto), abstención, visión, video por frames, round-trip de voz. |
| **lfm3-omni:2b** | `docs/PASO7_INFORME_ENTREGA.md` (live 2026-12-06) | 5 | 5 | 0 | 1 (round-trip voz) | ~8 s | — | No corrió el caso de round-trip de voz (solo qwen3.5:4b). |

## Cómo leer los deltas

Los resultados de `qwen3.5:0.8b` se midieron sobre el corpus `core.v1` (7
casos de modo `live` ejecutables contra Ollama), mientras que los de
`qwen3.5:4b` y `lfm3-omni:2b` se midieron en el informe de entrega sobre un
conjunto de casos live específicos. Como los corpora y las fechas difieren, los
deltas de latencia y acierto **no son directamente atribuibles al tamaño del
modelo**; son orientativos, no una comparativa rigurosa sobre idéntico corpus.

## Comandos de referencia

```bash
# Modelo pequeño para pruebas rápidas (recomendado para iterar):
node scripts/eval.mjs --provider ollama --model qwen3.5:0.8b --suite core.v1 --output results/

# Modelo de referencia (más lento, ~3,3 GB en CPU):
node scripts/eval.mjs --provider ollama --model qwen3.5:4b --suite core.v1 --output results/

# Comparar dos runs:
node scripts/compare.mjs results/ollama/qwen3-5-0-8b/<run-a> results/ollama/qwen3-5-4b/<run-b> --output results/
```

## Advertencia de entorno

Este host tiene 7,5 GB RAM y swap alto, sin OOM-protector. Cargar un modelo
grande mientras otro está residente puede provocar thrashing y congelación
(véase el incidente del 2026-12-04 en `AGENTS.md`). Nunca cargar dos modelos a
la vez en Ollama; antes de pruebas pesadas, `ollama stop <modelo>`.
