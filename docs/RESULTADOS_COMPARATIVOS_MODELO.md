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

## Última corrida (perfil por características, sin seed forzado) — 2026-12-07

Cambios respecto a la corrida anterior:
- **Perfil de opciones por características/capacidades** (no por nombre de modelo): `src/providers/model-profile.js` selecciona `tiny/small/medium-cpu/large-cpu/safe-default` según tamaño detectado (`/api/tags` + `/api/show`), contexto y host CPU-only.
- **Sin `seed` por defecto** (solo si se pasa `--seed`). `num_ctx` acotado al contexto detectado.
- CLI flags sobrescriben el perfil: `--temperature --num-predict --num-ctx --num-thread --repeat-penalty --top-p --top-k --seed --num-gpu --no-profile`.
- `web_search` ahora tiene Bing/auto-scrape por defecto (SearXNG recomendado y documentado). La prueba live de búsqueda web usa SearXNG local cuando está configurado.
- System prompt EN (igual que corrida anterior).

| Modelo | Perfil (auto) | 1. Matemáticas | 2. Búsqueda web | 3. Imagen | 4. Video | 5. Código ≥100 líneas | 6. Landing HTML+CSS+JS | Resultado | p50 |
|---|---|---|---|---|---|---|---|---:|---:|
| **qwen3.5:0.8b** (752M) | `tiny` (temp 0.7, top_p 0.95, top_k 20, num_predict 2048, num_ctx 4096, no seed) | completed (137s, 1 turno, 4x calculator ok) | completed (84s, 1 turno, 2 tools web ok) | completed (17s, 1 turno) | needs_input (528s, 1 turno, 1 tool, sin salida útil) | completed (79s, 1 turno, create_file ok; warning EMPTY_RESPONSE) | **5 pass · 1 fail** | ~84s |
| **lfm3-omni:2b** (2B) | `small` (temp 0.5, top_p 0.9, top_k 40, num_predict 2048, num_ctx 8192, no seed) | completed (57s, 1 turno, 4x calculator ok) | completed (150s, 2 turnos, 4 tools web ok) | completed (16s, 1 turno) | completed (172s, 1 turno, create_file ok, 2 .py, 210 líneas) | completed (194s, 1 turno, create_file ok, 2 HTML) | **6 pass · 0 fail** | ~104s |
| **qwen3.5:4b** (4B) | `medium-cpu` (esperado: temp 0.6, num_predict 1536, num_ctx 4096, no seed) | — | — | — | — | — | **no rerun** | — |

Notas:
- `qwen3.5:0.8b`: mejora vs corrida anterior (2/4) a **5/1**. La matemática y la búsqueda web ahora completan; el caso de código quedó en `needs_input` (el modelo pequeño pidió/derivó a input en vez de entregar). Landing completó con artefacto pero la respuesta final quedó vacía (`EMPTY_RESPONSE` warning) — el archivo sí se generó.
- `lfm3-omni:2b`: mantiene **6/0**.
- `qwen3.5:4b`: no se re-ejecutó con el nuevo perfil en esta sesión (la corrida larga en CPU-only fue interrumpida por timeout del shell; el summary anterior en disco corresponde a la corrida pre-perfil). Pendiente rerun controlado.
- Evidencia n=1 por condición/modelo; no aisla causalidad.

## Corrida anterior (prompt EN + opciones fijas, sin perfil) — 2026-12-08

- System prompt por defecto en **inglés**.
- Opciones Ollama fijas (CPU-only): `temperature: 0.5`, `num_predict: 4096`, `num_ctx: 8192`, `num_thread: 4`, `repeat_penalty: 1.1`, `seed: 42`, `num_gpu: 0`.
- Timeout por defecto: 600000 ms (10 min).

| Modelo | 1. Matemáticas | 2. Búsqueda web | 3. Imagen | 4. Video | 5. Código ≥100 líneas | 6. Landing page | Resultado | p50 |
|---|---|---|---|---|---|---|---:|---:|
| **qwen3.5:0.8b** | cancelled (TURN_TIMEOUT 1183s, 2 turnos, 4x calculator ok, sin texto final) | cancelled (TURN_TIMEOUT 600s, 1 turno, web_search+fetch_page ok) | completed (183s) | completed (109s) | needs_input (600s, sin output) | needs_input (26s, sin output) | **2 pass · 4 fail** | ~392s |
| **qwen3.5:4b** | completed (497s, calculator ok) | cancelled (TURN_TIMEOUT 600s, 3 tools web ok) | completed (127s) | completed (184s) | cancelled (TURN_TIMEOUT 600s) | cancelled (TURN_TIMEOUT 600s) | **3 pass · 3 fail** | ~497s |
| **lfm3-omni:2b** | completed (48s, 4x calculator ok) | completed (42s, web_search+fetch_page ok) | completed (16s) | completed (35s) | completed (210s, create_file ok, 2 .py, 210 líneas) | completed (177s, create_file ok, 2 HTML) | **6 pass · 0 fail** | ~45s |

## Corrida anterior (prompt ES, sin opciones Ollama) — 2026-12-07

| Modelo | 1. Matemáticas | 2. Búsqueda web | 3. Imagen | 4. Video | 5. Código ≥100 líneas | 6. Landing page | Resultado |
|---|---|---|---|---|---|---|---:|
| **qwen3.5:0.8b** | completed (3.5 min, 2 turnos, 4x calculator ok, texto vacío) | completed (2.6 min, 1 turno, 5 tools) | completed (17 s) | completed (2.5 min) | completed (3.8 min, 2 archivos .py, 311 líneas) | completed (3.3 min, 1 archivo HTML; respuesta final vacía) | **6 pass · 0 fail** |
| **qwen3.5:4b** | completed (3.8 min, calculator ok) | cancelled (TURN_TIMEOUT) | completed (87 s) | completed (3.1 min) | needs_input (TURN_TIMEOUT) | cancelled (TURN_TIMEOUT) | **3 pass · 3 fail** |
| **lfm3-omni:2b** | cancelled (TURN_TIMEOUT @ 300s) | completed (70 s, web_search+fetch_page ok) | completed (17 s) | completed (29 s) | completed (3 min, 2 .py, 162 líneas) | completed (5 min, 2 HTML) | **5 pass · 1 fail** |

## Delta observado

| Modelo | ES/sin opciones | EN+opciones fijas | EN+perfil por características | Lectura |
|---|---:|---:|---:|---|
| **qwen3.5:0.8b** | 6/0 | 2/4 | 5/1 | La regresión de opciones fijas se mitigó con perfil `tiny` (sin seed forzado, num_ctx 4096, num_predict 2048). Sigue débil en generación larga de código. |
| **qwen3.5:4b** | 3/3 | 3/3 | (sin rerun) | Sin evidencia nueva con perfil `medium-cpu`; pendiente. |
| **lfm3-omni:2b** | 5/1 | 6/0 | 6/0 | Estable/mejor con opciones y perfil `small`. |

**Nota:** comparación n=1 por condición. No aísla causalidad (prompt vs opciones vs variabilidad de red/modelo).

## Resultados históricos (core.v1, informe de entrega 2026-12-06)

| Modelo | Fuente | Casos ejecutados | Pass | Fail | Skip / N/A | p50 por turno | p95 por turno | Observaciones |
|---|---|---:|---:|---:|---:|---:|---:|---|
| **qwen3.5:0.8b** | `core.v1` live (medido 2026-12-07) | 7 | 7 | 0 | 16 (modo offline) | ~45 s | ~142 s | Pasó todos los casos live. |
| **qwen3.5:4b** | `docs/PASO7_INFORME_ENTREGA.md` (live 2026-12-06) | 6 | 6 | 0 | — | ~90 s (carga fría) | — | Modelo de referencia. |
| **lfm3-omni:2b** | `docs/PASO7_INFORME_ENTREGA.md` (live 2026-12-06) | 5 | 5 | 0 | 1 (round-trip voz) | ~8 s | — | No corrió round-trip de voz. |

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
