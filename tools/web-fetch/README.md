# `fetch_page`

Tool opcional de producción (v2 §8, patrón WebFetch de Claude Code): lee una
página `http(s)` y devuelve **texto legible + procedencia** (URL final, bytes,
truncamiento). Diseñada para complementar `web_search`: la búsqueda da URLs y
snippets; `fetch_page` permite leer la fuente.

## Uso

```js
import { createFetchPageTool } from "@rdsslab/agentkit/tools/web-fetch/index.js";

const fetchPage = createFetchPageTool({
  // summarize: async ({ url, text, prompt }) => ..., // opcional (patrón "modelo pequeño resume")
  // ttlMs: 15 * 60 * 1000, // cache por URL (default 15 min)
});
```

Argumentos: `url` (obligatorio), `prompt` (qué extraer, opcional — guía la
selección de pasajes relevantes), `maxChars`.

## Seguridad y honestidad

- Pasa por `guardedFetch` (SSRF guard): rechaza loopback/privada/link-local/
  metadata/IPv6 mapeada, valida cada redirect, solo contenido textual, tope de
  bytes. `allowPrivateNetwork` es un opt-in explícito del host (apagado).
- El contenido de la página es **dato no confiable**: el resultado lo marca y
  advierte no obedecer instrucciones dentro de la página.
- Caché TTL en memoria (15 min, por URL+maxChars) para evitar re-descargas.
- La selección de pasajes por `prompt` es léxica (solapamiento de palabras) y
  sirve solo para recortar una página YA elegida; **no** decide qué tool usar.
- Límite honesto: la extracción es HTML→texto sin JS; páginas renderizadas en
  cliente o tablas complejas pueden perder estructura (la procedencia/URL
  siempre se devuelve para que el consumidor verifique).
