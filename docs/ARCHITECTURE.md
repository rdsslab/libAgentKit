# Arquitectura

> Complemento normativo de `docs/PASO2_CONTRATOS_LOOP.md` (contratos) y
> `docs/PASO1_INVENTARIO_PREVIO.md` (de dónde viene cada idea).

## Mapa de módulos y regla de dependencias

```
src/                      NÚCLEO — sin dependencias salvo ajv
  contracts/              errores estables, envelope v1, eventos metadata-only
  core/                   ids, límites, tools (ajv+permisos), loop, sesión,
                          ask_user, artefactos, adjuntos, hilos, compactación, estado
  providers/              ollama.js · openai-compat.js (fetch nativo) · capacidades+caché ·
                          model-profile.js (perfil por tamaño: opciones + límites alineados)

tools/                    OPCIONALES DE PRODUCCIÓN — una carpeta por tool
  calculator/  run-command/  web-search/  create-file/
  speech/whisper-local/   speech/supertonic-tts/
  media/frames/           video → fotogramas + audio → transcripción (STT inyectado)
  mcp/                    puente MCP (SDK oficial): servidores MCP remotos
                          (Streamable HTTP) o locales (stdio) → tools nativas;
                          única tool con dependencia npm (allowlist en el test)

eval/ + scripts/          corpus versionado, evaluadores, runner, comparador
compose/                  baterías-runtime: fábrica de runtime con tools estándar
                          (entry point único del dominio «baterías»; re-exporta
                          las fábricas de tools/batteries.js — el alias de
                          compatibilidad solo puede vivir aquí: tools/ no puede
                          importar src/)
tests/                    363 pruebas offline (node:test)
examples/                 (reservado; demos mínimas de documentación)
```

**Regla verificada en cada `npm test`** (`tests/architecture.test.js`):
`src/` nunca importa de `tools/`, `eval/` ni `examples/`; las tools solo
importan el núcleo (y `node:*`), nunca otras tools. Las integraciones entre
opcionales se hacen **por inyección del host** (p. ej. el transcriber de
whisper se inyecta en el adaptador de frames).

## El bucle de un turno

```text
session.send(input, signal)
  │ validar entrada → resolver hilo → adjuntos (gating por capacidades)
  │ auto-compactación → armar mensajes (system + resumen derivado + hilos + historial)
  ▼
╔══ bucle acotado (round ≤ maxToolRounds) ═══════════════════════════╗
║ provider.chat(messages, tools, signal)                            ║
║   ├─ error de red → reintento (≤ providerRetries, D-09)           ║
║   ├─ texto sin toolCalls → fin                                    ║
║   └─ toolCalls[] → Fase A (resolución secuencial y determinista): ║
║        identidad → allowedTools → REGLAS DE PERMISO (última       ║
║        coincidencia gana; ask → hook del host) → esquema ajv      ║
║      Fase B (ejecución): en PARALELO si todas son readOnly        ║
║        (Promise.allSettled), si no secuencial; timeout por tool;  ║
║        un reintento solo para idempotent+readOnly; ask_user       ║
║        termina el turno como needs_input                          ║
╚═══════════════════════════════════════════════════════════════════╝
  │ construir envelope v1 UNA vez → confirmar en historial → devolver
```

## Flujo multimedia (opcional)

```text
voz:    host → whisper-local transcribe() → texto como contexto marcado
TTS:    modelo llama speak → bytes de audio → ARTIFACTO (el host entrega)
video:  host → frames adapter → fotogramas (timestamps) + audio →
        transcriber inyectado → adjuntos de imagen + contexto con
        estrategia (frames | frames+stt) y limitaciones declaradas
```

## Proveedores

- Ambos adaptadores usan `fetch` nativo, **no streaming** por ahora
  (documentado como pendiente; §7 lo condiciona).
- Un solo knob de timeout que GOBIERNA (lección H17 del repo previo: dos knobs
  causaban generaciones zombis): `limits.timeoutMs` acota el turno completo y
  `limits.providerTimeoutMs` (por llamada) lo sigue salvo que el host lo fije
  explícito como techo interno — `resolveLimits` lo clampa si lo excede. Los
  perfiles por modelo (`suggestLimits`) derivan ambos alineados.
- Capacidades: `/api/tags` + `/api/show` para Ollama con caché TTL 60 s e
  invalidación en `setProvider`; OpenAI-compatible → `unknown` salvo
  declaración del host. `unknown` nunca se trata como soporte.
- El contexto que SIRVE de verdad: `/api/show` da el máximo del modelo, pero
  Ollama reutiliza la instancia cargada aunque el request pida más `num_ctx`
  (reproducido en producción: host envenenado a 4096 hasta descargar el
  modelo). `loadedContext()` (`GET /api/ps`) expone lo servido,
  `ensureContext(numCtx)` descarga vía `keep_alive: 0` cuando conviene, y el
  400 de contexto mapea a `PROVIDER_CONTEXT_OVERFLOW` con los tokens de cada
  lado en `details`.

## Números medidos (2026-12-06)

| Concepto | Valor |
|---|---|
| Núcleo (`src/`) | 2.530 líneas, 1 dependencia directa (ajv) |
| Tools opcionales | 1.903 líneas, 0 dependencias nuevas |
| Evaluación + scripts | 1.159 líneas |
| Pruebas | 123 offline (~2 s) + live opt-in |
| `node_modules` instalado | 3,1 MB (frente a 24–72 MB de frameworks evaluados) |
