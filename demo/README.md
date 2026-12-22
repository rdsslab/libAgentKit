# Demos de libAgentKit

Ejemplos de uso, ordenados del más simple al más complejo. Cada script es
independiente: `node demo/demo-XX-*.mjs`.

Y cuatro que no necesitan nada instalado (llevan un proveedor de guion propio / no llaman modelo),
para ver el flujo completo sin levantar un modelo:

```bash
node demo/demo-07-eventos-chat.mjs   # eventos con identidad (bot multi-chat)
node demo/demo-08-ask-user.mjs       # preguntar al usuario a mitad de turno
node demo/demo-09-compaction.mjs     # aviso de inicio/fin de compactación
node demo/demo-10-batteries.mjs      # fábrica de tools "baterías incluidas"
node demo/demo-11-mcp.mjs            # tools MCP remotas (DeepWiki) y locales (OpenFusionAPI)
node demo/demo-12-formularios.mjs    # formularios estructurados v2 (answers + re-emisión)
```

`demo-07`, `demo-08`, `demo-09` y `demo-12` también aceptan
`OLLAMA_URL`/`AGENTKIT_MODEL` para correr contra un modelo real; sin esas variables
usan el guion. `demo-10` no necesita modelo. `demo-11` necesita red para DeepWiki
(y OpenFusionAPI en `:3000` para el local); `MCP_DEMO_WITH_MODEL=1` añade el turno
completo del agente (requiere Ollama).

### Demo E2E contra Ollama (recomendado para probar los formularios v2)

```bash
ollama serve
ollama pull qwen2.5:3b-instruct          # modelo verificado; lo instala el humano
node demo/demo-13-formularios-ollama.mjs
DEMO_FORM_INVALID=1 node demo/demo-13-formularios-ollama.mjs   # + re-emisión
```

Sin proveedor de guion: comprueba que Ollama responde, el modelo llama a una
tool del host, la tool emite el bloque v2 con `ctx.askUser({ questions })`, el
host reanuda con `send({ answers })` y el modelo devuelve la cotización.
`AGENTKIT_MODEL` y `OLLAMA_URL` permiten cambiar modelo y puerto. Con
`AGENTKIT_E2E_OLLAMA=1 npm test` se ejecuta además el smoke test E2E (se omite
por defecto porque necesita modelo y CPU).

## Requisitos

- **Node ≥ 20.11** (lo que declara `engines`; no hace falta 22).
- **Ollama** con el modelo que uses: `ollama serve` y `ollama pull qwen3.5:0.8b`.
- Para `demo-04`: **SearXNG** con el formato `json` habilitado.

## Configuración por entorno (sin editar ficheros)

| Variable | Default | Para qué |
|---|---|---|
| `OLLAMA_URL` | `http://127.0.0.1:11434` | Apuntar a otro Ollama (o a un Ollama falso de pruebas) |
| `AGENTKIT_MODEL` | `qwen3.5:0.8b` | Modelo a usar |
| `AGENTKIT_SEARXNG_URL` | `http://127.0.0.1:8888` | Solo `demo-04` |

```bash
OLLAMA_URL=http://127.0.0.1:11500 AGENTKIT_MODEL=demo:3b node demo/demo-01-basic.mjs
```

## Qué muestra cada uno

| Demo | Qué muestra |
|------|-------------|
| `demo-01-basic.mjs` | Conversación simple con un modelo (sin tools). |
| `demo-02-tools.mjs` | Uso de la tool `calculator` para aritmética exacta. |
| `demo-03-session.mjs` | Sesión con historial, envelope v2 (`scopeId`, `inReplyTo`), exportación/importación de estado. |
| `demo-04-web.mjs` | Búsqueda web con SearXNG (`web_search` + `fetch_page`). |
| `demo-05-complete.mjs` | Ejemplo completo: varias tools, límites de sesión, `onEvent`, artefactos en disco. |
| `demo-06-runtime.mjs` | `createRuntime`: un agent por conversación (`createAgentFor`), idempotencia por `messageId`, `quoted`, store en disco. |
| `demo-07-eventos-chat.mjs` | **Eventos con identidad**: `tool.started`/`tool.finished` para abrir y cerrar el "consultando…" en el chat correcto (`scopeId`+`sessionId`+`messageId`). Sin dependencias. |
| `demo-08-ask-user.mjs` | **Aclaraciones**: el turno se pausa (`needs_input`), se reanuda con `replyToMessageId`, y una pregunta sin responder caduca con `QUESTION_EXPIRED`. Sin dependencias. |
| `demo-09-compaction.mjs` | **Compactación avisada**: `compaction.started`/`compaction.finished` llegan al host con `scopeId`+`messageId` y con `before`/`after`/`dropped`/`summaryChars`, para abrir y cerrar el "resumiendo…" en el chat correcto. Incluye la compactación manual (sin `messageId`). Sin dependencias. |
| `demo-10-batteries.mjs` | **Fábrica de tools/runtime**: `createBatteriesTools`/`createBatteriesAgent`/`createBatteriesRuntime` registran las tools estándar; las que requieren config (run_command, speak, transcribe_audio) quedan desactivadas si no se parametrizan. Sin dependencias. |
| `demo-11-mcp.mjs` | **Servidores MCP**: descubre y llama tools de un servidor MCP remoto (DeepWiki, Streamable HTTP) y local (gateway MCP de OpenFusionAPI en `:3000`). `MCP_DEMO_WITH_MODEL=1` añade un turno completo del agente; `MCP_DEMO_MAXTOOLS=5` acota el menú del modelo. |
| `demo-12-formularios.mjs` | **Formularios v2** (issue #31): bloque `question` auto-descriptivo (`formVersion: 2`, `fields[]` con ids), respuesta con `send({ answers })` y re-emisión acotada ante datos inválidos (`FORM_FIELD_INVALID`, nuevo `questionId`, sin commit). Sin dependencias. |
| `demo-13-formularios-ollama.mjs` | **El mismo flujo E2E contra Ollama real**: tool del host con `ctx.askUser({ questions })`, reanudación con `answers`, respuesta final del modelo y ruta de re-emisión opcional (`DEMO_FORM_INVALID=1`). Requiere `ollama serve` + modelo; verificado con `qwen2.5:3b-instruct`. |
| `demo-14-formularios-openai-compat.mjs` | **El mismo flujo E2E por proveedor OpenAI-compatible** (`/v1/chat/completions`): OpenRouter, NVIDIA NIM, OpenAI u Ollama `/v1`. Configura `OPENAI_BASE_URL`, `OPENAI_API_KEY`, `AGENTKIT_MODEL`. |
| `demo-15-orquestador.mjs` | **Maestro orquestador + agentes delegados (composición manual)**: el maestro llama una tool (`delegar_especialista`, `createDelegateTool`) que ejecuta otro AgentSession (otro modelo/provider). Scripted por defecto; `--real` usa Ollama (`ORCH_MODEL`/`WORKER_MODEL`). |
| `demo-16-orquestador-oficial.mjs` | **Orquestación con `createOrchestrator`**: una tool `delegate_<worker>` por trabajador, eventos `delegate.started/finished` (solo metadatos) y conclusión integrada. Scripted por defecto; `--real` usa Ollama. Ver `docs/ORQUESTACION.md`. |

## Las cuatro ideas que hay que llevarse

1. **`scopeId` es la conversación.** Todo lo que el host necesita aislar (un chat
   de Telegram, un hilo de Slack, un usuario del bot) es un `scopeId`. Con
   `createRuntime` el aislamiento, la cola y el estado persistido van por ahí.
2. **Los eventos llevan identidad.** Cada evento de `hooks.onEvent` trae
   `scopeId`, `sessionId` y `messageId`: con eso el adaptador sabe en qué chat
   pintar el indicador, sin mantener un mapa paralelo.
3. **`tool.started` / `tool.finished` son el par de UX de las tools.** `tool.requested` es el
   modelo pidiendo (puede acabar rechazado, y entonces no hay `started`);
   `tool.executed` sigue emitiéndose como alias histórico de `finished`.
4. **La compactación también avisa.** `compaction.started` (`{reason, before,
   beforeTokens}`) y `compaction.finished` (`{reason, before, after, dropped,
   summaryChars, truncated}`) son el par para el aviso de "resumiendo la
   conversación". Disparadores: `auto:compactAtMessages`,
   `auto:compactAtTokens`, `auto:maxHistoryMessages`, `manual` y
   `provider-switch`. La manual no trae `messageId` porque no hay turno.
5. **`needs_input` no es un error.** Es un turno en pausa esperando al usuario;
   se reanuda respondiendo al `questionId` del bloque o al `messageId` del
   envelope. Cualquier tool puede preguntar con `ctx.askUser({ text, options })`
   o, desde 1.24.0, con `ctx.askUser({ questions })` para un formulario v2
   (`askUserForm: true` en el `ask_user` integrado). La respuesta estructurada
   va en `send({ answers })` con los ids de `fields[]`/`options[]` (ver `demo-12`
   sin modelo y `demo-13` contra Ollama real).

> Consejo: en un host modesto usa `qwen3.5:0.8b` para iterar rápido y no cargues
> dos modelos a la vez en Ollama (`ollama stop <modelo>` antes de cambiar).
