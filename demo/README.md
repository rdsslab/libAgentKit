# Demos de libAgentKit

Ejemplos de uso, ordenados del más simple al más complejo. Cada script es
independiente: `node demo/demo-XX-*.mjs`.

Y dos que no necesitan nada instalado (llevan un proveedor de guion propio), para
ver el flujo completo sin levantar un modelo:

```bash
node demo/demo-07-eventos-chat.mjs   # eventos con identidad (bot multi-chat)
node demo/demo-08-ask-user.mjs       # preguntar al usuario a mitad de turno
```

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

## Las cuatro ideas que hay que llevarse

1. **`scopeId` es la conversación.** Todo lo que el host necesita aislar (un chat
   de Telegram, un hilo de Slack, un usuario del bot) es un `scopeId`. Con
   `createRuntime` el aislamiento, la cola y el estado persistido van por ahí.
2. **Los eventos llevan identidad.** Cada evento de `hooks.onEvent` trae
   `scopeId`, `sessionId` y `messageId`: con eso el adaptador sabe en qué chat
   pintar el indicador, sin mantener un mapa paralelo.
3. **`tool.started` / `tool.finished` son el par de UX.** `tool.requested` es el
   modelo pidiendo (puede acabar rechazado, y entonces no hay `started`);
   `tool.executed` sigue emitiéndose como alias histórico de `finished`.
4. **`needs_input` no es un error.** Es un turno en pausa esperando al usuario;
   se reanuda respondiendo al `questionId` del bloque o al `messageId` del
   envelope. Cualquier tool puede preguntar con `ctx.askUser({ text, options })`.

> Consejo: en un host modesto usa `qwen3.5:0.8b` para iterar rápido y no cargues
> dos modelos a la vez en Ollama (`ollama stop <modelo>` antes de cambiar).
