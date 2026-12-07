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
| **qwen3.5:0.8b** | completed (4x calculator ok, texto vacío) | completed (web_search ok, fetch_page error) | completed | completed | **cancelled** (TURN_TIMEOUT @ 300s) | completed (EMPTY_RESPONSE, sin archivo) | ~116 s | ~300 s |
| **qwen3.5:4b** | cancelled (TURN_TIMEOUT @ 300s) | cancelled (TURN_TIMEOUT @ 300s) | needs_input (76 s) | completed (2.9 min) | cancelled (TURN_TIMEOUT @ 300s) | cancelled (TURN_TIMEOUT @ 300s) | ~300 s | ~300 s |
| **lfm3-omni:2b** | completed (59 s, 4x calculator ok) | completed (49 s, web_search+fetch_page ok) | completed (11.5 s) | completed (39 s) | **cancelled** (TURN_TIMEOUT @ 300s) | completed (3.8 min, 2 archivos HTML en disco) | ~49 s | ~300 s |

**Notas de qwen3.5:0.8b:**
- Casos 1 y 6: el modelo ejecutó las tools pero no generó texto final (`EMPTY_RESPONSE`). No se guardó ningún archivo en disco.
- Caso 2: `fetch_page` falló (`TOOL_EXECUTION_ERROR`) — probable problema de acceso a nodejs.org real desde este host.
- Caso 5: cancelado por timeout del turno (300 s) — el modelo pequeño no completa generación de código largo.
- Caso 4: funciona usando `media/frames` (extrae fotogramas como imágenes, el core no acepta attachment `video` nativo).

**Notas de qwen3.5:4b:**
- Casos 1, 2, 5 y 6: cancelados por TURN_TIMEOUT al superar los 300 s por turno — este host (i3, sin GPU) es muy lento para un modelo 4B en CPU.
- Caso 3 (imagen): `needs_input` — el modelo hizo una pregunta aclaratoria en lugar de responder directamente.
- Caso 4 (video): `completed` en ~2.9 min usando `media/frames`.
- No se guardó ningún archivo en disco (ningún caso generó artefacto válido).

**Notas de lfm3-omni:2b (mejor resultado general):**
- Caso 5 (código ≥100 líneas): cancelado por TURN_TIMEOUT al superar los 300 s por turno — incluso este modelo no completa generación de código largo en este host.
- Caso 6 (landing page): **completed en ~3.8 min** con 2 archivos HTML guardados en disco (`landing-page-response.html` y un artefacto `create_file`). Fue el único modelo que generó archivos en disco.
- Casos 1-4: todos `completed` con latencias bajas (11-59 s).
- p95 alto (~300 s) debido al caso 5 cancelado por timeout.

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
