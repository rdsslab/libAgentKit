# Demos de libAgentKit

Ejemplos de uso de la biblioteca, ordenados del más simple al más complejo.
Cada script es independiente y puede ejecutarse con `node demo/demo-XX-*.mjs`.

Requisitos: Node.js ≥ 22 y Ollama local en `http://127.0.0.1:11434`.

| Demo | Qué muestra |
|------|-------------|
| `demo-01-basic.mjs` | Conversación simple con un modelo (sin tools). |
| `demo-02-tools.mjs` | Uso de la tool `calculator` para aritmética exacta. |
| `demo-03-session.mjs` | Sesión con historial, envelope v2 (`scopeId`, `inReplyTo`), exportación/importación de estado. |
| `demo-04-web.mjs` | Búsqueda web con SearXNG (`web_search` + `fetch_page`). |
| `demo-05-complete.mjs` | Ejemplo completo: múltiples tools, límites de sesión, eventos (`onEvent`). |
| `demo-06-runtime.mjs` | **1.0**: `createRuntime` — un agent por conversación (`createAgentFor`), idempotencia por `messageId`, `quoted`, store en disco (`createFileStore`). |

Ejecutar:
```bash
node demo/demo-01-basic.mjs
node demo/demo-02-tools.mjs
# ...
```

> Consejo: en este host (i3, 7,5 GB RAM, sin GPU) usa `qwen3.5:0.8b` para iterar rápido
> y no cargues dos modelos a la vez en Ollama (`ollama stop <modelo>` antes de cambiar).
