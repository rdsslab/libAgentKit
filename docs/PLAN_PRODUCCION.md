# Plan de implementación para producción — libAgentKit v0.9.x

> Destinatario: otro agente de IA (o un desarrollador) que continúe el trabajo.
> Objetivo: llevar libAgentKit de "v0.9.0 usable en host controlado" a "production-ready" con evidencia.
> Regla base: seguir `guide/instrucciones_agente_libAgentKit_desde_cero_v2.md` y no romper los contratos v1.

## Estado de partida (no rehacer)

- Commit base de referencia: `main` con `0d50ba2` (v0.9.0) + `cb7216d` (CLI) + `e7f9252` (fix anti-bot web_search) + `da4b42c` (SearXNG) + `238245b` (fetch_page).
- Pruebas: `npm test` → 137/137 en verde, offline, ~2 s. Node >= 22. Única dep directa: `ajv`.
- SearXNG local disponible (imagen ya descargada). Contenedor de referencia: `http://127.0.0.1:8888` con `search.formats` incluyendo `json`.
- Hallazgo real (evidencia): la cadena `web_search(searxng) -> fetch_page` funciona end-to-end (tools ejecutadas y verificadas), pero `fetch_page` no extrajo bien una tabla de versiones de nodejs.org y el modelo agotó rondas (`TOOL_LIMIT_ROUNDS, EMPTY_RESPONSE`). El harness se comportó correctamente (acotado/honesto); el gap es de extracción de contenido.

## Definición de "listo"

No declarar "listo para producción" sin: (1) pruebas offline en verde, (2) al menos una batería live repetida (≥3 runs) con comparador, (3) gaps conocidos documentados con severidad. "Sin alucinaciones" no se promete.

## Reglas de trabajo (obligatorias)

1. Leer antes de tocar: `README.md`, `docs/PASO2_CONTRATOS_LOOP.md`, `docs/DECISIONS.md`, `docs/PASO7_INFORME_ENTREGA.md`, `tests/architecture.test.js`.
2. No mover lógica al core sin justificación: `src/` nunca importa `tools/`, `eval/`, `examples/`.
3. Cada cambio de comportamiento observable => test nuevo/actualizado. `npm test` debe quedar en verde.
4. Fail-closed ante duda (permisos, red, parsing). No inventar datos.
5. No introducir dependencias pesadas; si se propone una, medir `node_modules` y justificar vs alternativa nativa (ver D-01).
6. Commits pequeños por paso, con mensaje que diga qué y por qué. No mezclar refactors con fixes.

## Paso 0 — Línea base (obligatorio, primero)

```bash
cd /home/edwinspire/Desarrollo/libAgentKit
node -v                         # >= 22
npm test                        # debe dar 137/137 pass
git status --short              # confirmar árbol limpio
```

Si falla algo, arreglarlo ANTES de seguir y registrar la causa.

Criterio de salida: línea base reproducida y anotada (comando + resultado).

## Paso 1 — Arreglar `fetch_page` para contenido estructurado (BLOQUEANTE)

**Problema:** `tools/web-fetch/index.js` convierte HTML a texto plano y selecciona pasajes por solapamiento léxico. Pierde tablas (`<table>/<tr>/<td>/<th>`) y layouts donde la respuesta está en celdas. Evidencia: nodejs previous-releases.

**Tareas:**
1. En `htmlToText()` (o un extractor dedicado), preservar filas de tabla como líneas legibles:
   - `<tr>` => salto de línea; `<th>/<td>` => separar con ` | ` o tab; `<caption>` => línea.
   - Mantener el descarte de `<script>/<style>/<nav>/<footer>/<aside>/<form>/<button>/<svg>`.
2. Mantener `selectRelevantPassages()` pero hacer que también puntúe filas de tabla (ya las puntuará si contienen keywords; lo importante es que el texto de la tabla llegue al cuerpo).
3. Añadir opción de "head + pasajes relevantes": cuando hay `prompt`, devolver los N primeros párrafos/cabeceras (contexto) + los pasajes que matchean, dentro de `maxChars`, para no perder tablas-resumen ubicadas arriba.
4. No agregar dependencias (no jsdom/cheerio). Regex/parseo lineal es suficiente y coherente con el proyecto.

**Pruebas a agregar** (`tests/tools.fetch-page.test.js`):
- tabla HTML con filas `v24 | Krypton | LTS | 2026-04-30` y prompt `"LTS version Krypton"` => el texto devuelto contiene `v24` y `Krypton` y `LTS`.
- página con nav+tabla => la tabla sobrevive, el nav no domina.
- `relevantPassages` true cuando hay match en tabla.

**Verificación:**
```bash
npm test
node --input-type=module -e "import {createFetchPageTool} from './tools/web-fetch/index.js'; import {executeTool} from './src/core/tools.js'; import {resolveLimits} from './src/core/limits.js'; const t=createFetchPageTool(); const r=await executeTool(t,{url:'https://nodejs.org/en/about/previous-releases',prompt:'latest Active LTS version codename end of life date',maxChars:2000},{},resolveLimits({})); console.log(r.ok, r.value.relevantPassages, r.value.chars); console.log(r.value.text.slice(0,800));"
```

Criterio de salida: el texto extraído incluye filas de versión/codename/LTS/fechas de la tabla real, y `npm test` en verde.

## Paso 2 — Prueba live reproducible web_search+fetch_page (SearXNG)

**Objetivo:** convertir la prueba ad-hoc en evidencia repetible.

**Tareas:**
1. Levantar SearXNG (solo localhost):
```bash
docker rm -f searxng 2>/dev/null || true
docker run -d --name searxng -p 127.0.0.1:8888:8080 searxng/searxng:latest
# habilitar JSON (si falta):
docker exec searxng sh -c "grep -q 'json' /etc/searxng/settings.yml || cat >> /etc/searxng/settings.yml <<'Y'
search:
  formats:
    - html
    - json
Y"
docker restart searxng && sleep 5
curl -s "http://127.0.0.1:8888/search?q=test&format=json" | head -c 120
```
2. Añadir un caso en `eval/core.v1.json` (o un `eval/live.web.v1.json` separado si se prefiere no mezclar) que:
   - use herramientas `web_search` + `fetch_page` con SearXNG (`--searxng` en CLI / provider inyectado en runner),
   - pregunte algo verificable y estable (p. ej. "según nodejs.org, ¿cuál es la línea Active LTS actual? cita la URL"),
   - acepte evidencia (`web_search` ejecutada, `fetch_page` ejecutada, respuesta cita `nodejs.org`),
   - NO afirme un número de versión hardcodeado si no se fija la fecha; preferir aserción estructural ("menciona una versión LTS y una URL de nodejs.org").
3. Documentar en `eval/README.md` cómo correrlo (requiere SearXNG arriba + Ollama modelo).

**Verificación:**
```bash
node scripts/cli.mjs --provider ollama --model qwen3.5:4b --searxng http://127.0.0.1:8888 \
  --tools web_search,fetch_page --timeout-ms 600000 \
  --ask "Busca en la web cuál es la línea Active LTS actual de Node.js y confirma en nodejs.org. Cita la URL fuente." \
  --log /tmp/opencode/web-live.jsonl
node scripts/cli.mjs --analyze /tmp/opencode/web-live.jsonl
```

Criterio de salida: turno `completed` (no `TOOL_LIMIT_ROUNDS`), ambas tools `🔧 ok`, respuesta con URL de nodejs.org; log analizable.

## Paso 3 — Rate/costo por sesión (límite operativo)

**Problema:** hay límites por turno (rounds, bytes, timeout) pero no cuota por ventana/sesión.

**Tareas:**
1. Extender `resolveLimits`/`limits` (en `src/core/limits.js` o donde vivan) con campos opcionales, backward-compatible:
   - `maxTurnsPerSession` (entero o null)
   - `maxToolCallsPerSession` (entero o null)
   - `maxWallClockMsPerSession` (entero o null)
2. Hacer cumplir en `AgentSession`/loop: al exceder, devolver envelope `failed` o `cancelled` con `error.code`/`warning` específico (`SESSION_LIMIT_TURNS`/`SESSION_LIMIT_TOOL_CALLS`/`SESSION_LIMIT_WALLCLOCK`) — añadir códigos en `src/contracts/`.
3. Exponer contadores en `exportState()`/uso de sesión.

**Pruebas:** sesión que excede cada límite produce el código correcto y no ejecuta la tool extra.

**No hacer:** contabilidad de dinero/tokens USD (depende del proveedor); sí contar llamadas/turnos/tiempo.

## Paso 4 — Política de red reforzada (opt-in)

**Problema:** el guard SSRF es literal (documentado); no evita DNS rebinding.

**Tareas (mínimas, sin romper API):**
1. Permitir que `guardedFetch`/tools acepten un `resolveHost(hostname) -> ip` o un `fetchImpl` ya endurecido (la API ya permite `fetchImpl`; documentarlo como el camino de hardening).
2. Añadir en `docs/SECURITY.md` una sección "Hardening de red para producción" con el patrón recomendado (fetch que resuelve DNS, verifica IP pública, conecta a esa IP fijando SNI/Host).
3. (Opcional) implementar un `createPinnedFetch()` pequeño en `tools/shared/` usando `node:dns` + `node:http/https`/undici solo si ya existe; si requiere dep nueva, NO agregarla: documentar el patrón.

**Pruebas:** mock de `fetchImpl` que afirma que se llamó; doc actualizada.

## Paso 5 — Observabilidad y operación

**Tareas:**
1. Asegurar que el log JSONL del CLI incluya versión (`0.9.x`), provider/model, herramientas, límites y códigos de warning/error por turno (ya casi está; completar lo que falte).
2. Documentar un "runbook" corto en `docs/` (o sección README): cómo correr SearXNG fijado a localhost, cómo rotar `secret_key`, cómo leer logs con `node scripts/cli.mjs --analyze`.
3. SearXNG en modo producción local:
```bash
docker run -d --name searxng --restart unless-stopped \
  -p 127.0.0.1:8888:8080 \
  -v searxng-config:/etc/searxng \
  searxng/searxng:latest
# luego habilitar json en /etc/searxng/settings.yml dentro del volumen y restart
```
   (Para pin por digest: `docker inspect --format='{{index .RepoDigests 0}}' searxng/searxng:latest` y usar ese digest.)

## Paso 6 — Batería live repetida y veredicto

**Tareas:**
1. Correr ≥3 runs live del mismo conjunto (core.v1 live cases + caso web SearXNG) con el mismo modelo:
```bash
node scripts/eval.mjs --provider ollama --model qwen3.5:4b --suite core.v1 --output results/   # x3
node scripts/compare.mjs results/.../runA results/.../runB results/.../runC --output results/
```
2. Guardar el resumen en `docs/` (no borrar runs; `results/` está gitignored, pero el resumen en docs sí se versiona).
3. Actualizar `docs/PASO7_INFORME_ENTREGA.md` (o crear `docs/PASO8_PRODUCCION.md`) con: qué se probó, tasas, fallos, varianza, gaps abiertos, y veredicto honesto.

**Criterio de salida:** tabla con ≥3 runs, tasas por caso, y decisión explícita "listo para uso controlado / no listo para X".

## Paso 7 — Hardening/packaging (si se va a publicar)

1. `npm pack --dry-run` y revisar contenido (no filtrar `results/`, `.env`, logs). Confirmar `files`/`.npmignore`.
2. Verificar exports de `package.json` (core y rutas de tools si se exponen).
3. Añadir `engines` ya está (>=22); añadir `type:module` ya está.
4. CHANGELOG con la versión nueva.
5. No publicar a npm sin revisión humana del nombre/alcance.

## Backlog (no bloqueante, ya registrado)

- E: aprobaciones memorizables `allow always` (D-05 / PASO2 Ampliación 2.1).
- F: resultados grandes por referencia `resultId`.
- Streaming de proveedor.
- Failover de proveedores de búsqueda (cooldown ante 429/cuota).
- MCP opcional.
- `fetch_page` con summarizer modelo-pequeño real (inyectado) y/o render JS opcional.

## Formato de reporte de cada paso (lo que el agente debe dejar)

Para cada paso completado, agregar una entrada en `docs/PASO8_PRODUCCION.md`:

```
## Paso N — <nombre>
- Estado: hecho / parcial / bloqueado
- Cambios: <archivos>
- Pruebas: <comando> => <resultado>
- Evidencia live (si aplica): <comando/log> => <resultado>
- Gaps/riesgos: <lista honesta>
- Decisión: <qué se decidió y por qué>
```

## Comandos de referencia rápida

```bash
npm test                                                                 # offline
node scripts/cli.mjs --analyze <log.jsonl>                               # analizar sesión
node scripts/cli.mjs --provider ollama --model qwen3.5:4b --tools calculator,web_search,fetch_page --searxng http://127.0.0.1:8888 --ask "..."
node scripts/eval.mjs --provider scripted --suite core.v1 --output results/
node scripts/eval.mjs --provider ollama --model qwen3.5:4b --suite core.v1 --output results/
node scripts/compare.mjs <runA> <runB> --output results/
```

## Nota sobre modelos locales (este entorno)

- Modelos pequeños/lentos: una tarea a la vez, no cargar dos modelos en Ollama.
- No correr scripts Python de transformación sin guarda de memoria/timeout (incidente documentado en AGENTS.md).
- Verificar salidas del modelo con herramientas/comandos reales; no confiar en resúmenes no verificados.
