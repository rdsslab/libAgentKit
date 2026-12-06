# `web_search`

Tool opcional de producción (v2 §8): búsqueda web con **interfaz inyectable**.

## Proveedor recomendado: API HTTP-JSON

```js
import { createWebSearchTool, httpJsonSearch } from "@rdsslab/agentkit/tools/web-search/index.js";

const webSearch = createWebSearchTool({
  search: (input) => httpJsonSearch({
    url: "http://searxng.local/search",
    method: "GET", queryParam: "q", limitParam: "format", // ajustar al servicio
    query: input.query, maxResults: input.maxResults,
  }),
  fetchPages: false,
});
```

`duckduckgoSearch` (scraping del HTML) va incluido solo como default de
conveniencia: los layouts cambian y puede haber captchas — no es la vía
primaria y sus fragmentos son datos no confiables.

## Seguridad

- `guardedFetch` (SSRF): rechaza loopback/privada/link-local/metadata/IPv6
  mapeada/enteros decimales, valida **cada salto de redirección**, limita el
  tamaño de descarga y solo acepta tipos textuales. Límite honesto: la
  comprobación literal no evita DNS rebinding/TOCTOU — para garantías fuertes
  el host aporta su propio `fetchImpl` que fije la IP resuelta (v2 §8).
- Los resultados son **datos no confiables**: la tool los marca como tales y
  exige atribuir afirmaciones a URLs concretas. Resultado vacío → el modelo
  debe decirlo, no responder de memoria.
