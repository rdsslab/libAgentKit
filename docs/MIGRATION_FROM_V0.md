# Migración conceptual desde libAgentKit v0.8.3

La v0.9.0 es una reconstrucción desde cero: **el código anterior no se portó
por inercia**; cada pieza se conservó como idea, se portó adaptada al
contrato nuevo, o se descartó con motivo. Inventario completo con evidencia:
`docs/PASO1_INVENTARIO_PREVIO.md`.

## Mapa rápido: ¿dónde quedó cada cosa?

| En v0.8.3 | En v0.9.0 | Estado |
|---|---|---|
| `askAgent()` (función única) | `createAgent().createSession().send()` con envelope v1 | Reemplazado — contrato versionado §5 |
| `AgentSession` | `src/core/session.js` (hilos, compactación, `setProvider`) | Idea reescrita al contrato §11 |
| `policies.js` (~15 regex de intención) | **Eliminado**; `checkGrounding`/`checkSources` renacen como evaluadores del arnés | Descartado (§4: sin enrutado léxico) |
| `intent-router.js`, `language-detect.js`, `speech-normalizer.js`, `WEB_STOPWORDS` | **Eliminados** | Descartado — el modelo decide; idioma sin listas (§11.7) |
| `memory.js` (embeddings; bug H1 +10,5 s/turno) | **Eliminado** — historial acotado + compactación §11.2 | Descartado |
| `response-repair/cleaner/continuation/cache` | **Eliminados** — sin reescritura silenciosa de salidas | Descartado (D-02) |
| `terminal.js` | `tools/run-command/` | Portado casi íntegro |
| `math-exact.js` (motor) | `tools/calculator/engine.js` | Portado sin interceptores léxicos |
| `math-exact.js` (`tryMathAnswer`, diccionario de números) | **Eliminado** | Descartado (§4) |
| `utils/network.js` (guard SSRF) | `tools/web-search/ssrf-guard.js` + `guardedFetch` con revalidación de redirects | Portado y ampliado |
| `ollama.js` (`/api/tags`) | `src/providers/capabilities.js` (caché TTL + invalidación) | Portado (fix H14) |
| `compaction.js` | `src/core/compaction.js` | Idea reescrita (estadísticas, resumen derivado marcado) |
| `artifacts.js` (`create_file`) | `src/core/artifacts.js` + `tools/create-file/` | Idea reescrita (checksum real, protocolo de partes) |
| `video.js` / `media-context.js` | `tools/media/frames/` + STT inyectado | Idea reescrita (§11.5) |
| `websearch.js` (scraping DDG/Bing) | `tools/web-search/` con interfaz inyectable | Reemplazado (§8: scraping ya no es la única vía) |
| `mcp.js` | **No portado todavía** — paquete opcional posterior con `@modelcontextprotocol/sdk` | Pendiente priorizado |
| `documents.js` (PDF/DOCX) | **No portado todavía** — módulo opcional posterior | Pendiente priorizado |
| `request_user_input` | Bloque `question` + `needs_input` + reanudación por `replyToMessageId` | Evolucionado (§11.3) |
| `tests/use-cases/*`, `tests/effectiveness/*` | Corpus `eval/core.v1.json` + evaluadores + runner | Evolucionado (§10/§11.6) |
| P4 «ID de conversación» (4 tests `skip`, nunca implementado) | **Implementado**: `conversationId`, `messageId` estables, `inReplyToMessageId`, índice acotado | Completado (§11.1) |
| Distribución por URL de git | Paquete npm estándar con CI offline | Reemplazado (§11.7) |

## Funcionalidades del proyecto anterior sin portar (y su ubicación alternativa)

- **Anthropic/Gemini adapters** → el host puede implementarlos con la interfaz
  interna de proveedor; el núcleo trae Ollama y OpenAI-compatible (§7).
- **STT/TTS genéricos con registros** → ahora integraciones concretas
  inyectables (`tools/speech/*`); el patrón de registro era acoplamiento extra.
- **Render de PDF/imágenes** (`loadDefaultRenderer`) → responsabilidad del host;
  la biblioteca produce artefactos, no los renderiza (§3).
- **TUI** → nunca estuvo en el paquete (el README anterior la documentaba sin
  existir, H16); es responsabilidad de la app consumidora.
- **Modo texto para tools** (`toolCallFallback`) → la v2 lo permite solo opt-in
  del host con delimitador estricto; **no implementado en 0.9.0** (los modelos
  sin tool calling deben cubrirse eligiendo modelos con soporte o degradación
  explícita del host). Pendiente priorizado bajo.

## Guía de migración para consumidores del paquete anterior

1. `askAgent({provider, messages, tools: {web_search: true}})` →
   `createAgent({provider, tools:[createWebSearchTool()]})` +
   `session.send({text})`; lee `result.content` en vez de `result.text`.
2. `tools: {web_search: true}` (flags) → instancias de tool: el host decide
   qué registrar y con qué reglas de permiso.
3. `result.media.warnings` → `result.warnings` (códigos estables).
4. Config global (`config.js`) → opciones explícitas por agente/sesión.
5. `MemoryStore` → el historial acotado del núcleo + `exportState()`; memoria
   persistente externa como antes, ahora sin embeddings embebidos.
