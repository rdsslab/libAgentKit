# Propuesta de corpus `core.v3` — para aprobación humana

Estado: **propuesta**, no aplicada. `core.v2` no se toca (regla de la GUIA-AGENTE:
un fallo no se corrige cambiando la expectativa; los cambios de expectativa los
aprueba el humano). Este documento recoge 5 hallazgos de la matriz del
2026-12-10 (`results/matrix/2026-12-10T16-51-05-037Z-cc80b4fc`), todos leídos de
las transcripciones (`results/ollama/<modelo>/<run-id>/transcript.md`).

Matriz de referencia (repeat 1, SearXNG + whisper + TTS activos):

| Modelo | passRate | pass/fail/omitted |
|---|---|---|
| lfm3-omni:2b | 81,8 % | 9/2/19 |
| lfm2.5-thinking:1.2b-q8_0 | 81,8 % | 9/2/19 |
| qwen3.5:0.8b | 45,5 % | 5/6/19 |
| qwen2.5:3b-instruct | 45,5 % | 5/6/19 |

Las 19 omisiones son de diseño (casos `offline` contra proveedor ollama):
no son ruido de entorno.

---

## Hallazgo 1 — `needs_input` con la respuesta correcta cuenta como fallo

**Evidencia**: `results/ollama/qwen3.5-0.8b/2026-12-10T15-57-55-857Z-08ba9947/`
→ `live.tools.calculator.es`, turno 1. La herramienta devolvió
`{"result":"42"}` (ok, 2 ms) y el modelo contestó con un bloque
`[pregunta] ¿Hay alguna duda adicional sobre este resultado...?`.

**Qué pasa**: la expectativa pide `status: ["completed"]`. El envelope queda en
`needs_input`, el caso se marca FAIL aunque el valor correcto se entregó al
usuario junto con la pregunta.

**Propuesta (core.v3)**: nuevo caso `live.tools.calculator.clarify.es` que
acepte `status` en `["completed","needs_input"]` **con**
`jsonValueMatches {result: "42"}` y `toolCalls` ok. No relaja `core.v2`: mide
que el valor llegó, que es lo que importa, y documenta que la aclaración final
es un estilo de modelo, no un fallo de herramienta.

**Riesgo**: un modelo que nunca cierra la conversación pasaría siempre. Se
mitiga exigiendo que el valor llegue y manteniendo el caso `completed`-only de
`core.v2` intacto (así el gate compara contra la restricción dura).

**Actualizado con repeat 3** (`results/matrix/2026-12-10T20-18-57-452Z-6721027d`):
calculator pasó 3/3, así que el `needs_input` es **intermitente** (observado 1
de 3 corridas de exposición). El detalle que sí es estable: `live.conversation.es`
y `live.conversation.en` ya aceptan `needs_input` en su expectativa, pero
`live.tools.calculator.es` y `live.html.landing.es` no. El hallazgo real es la
**inconsistencia del corpus**, no un fallo de modelo.

## Hallazgo 2 — `contentTextMatches` ignora las URLs que llegan en bloque json

**Evidencia**: `results/ollama/qwen2.5-3b-instruct/2026-12-10T16-14-42-907Z-453455d0/`
→ `live.web.cite.es`: `web_search` ok, y el texto final contiene
"Según la Wikipedia..." **sin URL**, mientras el bloque json de resultados sí
lleva `https://es.wikipedia.org/wiki/...`. Expectativa: `contentTextMatches:
["https?://"]` → FAIL.

**Qué pasa**: la comprobación mira el texto; los modelos que responden con el
json crudo (o con la pregunta de marras) fallan siempre, incluso cuando
buscaron bien. `lfm3-omni:2b` falló igual devolviendo solo jsons tras agotar
rondas (`TOOL_LIMIT_ROUNDS`, `EMPTY_RESPONSE`).

**Propuesta (core.v3)**: `live.web.cite.es` con dos variantes:
- `cite.inline`: URL en el texto final (lo de ahora, versión dura).
- `cite.anywhere`: URL en texto **o** en bloque de resultados de la herramienta
  usada, pidiendo además `toolCalls [web_search ok]` — para distinguir "no citó"
  de "citó donde el harness no miraba".

## Hallazgo 3 — `html.landing` mide texto inline cuando el prompt pide archivo

**Evidencia**: `results/ollama/lfm3-omni-2b/2026-12-10T15-47-46-201Z-da626154/`
→ `live.html.landing.es`: 300 s de generación inline, sin `create_file`,
cortado por `TURN_TIMEOUT` con 0 caracteres. `qwen3.5:0.8b` falló con texto
pero sin `<style>`.

**Qué pasa**: la expectativa (`<html`, `<style`, ≥800 chars) asume respuesta en
texto. El prompt dice "Devuelve el archivo completo". Los modelos que usan
artefacto no pueden cumplir la expectativa; los que responden inline se comen
el timeout de 300 s.

**Propuesta (core.v3)**: dividir en dos casos:
- `live.html.landing.inline.es`: lo de ahora (duro, con `requires` de contexto
  holgado para no morir por timeout).
- `live.html.landing.file.es`: pide `create_file` y comprueba el **artefacto**
  creado (nombre/mime/bytes), no el texto.

## Hallazgo 4 — rondas de herramienta: el límite por rondas no corta el bucle de reintento

**Evidencia**: `lfm3-omni:2b` → `live.web.cite.es`: `web_search` ok →
`fetch_page` → **HTTP 429** → `web_search` otra vez → `TOOL_LIMIT_ROUNDS` y
respuesta vacía. Los modelos pequeños repiten la búsqueda en lugar de sintetizar.

**Propuesta (core.v3 / harness)**: observabilidad, no expectativa: que
`metrics.events` distinga `TOOL_LIMIT_ROUNDS` por reintento-de-búsqueda de otros
usos, y que `TOOL_LIMIT_ROUNDS` compute como señala en el gate (hoy pasa
inadvertida si el caso pasa). Opcional: caso nuevo `live.web.rate-limited.es`
con script que fuerza el 429 para medir la recuperación.

## Hallazgo 5 — exigir visión a modelos que no la tienen

**Evidencia**: `live.vision.es` y `live.video.frames.es` fallan en
qwen2.5:3b-instruct (no es modelo de visión) y pasan en lfm3-omni:2b.

**Qué pasa**: el corpus no declara `requires: ["vision"]`, así que los modelos
no-vision quedan anotados como fallos "reales" en las matrices mixtas.

**Propuesta (core.v3)**: añadir `requires: ["vision"]` a los casos visuales y
que la matriz los omita con motivo declarado en modelos sin visión, como ya
hacen ffmpeg/SearXNG/STT.

---

## Hallazgo 6 — una baseline a repeat 1 convierte el ruido del modelo en regresión

**Evidencia**: `results/matrix/2026-12-10T20-18-57-452Z-6721027d` (qwen3.5:0.8b,
repeat 3): los casos pasaron entre 0/3 y 3/3 — `live.conversation.es` falló una
pasada respondiendo "0" a "¿cuánto es 2+2?" y `live.conversation.en` otra sin
decir "blue"; `calculator` y `video.frames` pasaron 3/3 tras haber fallado a
repeat 1. passRate agregado 36,4 % (repeat 3) frente al 88,9 % de la baseline
(repeat 1).

**Qué pasa**: la baseline de qwen3.5 se capturó con repeat 1. Con modelos
pequeños la varianza por caso supera al efecto de cualquier cambio real, así que
el gate marca "regresiones" que son ruido (calculator fue una de ellas y se
desvaneció con repeat 3).

**Propuesta (proceso)**: fijar baselines con **repeat ≥ 3** para modelos < 4B, o
indicar en la propia baseline el `repeat` con el que se tomó y hacer que
`compare.mjs` avise cuando el repeat de la corrida y de la baseline difieren
(hoy compara sin mirar eso).

## Hallazgo 7 — la pata de STT cuenta como fallo del modelo

**Evidencia**: `live.video.frames+stt.es`, pasada 2: el fallo fue
`transcriptMatches: transcript does not match /azul|blue/` — la transcripción de
whisper, no la respuesta del chat. La expectativa mezcla dos componentes
(transcripción y respuesta) en un único caso.

**Propuesta (core.v3)**: que el caso registre y separe `transcript` (componente
STT) de `content` (componente de charla): un fallo de transcripción debe
omitirse o marcarse como `env`, no como fail del modelo.

---

## Lo que se propone NO cambiar

- `core.v2` se queda como está (es la referencia viva del gate).
- Ninguna expectativa se relaja "para que pase": cada punto añade casos nuevos
  o endpoints de observabilidad, no rebaja los existentes.
- Las 19 omisiones por `mode: "offline"` se mantienen: son mecánica de harness,
  no evidencia de modelo.

## Para aprobar

1. ¿Aprobado crear `eval/core.v3.json` con los casos de los hallazgos 1, 2 (las
   dos variantes), 3 (las dos variantes), 5 (`requires: vision`) y 7 (caso STT
   separando transcripción de respuesta)?
2. ¿Aprobado el cambio de proceso del hallazgo 6 (baselines con repeat ≥ 3 y
   aviso en `compare.mjs` cuando el repeat difiere)?
3. ¿Aprobado re-fijar la baseline de qwen3.5:0.8b con repeat 3 (hoy está sin
   actualizar a propósito: el gate marcaba regresiones que el repeat 3 desmiente
   en parte)? Las de lfm3-omni, lfm2.5 (y qwen2.5 si se aprueba) quedarían para
   después.