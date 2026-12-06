# Paso 1 — Inventario del repo previo, decisiones y alcance mínimo

> Fuente analizada: `git HEAD` (v0.8.3, commit `aa5502b`), extraída a
> `/tmp/opencode/libAgentKit-prev` sin restaurar el árbol de trabajo.
> Mediciones de dependencias: npm registry, 2026-12-05.
> Marco: `guide/instrucciones_agente_libAgentKit_desde_cero_v2.md` (§2, §3, §12.1).

---

## 1. Números del repo previo (medidos)

| Concepto | Valor |
|---|---|
| Archivos rastreados | 116 |
| Módulos en `src/` | 49 |
| Líneas en `src/` | 21.969 |
| Líneas en `tests/` | ~10.000 |
| Exports nombrados públicos | 294 |
| Dependencias directas | 5 (`openai`, `@anthropic-ai/sdk`, `@google/genai`, `@modelcontextprotocol/sdk`, `pdfjs-dist`) |
| Node mínimo | >=22 |
| Licencia | MIT |

Trayectoria visible en el historial: v0.7.0 migró módulos del harness del bot;
v0.8.0 «cero listas quemadas»; v0.8.1 dominios/intención como config;
v0.8.3 compuertas de calidad. El repo ya venía corrigiéndose hacia la filosofía
v2 (auditoría interna `docs/AUDIT_2026-12.md` con 17 hallazgos medidos y suite
de efectividad), pero conservaba estructura y API heredadas del bot.

## 2. Clasificación de módulos: conservar / descartar / reemplazar

Leyenda: **PORT** = se conserva la idea y probablemente código adaptado;
**IDEA** = se conserva el concepto, se reescribe al contrato v2;
**FUERA** = paquete/módulo opcional o responsabilidad del host (§3);
**DESA** = descartado (contradice §4–§5 o es sobreajuste del bot).

| Módulo (LOC) | Qué hacía | Clasificación | Destino v2 |
|---|---|---|---|
| `session.js` (2.115) | Sesión: historial, decisión web, eventos, `setProvider`, calibración | IDEA | Núcleo nuevo (§5/§11): historial acotado, hilos 11.1, `compact()` 11.2, `setProvider` 11.4. Conservar: eventos, cooldown de compactación, invalidación de caché en cambio de proveedor |
| `agent.js` (1.420) | Orquestación `askAgent()`: pre-búsqueda, tools locales, envelope | IDEA | El loop acotado del núcleo (§5). El pre-procesado de decisión desaparece |
| `ia.js` (466) + `providers/core.js` (1.642) + `providers/adapters.js` (1.581) | Capa de proveedores: OpenAI-compat, Anthropic, Gemini, streaming, MCP | IDEA | Dos adaptadores solamente: Ollama nativo y OpenAI-compatible (§7), con fetch nativo. `finishDiagnostics` (usage uniforme) es idea a conservar |
| `policies.js` (1.200) | ~15 regex: ¿es pregunta de recall/web?, citas, grounding, recaps | DESA | §4 prohíbe el enrutado léxico como mecanismo. `checkGrounding`/`checkSources` renacen como **evaluadores del arnés** (§10), no como runtime |
| `memory.js` (533) | MemoryStore embeddings+léxico (causó el bug H1: +10,5 s/turno) | DESA | §11: memoria = historial acotado + compactación; memoria externa inyectable si el host la quiere |
| `media.js` (1.153) + `media-context.js` (441) | Adjuntos automáticos: imágenes, STT/TTS, ffmpeg, degradación | FUERA | Módulo opcional adaptado a §11.5; idea clave: degradación explícita con warning, nunca fingir análisis |
| `video.js` (301) | `analyzeVideo()`: frames+STT, estrategias, handler nativo enchufable | FUERA | Base directa del adaptador de video por frames (§11.5) |
| `documents.js` (482) | Extracción PDF/DOCX/HTML en memoria (`pdfjs-dist`) | FUERA | Módulo opcional; `pdfjs-dist` sale de las dependencias del núcleo |
| `websearch.js` (628) | Scraping DDG/Bing + parsers | FUERA | Tool web de ejemplo con **interfaz de búsqueda inyectable** (§8); el scraping deja de ser la única opción |
| `terminal.js` (573) | Tool `run_command`: allowlist fail-closed, sin shell, scrubbing, auditoría | PORT | Tool opcional de ejemplo (§9: nunca por defecto; documentar que una allowlist no es sandbox) |
| `math-exact.js` (550) | Motor aritmético exacto (AST acotado, BigInt, sin eval) + interceptación automática de prosa (`tryMathAnswer`, `wantsMathSteps`, diccionario de números) | PORT parcial | El motor alimenta una tool `calculator` de ejemplo. La interceptación y las listas de palabras se descartan (§4) |
| `artifacts.js` (349) | Contrato `create_file` (PDF/imagen/HTML/texto), renderer inyectado, `safeFileName` | IDEA | Contrato de artefactos §6: descriptor versionado con checksum y protocolo de partes; renderer sigue siendo del host |
| `buffers.js` (242) | Normalización data-URL/MIME, descriptores binarios | IDEA | Entra en adjuntos/artefactos del núcleo |
| `ollama.js` | Cliente `/api/tags`: capacidades y ventana reales por modelo | PORT | Detección de capacidades §7/§11.4 con caché TTL + invalidación (fix H14: la tabla estática `ollama → ["image"]` se elimina) |
| `compaction.js` | Compactación híbrida resumen/truncado | IDEA | §11.2: `compact()` manual + automático, estadísticas, liberación real de referencias |
| `capabilities.js` (213) + `utils/capability-registry.js` | Resolución y tabla estática por adaptador | DESA | Reemplazados por capacidades `supported/unsupported/unknown` con fuente (§7) |
| `token-counter.js` | Estimador determinista de tokens | PORT | Presupuestos del loop (advertir que es estimación) |
| `config.js` + `config/presets.js` | Config global + presets | DESA | El host inyecta todo; sin singleton global |
| `harness.js`/`harness-file.js` | Contexto del harness inyectable; único módulo que usa `node:fs` (opt-in) | IDEA | Patrón a conservar: adaptador de almacenamiento explícito del host |
| `mcp.js` + `providers/mcp.js` (755) | Servidores MCP stdio/HTTP, confianza | FUERA | Paquete opcional posterior con `@modelcontextprotocol/sdk` |
| `i18n.js`, `language-detect.js`, `speech-normalizer.js` | Diccionarios y detección de idioma | DESA | §11.7: responder en el idioma del usuario sin listas; texto model-facing neutro |
| `utils/intent-router.js`, `task-enhancer.js`, `system-prompts-en.js` | Router de intención, familias de system-prompt | DESA | El host provee el system prompt; el modelo decide tools (§4) |
| `utils/answer-budget.js`, `file-intent.js`, `echo-guard.js` | Presupuestos/detecciones heurísticas | DESA | Presupuestos explícitos en límites del loop (§5) |
| `utils/response-{repair,cleaner,continuation,cache}.js`, `response-repair.js` (345) | Post-proceso silencioso de salidas | DESA | §5/§9: lo comunicado no debe diferir silenciosamente de lo persistido; sin reescritura mágica |
| `utils/output-validator.js`, `syntax-validator.js`, `code-completeness.js`, `web-self-contained.js` | Validadores de HTML/código con presets opuestos (U8 de la auditoría) | DESA | Casos del corpus de evaluación, no reglas del runtime |
| `utils/model-{registry,profiler}.js`, `runtime-profile.js` | Tablas estáticas de modelos | DESA | Detección real + overrides del host (§7) |
| `utils/network.js` | Guard SSRF (loopback/privada/link-local/metadata, opt-in host) | PORT | Requisito §8 para la tool web |
| `utils/injection-budget.js` | Presupuesto de inyección de contexto | PORT | Límites del loop |
| `utils/internal-errors.js` | Códigos de error estables | IDEA | Contrato de errores estructurados §5 |
| `utils/adaptive-timeout.js` + fix H17 | Timeouts (el knob doble del SDK causó cortes en visión/video: 60 s vs 240 s) | IDEA | Un solo knob documentado de timeout en §7 |
| `clipboard.js`, `index.html`, `floreria.html` | Utilidades/artefactos del host | DESA | No forman parte de una biblioteca |

## 3. Pruebas del repo previo (ideas reutilizables)

- `tests/session.test.js`, `core.test.js`, `harness*.test.js` — contratos básicos.
- `tests/use-cases/` — visión imagen/video (fixtures PNG/ffmpeg), hilos,
  compactación por umbral, generación de archivos, autodetección de ventana,
  `request_user_input` (preguntar antes de inventar).
- `tests/effectiveness/` — métricas antes/después por hallazgo (H1: 10.532 ms →
  14 ms; H4: 3 peticiones → 1). Este formato alimenta el arnés §10.
- 4 tests `skip` de `conversacion-id.test.js` — el diseño P4 (ID de conversación)
  quedó **sin implementar**: la v2 §11.1 lo hace obligatorio.

## 4. Problemas estructurales frente a la v2

1. **API de 294 exports** sin política de estabilidad ni versionado de envelope.
2. Envelope ad-hoc (`result.text` + campos laterales), sin `content` discriminado
   ni `status` normativo (`needs_input` existía como mecanismo, no como contrato).
3. Hilos de conversación solo diseñados (P4), nunca implementados.
4. Decisión de búsqueda con «doble cerebro» (regex + router + fallback) — H15.
5. 5 dependencias de SDK en el árbol (carga diferida, pero presentes); el SDK de
   OpenAI pesa 24,8 MB descomprimido.
6. Config global con presets y acoplamiento a dominio del bot (ya mitigado en
   v0.8.x, pero el patrón persiste).
7. README documentaba un módulo `tui` inexistente (H16); artefactos del host
   (`floreria.html`) en la raíz del paquete.

## 5. Comparación de dependencias (medida, npm 2026-12-05)

| Opción | Versión | Licencia | Deps directas | Instalado (medido) | `node` | Veredicto |
|---|---|---|---|---|---|---|
| **Loop propio** | — | — | 0 | ~0 KB | — | **ELEGIDO** para el núcleo: el contrato de resultado (§5/§11.3), límites, cancelación y eventos son propios por diseño |
| Vercel AI SDK (`ai`) | 7.1.1 | Apache-2.0 | 3 | **24 MB** / 10 paquetes | >=22 | Rechazado para el núcleo: posee el loop y el envelope; envolverlo duplicaría contratos. Alternativa válida para apps consumidoras |
| LangChain | 1.6.10 | MIT | 4 (incluye `@langchain/langgraph`) | **72 MB** / 23 paquetes | >=20 | Rechazado: trae LangGraph + telemetría (`langsmith`); abstracción gruesa opuesta al núcleo pequeño |
| **ajv** | 8.20.0 | MIT | 0 | **2,8 MB** | — | **ELEGIDO** como única dependencia directa propuesta: las tools declaran JSON Schema (§5); ajv la valida sin reimplementar validación estándar (§3 lo sanciona explícitamente) |
| `openai` SDK | 7.71.0 | Apache-2.0 | — | 24,8 MB descomprimido | >=22 | Opcional futuro; el adaptador OpenAI-compatible se implementa con fetch nativo (chat completions + tool calls es protocolo simple) |
| `ollama` | 0.6.4 | MIT | — | 138 KB | — | Innecesario: la API nativa es HTTP + NDJSON; fetch nativo |
| `@modelcontextprotocol/sdk` | 1.32.2 | MIT | — | 4,5 MB descomprimido | >=18 | Solo en el paquete opcional MCP (post-núcleo) |
| `pdfjs-dist` | 6.2.108 | Apache-2.0 | — | — | >=22 | Sale del núcleo; va en el módulo opcional de documentos |

Notas honestas: tamaños medidos con `npm install` real en esta máquina
(`du -sh node_modules`); `unpackedSize` desde el registry. Cero dependencias
directas + ajv significa que el núcleo instalable queda en torno a ~3 MB,
frente a 24–72 MB de los frameworks evaluados.

## 6. Alcance mínimo acordado (mapa propuesto)

```
src/
  contracts/    tipos, envelope v1, errores estables, eventos
  session.js    sesión, historial acotado, hilos (11.1), compact() (11.2)
  loop.js       modelo→tool→modelo, límites, cancelación, rondas
  tools.js      registro, validación (ajv), permisos, contexto del handler
  artifacts.js  descriptor versionado + protocolo de partes (§6/§11.3)
  providers/    ollama.js y openai-compatible.js (fetch), capabilities (detección+caché)
  state.js      export/import versionado
opcional/
  media/frames.js      video por fotogramas (11.5, ffmpeg opt-in)
  tools/calculator.js  motor exacto del repo previo como tool de ejemplo
  tools/run_command.js política de terminal del repo previo
  tools/web_search.js  interfaz de búsqueda inyectable + guard SSRF
  documents/           extracción de documentos
  mcp/                 cliente MCP
eval/            corpus versionado, suites, evaluadores
scripts/         eval.mjs, compare.mjs (§11.6)
```

Regla verificable: el núcleo no importa de `opcional/` ni de `eval/`
(prueba con análisis estático, §11.7). Estimación inicial del núcleo:
~2.500–3.500 LOC — se medirá al entregar; el número es consecuencia del
alcance, no un objetivo.

## 7. Ideas conservadas explícitamente (§12.1: ideas, no portado por inercia)

1. Tool `run_command` con allowlist fail-closed, scrubbing y auditoría.
2. Motor aritmético exacto sin eval → tool `calculator`.
3. Guard SSRF con opt-in explícito del host.
4. Detección de capacidades reales vía `/api/tags` con caché TTL e invalidación
   en `setProvider` (fix H14).
5. Un solo knob de timeout ampliado para turnos con media (fix H17).
6. `usage`/diagnósticos uniformes por proveedor (fix H6).
7. Cooldown de compactación + estadísticas antes/después.
8. Preservación de `tool_call_id` en historiales crudos (fix H16).
9. `request_user_input` (preguntar antes de inventar) → evoluciona a
   `needs_input` + bloque `question` (§11.3).
10. Suite de efectividad con métricas antes/después → arnés §10.
11. Carga diferida: las opciones nunca se cargan en el camino mínimo (§11.7).
12. Adaptador de almacenamiento explícito del host (patrón `harness-file`).

## 8. Supuestos y riesgos abiertos

- Modelos live (`lfm3-omni`, `qwen3.5:4b`): verificar disponibilidad local antes
  de las pruebas live; en esta máquina (7,5 GB RAM, sin GPU) los turnos con
  visión/video tardan >60 s en CPU — timeouts generosos y tests live opt-in.
- Distribución: el repo previo se instalaba por URL de git; para el proyecto
  nuevo se documenta publicación npm estándar con CI offline.
- Licencia MIT se mantiene; atribución al repo previo en NOTICE/README.

---

*Documento generado en el paso 1 del plan (§12). Siguiente paso: especificar
contratos y diagrama del loop (paso 2).*
