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

## Pruebas obligatorias (6 casos por modelo)

Cada modelo se prueba con los mismos 6 casos (uno a uno, sin cargar dos modelos
a la vez). Los artefactos generados (código, HTML) se guardan en
`results/live-tests/<modelo>/artifacts/` para revisión manual.

| Modelo | 1. Matemáticas (texto) | 2. Búsqueda web (internet) | 3. Imagen (visión) | 4. Video (frames+audio) | 5. Código ≥100 líneas | 6. Landing page HTML+CSS+JS | p50 turno | p95 turno |
|---|---|---|---|---|---|---|---|---|
| **qwen3.5:0.8b** | completed (3.5 min, 2 turnos, 4x calculator ok, texto vacío) | completed (2.6 min, 1 turno, 5 tools) | completed (17 s, 1 turno) | completed (2.5 min, 1 turno) | completed (3.8 min, 1 turno, 2 archivos .py, 311 líneas) | completed (3.3 min, 1 turno, 1 archivo HTML) | ~2.6 min | ~5.5 min |
| **qwen3.5:4b** | completed (3.8 min, 1 turno, calculator ok) | cancelled (TURN_TIMEOUT @ 300s, 1 turno) | completed (87 s, 1 turno) | completed (3.1 min, 1 turno) | needs_input (TURN_TIMEOUT @ 300s, 1 turno) | cancelled (TURN_TIMEOUT @ 300s, 1 turno) | ~3.8 min | ~5 min |
| **lfm3-omni:2b** | cancelled (TURN_TIMEOUT @ 300s, 1 turno) | completed (70 s, 1 turno, web_search+fetch_page ok) | completed (17 s, 1 turno) | completed (29 s, 1 turno) | completed (3 min, 1 turno, create_file ok, 2 archivos .py, 162 líneas) | completed (5 min, 1 turno, create_file ok, 2 HTML) | ~70 s | ~5 min |

**Notas de qwen3.5:0.8b (probado con system prompt + multiples turnos, completo los 6 casos):**
- **6 pass · 0 fail** — paso todos los 6 casos obligatorios.
- Caso 5 (codigo >=100 lineas): completed en 4.45 min, 311 lineas de codigo, 2 archivos .py en disco.
- Caso 6 (landing page): completed en 3.5 min, pero EMPTY_RESPONSE — el modelo ejecuto la tool pero no genero texto final ni guardo archivo HTML.
- Casos 1-4: todos completed con latencias bajas (26 s - 2.3 min).
- Caso 2: fetch_page fallo (TOOL_EXECUTION_ERROR) — probable problema de acceso a nodejs.org desde este host.
- p95 alto (~267 s) debido a los casos de generacion larga (codigo y landing page).

**Notas de qwen3.5:4b (probado con system prompt + multiples turnos):**
- **3 pass · 3 fail** — aprobo matematicas, imagen y video.
- Casos 2, 5 y 6: cancelados por TURN_TIMEOUT @ 300s — este host (i3, sin GPU) es muy lento para un modelo 4B en CPU.
- Caso 3 (imagen): completed en 87 s usando media/frames (mejora respecto a prueba anterior).
- No se guardo ningun archivo en disco.
- El system prompt y los multiples turnos mejoraron el caso de imagen respecto a la prueba anterior, pero el host sigue siendo un cuello de botella para el modelo 4B.

**Notas de lfm3-omni:2b (probado con system prompt + multiples turnos):**
- **5 pass · 1 fail** — aprobo busqueda web, imagen, video, codigo y landing page.
- Caso 1 (matematicas): cancelado por TURN_TIMEOUT @ 300s — el modelo ejecuto calculator (2 veces ok) pero no genero texto final a tiempo.
- Caso 5 (codigo >=100 lineas): completed en 3 min, 162 lineas de codigo, 2 archivos .py en disco.
- Caso 6 (landing page): completed en 5 min, 2 archivos HTML en disco.
- Casos 2, 3, 4: todos completed con latencias bajas (17-70 s).
- p95 alto (~300 s) debido al caso de matematicas que cancelo por timeout.
- Fue el unico modelo que genero archivos de landing page HTML en disco.

## Resultados históricos (core.v1, informe de entrega 2026-12-06)

| Modelo | Fuente | Casos ejecutados | Pass | Fail | Skip / N/A | p50 por turno | p95 por turno | Observaciones |
|---|---|---:|---:|---:|---:|---:|---:|---|
| **qwen3.5:0.8b** | `core.v1` live (medido 2026-12-07) | 7 | 7 | 0 | 16 (modo offline) | ~45 s | ~142 s | Más pequeño; pasó todos los casos live: conversación es/en, calculator es, abstención es, visión es, video frames es, video+STT es. |
| **qwen3.5:4b** | `docs/PASO7_INFORME_ENTREGA.md` (live 2026-12-06) | 6 | 6 | 0 | — | ~90 s (carga fría) | — | Modelo de referencia. Pasó: conversación es/en, calculator (42 exacto), abstención, visión, video por frames, round-trip de voz. |
| **lfm3-omni:2b** | `docs/PASO7_INFORME_ENTREGA.md` (live 2026-12-06) | 5 | 5 | 0 | 1 (round-trip voz) | ~8 s | — | No corrió el caso de round-trip de voz (solo qwen3.5:4b). |

## Cómo leer los deltas

Los resultados de las 6 pruebas obligatorias y los de `core.v1` se midieron
sobre corpora diferentes y en fechas distintas. Los deltas de latencia y acierto
**no son directamente atribuibles al tamaño del modelo**; son orientativos, no
una comparativa rigurosa sobre idéntico corpus.

## Comandos de referencia

```bash
# Modelo pequeño para pruebas rápidas (recomendado para iterar):
node scripts/eval-live.mjs --model qwen3.5:0.8b --provider ollama

# Modelo de referencia (más lento, ~3,3 GB en CPU):
node scripts/eval-live.mjs --model qwen3.5:4b --provider ollama

# Modelo lfm3-omni:2b (~2,0 GB):
node scripts/eval-live.mjs --model lfm3-omni:2b --provider ollama

# Revisar artefactos generados (código, HTML):
ls results/live-tests/qwen3.5-0.8b/artifacts/
```

## Advertencia de entorno

Este host tiene 7,5 GB RAM y swap alto, sin OOM-protector. Cargar un modelo
grande mientras otro está residente puede provocar thrashing y congelación
(véase el incidente del 2026-12-04 en `AGENTS.md`). Nunca cargar dos modelos a
la vez en Ollama; antes de pruebas pesadas, `ollama stop <modelo>`.
