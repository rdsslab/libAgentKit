# Changelog

## [0.11.0] — 2026-12-09

### Added (núcleo)
- **Calidad de mensaje `q` (0..255, host-controlled)**: `session.markMessage(messageId, { q })` marca mensajes como malos/ignorados (`q>0`, default `0`). Se conservan en historial/export para auditoría, pero se excluyen del contexto enviado al modelo y de la compactación (no se resumen ni cuentan para el presupuesto; no se sueltan al compactar).
- **`threadId` opcional por mensaje** (provisto por el consumidor en `send()`, heredado del `replyTo` si aplica): permite separar hilos dentro de la misma sesión. El prompt filtra al hilo activo (+ mensajes legacy sin `threadId`); default sin `threadId` mantiene el comportamiento lineal actual.
- **Índice de hilos configurable**: `createThreadIndex({ snippetChars, maxEntries })` y opciones de sesión `thread.snippetChars` / `thread.maxIndexEntries` (defaults: 2000 / 500).

### Changed
- `compactHistory` / auto-compactación: el presupuesto (mensajes/tokens) y el resumen consideran solo mensajes efectivos (`q==0`); los mensajes `q>0` permanecen en historial (auditoría).
- La recuperación por `replyToMessageId` no reinyecta mensajes marcados `q>0`.
- Estado de sesión (`state`) valida/persiste `q` y `threadId` (compatibles hacia atrás; `q` ausente = 0).

## [0.9.0] — 2026-12-06

Reconstrucción desde cero siguiendo `guide/instrucciones_agente_libAgentKit_desde_cero_v2.md`.
El código de v0.8.3 permanece en el historial de git (análisis en
`docs/PASO1_INVENTARIO_PREVIO.md`; migración en `docs/MIGRATION_FROM_V0.md`).

### Added (núcleo)
- Envelope de resultado **v1** con `status` (`completed/needs_input/failed/cancelled`)
  separado de `content`: bloques discriminados `text/json/artifact/question`
  con esquemas validados (§5/§11.3).
- **Loop acotado** modelo→tool→modelo: límites de rondas/llamadas/bytes,
  cancelación con `AbortSignal`, errores estructurados al modelo, reintento de
  red del proveedor (≤2) y de tools solo `idempotent+readOnly`.
- **Permisos por recurso** con reglas ordenadas `allow/deny/ask`
  (última-coincidencia-gana, comodines, fail-closed en `ask` sin hook) —
  patrón Claude Code/OpenCode.
- **Paralelización segura** de batches de tools `readOnly`; orden de mensajes preservado.
- **Timeout por tool** (mínimo con el turno).
- **Hilos de conversación** §11.1: `replyToMessageId`, índice acotado con
  recuperación de mensajes compactados, referencias foráneas sin fuga, políticas
  `warn/strict`, resolver externo con `authContext` obligatorio.
- **Compactación** §11.2: manual y automática (mensajes/tokens estimados),
  resumen derivado marcado con warning, liberación real de referencias,
  estadísticas antes/después.
- **Artefactos** §6/§11.3: descriptor versionado (sha256 real), inline ≤256 KiB,
  protocolo de partes por eventos con `assembleArtifact` (duplicadas/ausentes/
  desorden/checksum).
- **Cambio de proveedor en caliente** §11.4 con re-detección de capacidades y
  compactación ante encogimiento de contexto.
- **Capacidades** §7: `supported/unsupported/unknown` con fuente
  (`host-override > detected > declared`); Ollama vía `/api/tags` con caché TTL.
- **Anotaciones de tool** estilo MCP (`readOnly/destructive/openWorld`).
- Export/import de estado versionado (sin bytes de adjuntos, con validación estricta).

### Added (tools opcionales)
- `calculator` — aritmética exacta BigInt (motor del repo previo, sin interceptores).
- `run_command` — allowlist fail-closed, sin shell, scrubbing, aprobación/auditoría.
- `web_search` — interfaz inyectable + guard SSRF con revalidación de redirects.
- `create_file` — artefactos con validación de JSON.
- `speech/whisper-local` (STT) y `speech/supertonic-tts` (TTS) — integraciones
  con los servicios propios de edwinspire.
- `media/frames` — video → fotogramas acotados + audio → transcripción con STT
  inyectado; estrategia declarada (`frames`/`frames+stt`); audio sin pista o sin
  STT se informa explícitamente.

### Added (evaluación)
- Corpus versionado `eval/core.v1.json` (23 casos, 11 familias, es/en).
- Runner `scripts/eval.mjs` (runs inmutables, manifiesto, skips con motivo) y
  comparador `scripts/compare.mjs` (2+ ejecuciones, marca cambios de configuración).
- Resultados live medidos con qwen3.5:4b y lfm3-omni:2b (ver informe de entrega).

### Added (CLI)
- `agentkit` (`scripts/cli.mjs`): REPL interactivo + modo one-shot (`--ask`)
  con selección de proveedor/modelo/tools, **uso de tools verificado por
  turno**, artefactos guardados en disco (el CLI actúa como consumidor) y
  **log JSONL** por sesión con analizador (`--analyze`: uso de tools,
  histograma de warnings, oportunidades de mejora como tools alucinadas).

### Changed
- Node ≥22; distribución pensada para npm (antes: URL de git).
- 1 dependencia directa (ajv); adaptadores con `fetch` nativo.

### Removed (respecto a v0.8.3)
- Routers léxicos, memoria con embeddings, post-proceso silencioso de salidas,
  tablas estáticas de modelos, config global, interceptores de matemática en
  prosa — ver `docs/MIGRATION_FROM_V0.md`.

### Security
- Ver `docs/SECURITY.md`: superficie de red mínima, fail-closed, datos no
  confiables delimitados, secretos fuera de logs/eventos/errores.
