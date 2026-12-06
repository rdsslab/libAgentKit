# Informe de entrega — libAgentKit v0.9.0 (2026-12-06)

> Criterios de aceptación de `guide/instrucciones_agente_libAgentKit_desde_cero_v2.md` §13.
> Método: lectura de código + suite offline (123 pruebas) + mediciones live
> reales en esta máquina (i3-1115G4 sin GPU, 7,5 GB RAM, Ollama local).

## 1. Qué se implementó

| Área | Contenido | Dónde |
|---|---|---|
| Núcleo | Envelope v1 con bloques discriminados, loop acotado con límites/cancelación/permisos por recurso/paralelización readOnly, sesión con hilos §11.1, compactación §11.2, artefactos inline+partes §6, cambio de proveedor §11.4, capacidades con fuente §7, estado exportable, eventos metadata-only | `src/` (2.530 líneas, 1 dependencia directa: ajv) |
| Proveedores | Ollama nativo y OpenAI-compatible con `fetch` puro (no-streaming), timeout único, detección `/api/tags` con caché TTL | `src/providers/` |
| Tools opcionales | calculator (motor exacto portado), run_command (allowlist fail-closed), web_search (SSRF guard + interfaz inyectable), create_file, speech/whisper-local (STT), speech/supertonic-tts (TTS), media/frames (video→frames+STT) | `tools/` (1.903 líneas) |
| Evaluación | Corpus versionado 23 casos/11 familias (es+en), evaluadores deterministas, runner con runs inmutables, comparador multi-run | `eval/` + `scripts/` (1.159 líneas) |
| Pruebas | 123 offline (contratos, seguridad, proveedores con servidores falsos, integración ffmpeg) | `tests/` (2.097 líneas) |
| Proyecto | MIT + LICENSE, CONTRIBUTING con reporte privado, CI Node 22/24, .gitignore de credenciales/resultados, README | raíz |

## 2. Qué se probó con modelos reales (live, medido 2026-12-06)

Corpus `core.v1` live contra **qwen3.5:4b** y **lfm3-omni:2b** (los dos
modelos de referencia de la v2), corriendo en Ollama local:

| Caso | qwen3.5:4b | lfm3-omni:2b |
|---|---|---|
| Conversación es/en | pass / pass | pass / pass |
| Tool calling nativo (`calculator` → 42 exacto) | pass | pass |
| Abstención sin búsqueda (no inventa cifra; preguntó) | pass | pass |
| Visión (imagen bicolor → azul) | pass | pass |
| Video por fotogramas (azul→amarillo vía ffmpeg) | pass | pass |
| **Round-trip de voz completo** (supertonic TTS → mux ffmpeg → frames+audio → whisper STT → respuesta "azul") | pass | — (no corrido para este modelo; ver §4) |

Latencias orientativas por turno: qwen3.5:4b p50 ~90 s (CPU, carga fría),
lfm3-omni:2b p50 ~8 s. El comparador registra el cambio de modelo y advierte
que los deltas no son atribuibles al harness.

## 3. Qué se probó offline (mecánica, 123 pruebas)

Herramientas: selección/ejecución, tool alucinada y no autorizada, esquemas
ajv, truncado, `ask_user`, paralelización (tiempo real medido), timeout por
tool colgada, reintentos solo readOnly+idempotent, permisos por recurso con
reglas ordenadas. Artefactos: sanitización, inline/chunked, duplicadas/
ausentes/desorden/checksum. Sesión: commit atómico, concurrencia,
needs_input+reanudación, aislamiento entre sesiones, export/import,
adjuntos sin visión (D-07), hilos (recuperación, foránea, ciclos, strict).
Compactación automática/manual. Proveedores contra servidores HTTP falsos:
tool calls, usage, imágenes (data URL / array base64), HTTP 400/500/429,
timeout, abort, cuerpo malformado, caché de capacidades e invalidación.
Seguridad: SSRF (loopback, metadata, decimal/hex, redirect a privada, tope de
tamaño, tipo binario), inyección en resultado de búsqueda, secretos en salida
de `run_command` redactados, environment sin fuga. **Estas pruebas demuestran
mecánica del harness; no demuestran que un modelo real sepa usar herramientas
(§10).**

## 4. Qué NO se probó / limitaciones honestas

- **lfm3-omni:2b no corrió el caso de round-trip de voz** (solo qwen3.5:4b);
  corrió los otros 5 casos live.
- **Streaming de proveedores**: no implementado (§7 lo condiciona; los tests
  de fragmentación/acumulación del enunciado no aplican todavía).
- **Búsqueda web live real** (DuckDuckGo/HTTP-JSON contra Internet): solo
  fakes; el scraping puede romper con captchas y no se validó en vivo.
- **Holdout privado**: el corpus completo vive en el repo; NO existe conjunto
  oculto gestionado por CI — quien ajusta el harness ve todo el corpus (la v2
  lo permite declarándolo; el holdout privado queda como pendiente del
  usuario).
- **Multi-idioma más allá de es/en**: no medido.
- **Concurrencia entre procesos y reanudación entre procesos** de artefactos
  fragmentados: contratos definidos, no ejercitados en pruebas.
- **MCP, documentos/PDF, render de PDF, opus/aac en TTS**: fuera de alcance
  0.9.0 (pendientes priorizados abajo).
- **Ninguna cifra de este informe garantiza ausencia de alucinaciones.** Un
  modelo pequeño puede fallar de formas nuevas en cada ejecución; las pruebas
  live usan checks laxos a propósito.

## 5. Criterios de aceptación §13 — estado

| Criterio | Estado |
|---|---|
| Instala y suite offline pasa en Node declarado | ✅ (Node 22/24 en CI; medido en 24) |
| Proveedor falso + ambos adaptadores con pruebas de contrato; live separado | ✅ |
| Tool válida invocable; inválida/no autorizada/argumentos malos no se ejecutan | ✅ |
| Límites, cancelación, errores estructurados; sin reintentos silenciosos de efectos | ✅ |
| `needs_input` reanudable explícitamente | ✅ |
| Binario producido y reconstruido (inline y fragmentado) con hash, sin confundir creación con entrega | ✅ |
| Aislamiento de dos sesiones; deberes multiusuario documentados | ✅ |
| Imagen al adaptador compatible; capacidad ausente/desconocida → comportamiento explícito; frames entregados a modelo con visión; limitación declarada | ✅ |
| No-búsqueda, búsqueda fallida, evidencia contradictoria, instrucciones maliciosas en el corpus; sin verificación factual por coincidencia léxica | ✅ (offline; live real de búsqueda pendiente) |
| Runner inmutable, compara ≥2 modelos y versiones, informe reproducible | ✅ |
| Hilos, importación y compactación real, cambio de modelo con capacidades | ✅ |
| Bloques discriminados incluso en respuestas mixtas; video por frames con límites y aviso de audio | ✅ |
| Informe honesto | ✅ (este documento) |

## 6. Comandos exactos

```bash
npm install && npm test                                   # offline, 123 pruebas
node scripts/eval.mjs --provider scripted --suite core.v1 --output results/
node scripts/eval.mjs --provider ollama --model qwen3.5:4b --suite core.v1 --output results/
node scripts/compare.mjs results/ollama/qwen3.5-4b/<run-a> results/ollama/lfm3-omni-2b/<run-b> --output results/
# Round-trip de voz (requiere los contenedores locales levantados):
#   supertonic-tts :8001 + whisper-local :8080 + ffmpeg
node scripts/eval.mjs --provider ollama --model qwen3.5:4b --case live.video.frames+stt.es --output results/
```

## 7. Pendientes priorizados

1. **Streaming** de proveedores (SSE/NDJSON) con pruebas de fragmentación y acumulación.
2. **Holdout privado** gestionado fuera del repo + corpus de búsqueda live real.
3. **Búsqueda web live** contra Internet con manejo de cambios temporales.
4. **MCP** como paquete opcional (`@modelcontextprotocol/sdk`, fuera del núcleo).
5. **Documentos/PDF** como módulo opcional.
6. **Aprobaciones memorizables** (`allow always` persistido por el host).
7. **Resultados grandes → `resultId`** relegible por el modelo (patrón "saved to storage").
8. **Video nativo** si un par modelo/adaptador lo soporta realmente; STT por segmentos con timestamps.
9. **Publicación npm** y etiquetado de estabilidad de contratos (semver por envelope).
10. Métricas de recursos por turno (RSS/heap) en el runner.

## 8. Veredicto

La biblioteca cumple los criterios de aceptación offline y los live medidos
en esta máquina. **No se declara lista para producción** en entornos no
probados: los contratos están probados con mocks y con dos modelos pequeños
locales; el comportamiento con otros modelos, canales y cargas reales debe
medirse con el arnés incluido antes de afirmarlo.
