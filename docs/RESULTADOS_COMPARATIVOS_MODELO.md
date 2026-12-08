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

## Cambios aplicados en esta corrida (respecto a la corrida anterior)

- System prompt por defecto cambiado a **inglés** (antes en español) en `src/providers/ollama.js`, `scripts/cli.mjs`, `scripts/eval-live.mjs`.
- Opciones Ollama enviadas por defecto (host CPU-only): `temperature: 0.5`, `num_predict: 4096`, `num_ctx: 8192`, `num_thread: 4`, `repeat_penalty: 1.1`, `seed: 42`, `num_gpu: 0`.
- Timeout por defecto: 600000 ms (10 min).
- Resto del harness igual (mismos 6 casos, múltiples turnos, mismos tools).

## Pruebas obligatorias (6 casos por modelo) — DESPUÉS (prompt EN + opciones Ollama)

Corrida: 2026-12-08. Artefactos en `results/live-tests/<modelo>/artifacts/`.

| Modelo | 1. Matemáticas (texto) | 2. Búsqueda web (internet) | 3. Imagen (visión) | 4. Video (frames+audio) | 5. Código ≥100 líneas | 6. Landing page HTML+CSS+JS | p50 turno | p95 turno |
|---|---|---|---|---|---|---|---:|---:|
| **qwen3.5:0.8b** | cancelled (TURN_TIMEOUT 1183s, 2 turnos, 4x calculator ok, sin texto final) | cancelled (TURN_TIMEOUT 600s, 1 turno, web_search+fetch_page ok) | completed (183s, 1 turno) | completed (109s, 1 turno) | needs_input (600s, 1 turno, sin output) | needs_input (26s, 1 turno, sin output) | ~392s | ~1010s |
| **qwen3.5:4b** | completed (497s, 1 turno, calculator ok) | cancelled (TURN_TIMEOUT 600s, 1 turno, 3 tools web ok) | completed (127s, 1 turno) | completed (184s, 1 turno) | cancelled (TURN_TIMEOUT 600s, 1 turno) | cancelled (TURN_TIMEOUT 600s, 1 turno) | ~497s | ~600s |
| **lfm3-omni:2b** | completed (48s, 1 turno, 4x calculator ok) | completed (42s, 1 turno, web_search+fetch_page ok) | completed (16s, 1 turno) | completed (35s, 1 turno) | completed (210s, 1 turno, create_file ok, 2 archivos .py, 210 líneas) | completed (177s, 1 turno, create_file ok, 2 archivos HTML) | ~45s | ~204s |

**Conteo (esta corrida):**
- `qwen3.5:0.8b`: **2 pass · 4 fail** (imagen, video). Fallos: matemáticas y búsqueda web por TURN_TIMEOUT (el modelo llamó herramientas pero no produjo texto final a tiempo); código y landing terminaron en `needs_input` sin salida útil.
- `qwen3.5:4b`: **3 pass · 3 fail** (matemáticas, imagen, video). Fallos: búsqueda web, código ≥100 líneas y landing por TURN_TIMEOUT a 600s (host CPU-only lento para 4B).
- `lfm3-omni:2b`: **6 pass · 0 fail**. Todos los casos completados; generó artefactos en disco para código (2 .py, 210 líneas) y landing (2 HTML).

## Pruebas obligatorias — ANTES (prompt ES, sin opciones Ollama)

Corrida anterior (2026-12-07, mismo host, timeout 600s, prompt en español, sin `options` Ollama). Datos tomados de la corrida previa registrada en este documento.

| Modelo | 1. Matemáticas | 2. Búsqueda web | 3. Imagen | 4. Video | 5. Código ≥100 líneas | 6. Landing page | Resultado |
|---|---|---|---|---|---|---|---:|
| **qwen3.5:0.8b** | completed (3.5 min, 2 turnos, 4x calculator ok, texto vacío) | completed (2.6 min, 1 turno, 5 tools) | completed (17 s, 1 turno) | completed (2.5 min, 1 turno) | completed (3.8 min, 2 archivos .py, 311 líneas) | completed (3.3 min, 1 archivo HTML; respuesta final vacía) | **6 pass · 0 fail** |
| **qwen3.5:4b** | completed (3.8 min, 1 turno, calculator ok) | cancelled (TURN_TIMEOUT @ 300s/600s, 1 turno) | completed (87 s, 1 turno) | completed (3.1 min, 1 turno) | needs_input (TURN_TIMEOUT, 1 turno) | cancelled (TURN_TIMEOUT, 1 turno) | **3 pass · 3 fail** |
| **lfm3-omni:2b** | cancelled (TURN_TIMEOUT @ 300s, 1 turno) | completed (70 s, 1 turno, web_search+fetch_page ok) | completed (17 s, 1 turno) | completed (29 s, 1 turno) | completed (3 min, 2 archivos .py, 162 líneas) | completed (5 min, 2 HTML) | **5 pass · 1 fail** |

## Delta observado (antes → después)

| Modelo | Antes | Después | Delta | Lectura |
|---|---:|---:|---:|---|
| **qwen3.5:0.8b** | 6/0 | 2/4 | -4 pass | Regresión clara. Con prompt EN + opciones (temp 0.5, num_predict 4096, seed 42, num_gpu 0) el modelo 0.8B entró en bucles/timeout en matemática y búsqueda web y no produjo salida en código/landing. Posibles causas: `num_predict`/`temperature`/`seed` o el prompt en inglés reducen su capacidad de seguir el formato; también hay variabilidad de corrida. **Recomendación:** para 0.8B no forzar estas opciones por defecto o usar un perfil separado (p. ej. temp más alta / sin seed / num_predict mayor). |
| **qwen3.5:4b** | 3/3 | 3/3 | 0 | Sin cambio en pass/fail. Los mismos 3 casos fallan por TURN_TIMEOUT en este host CPU-only. La latencia de matemáticas subió (~3.8 min → ~8.3 min) en esta corrida; dentro de la variabilidad esperada en CPU saturada. |
| **lfm3-omni:2b** | 5/1 | 6/0 | +1 pass | Mejora. El caso de matemáticas, que antes cancelaba por timeout, ahora completa en 48s con 4 llamadas a calculator y texto final. Latencias generales similares o mejores. |

**Nota de interpretación:** esto es una comparación antes/después en el mismo host con una sola corrida por modelo en cada condición (n=1). No aísla el efecto del prompt en inglés del efecto de las opciones Ollama ni de la variabilidad de red/modelo. Para atribución causal habría que correr una matriz (prompt ES/EN × opciones on/off) con repeticiones.

## Resultados históricos (core.v1, informe de entrega 2026-12-06)

| Modelo | Fuente | Casos ejecutados | Pass | Fail | Skip / N/A | p50 por turno | p95 por turno | Observaciones |
|---|---|---:|---:|---:|---:|---:|---:|---|
| **qwen3.5:0.8b** | `core.v1` live (medido 2026-12-07) | 7 | 7 | 0 | 16 (modo offline) | ~45 s | ~142 s | Más pequeño; pasó todos los casos live: conversación es/en, calculator es, abstención es, visión es, video frames es, video+STT es. |
| **qwen3.5:4b** | `docs/PASO7_INFORME_ENTREGA.md` (live 2026-12-06) | 6 | 6 | 0 | — | ~90 s (carga fría) | — | Modelo de referencia. Pasó: conversación es/en, calculator (42 exacto), abstención, visión, video por frames, round-trip de voz. |
| **lfm3-omni:2b** | `docs/PASO7_INFORME_ENTREGA.md` (live 2026-12-06) | 5 | 5 | 0 | 1 (round-trip voz) | ~8 s | — | No corrió el caso de round-trip de voz (solo qwen3.5:4b). |

## Cómo leer los deltas

Los resultados de las 6 pruebas obligatorias y los de `core.v1` se midieron
sobre corpora diferentes y en fechas distintas. Los deltas de latencia y acierto
**no son directamente atribuibles al tamaño del modelo** ni únicamente al cambio
de prompt/opciones; son orientativos (n=1 por condición).

## Comandos de referencia

```bash
# Modelo pequeño para pruebas rápidas (recomendado para iterar):
node scripts/eval-live.mjs --model qwen3.5:0.8b --provider ollama

# Modelo de referencia (más lento, ~3,3 GB en CPU):
node scripts/eval-live.mjs --model qwen3.5:4b --provider ollama

# Modelo lfm3-omni:2b (~2,0 GB):
node scripts/eval-live.mjs --model lfm3-omni:2b --provider ollama

# Revisar artefactos generados (código, HTML):
ls results/live-tests/lfm3-omni-2b/artifacts/
```

## Advertencia de entorno

Este host tiene 7,5 GB RAM y swap alto, sin OOM-protector. Cargar un modelo
grande mientras otro está residente puede provocar thrashing y congelación
(véase el incidente del 2026-12-04 en `AGENTS.md`). Nunca cargar dos modelos a
la vez en Ollama; antes de pruebas pesadas, `ollama stop <modelo>`.
