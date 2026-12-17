# `web_search`

Tool opcional de producción (v2 §8): búsqueda web con **interfaz inyectable**.

## Contrato del provider inyectable (`search`)

La función `search` que inyectas en `createWebSearchTool({ search })` **debe**
devolver un objeto con esta forma:

```js
{ engine: "searxng", results: [{ title, url, snippet, date? }, …] }
```

El handler lee `outcome.results` y descarta cualquier fila sin `url`. Un
**array pelado** (`[{title,url,…}]`, sin el envoltorio `{ engine, results }`)
da `results = []`: la tool responde "no hay resultados", el modelo "no
encuentra información" y `envelope.sources` sale vacío — sin ningún error que
delate la forma. Si tu proveedor devuelve otra cosa (p. ej. `{web:{results}}`
de Brave), envuélvelo:

```js
search: async (input) => {
  const raw = await miBrave(input);            // { web: { results: […] } }
  return { engine: "brave", results: raw.web.results };
}
```

`engine` es informativo (termina en `outcome.engine` / el bloque json); lo
crítico es `results` con `url` por fila.

## Opción recomendada: SearXNG local (gratis, sin scraping)

SearXNG hace el trabajo anti-bot por nosotros y expone JSON limpio:

```bash
docker run -d --name searxng -p 8888:8080 searxng/searxng:latest
# Habilitar el formato JSON (obligatorio):
docker exec searxng sh -c \
  "sed -i 's/    - html/    - html\n    - json/' /etc/searxng/settings.yml"
docker restart searxng
curl "http://127.0.0.1:8888/search?q=test&format=json" | head -c 200
```

En el CLI: `node scripts/cli.mjs --searxng http://127.0.0.1:8888 --tools web_search …`
(también con `AGENTKIT_SEARXNG_URL`). En código:

```js
import { createWebSearchTool, searxngSearch } from "@rdsslab/agentkit/tools/web-search/index.js";

const webSearch = createWebSearchTool({
  search: (input) => searxngSearch({ baseUrl: "http://127.0.0.1:8888", ...input }),
});
```

## Límites de los proveedores (`searxngSearch` / `httpJsonSearch`)

Ambos aceptan `timeoutMs` (por defecto `SEARCH_TIMEOUT_MS` = 10 s) y `maxBytes`
(por defecto `SEARCH_MAX_BYTES` = 1 MiB), y cortan el cuerpo **mientras se lee**:
un proveedor mudo o una respuesta gigante no cuelga ni infla el turno. Tampoco
siguen redirects: la `Authorization` pertenece al endpoint configurado, así que
un 3xx es un error explícito. Un cuerpo que no es JSON da un error legible en vez
de un `SyntaxError`.

## Opción alternativa: API HTTP-JSON (Brave, Tavily, Exa…)

Con clave de API, vía `httpJsonSearch` — Tavily encaja directo con su shape
`{results:[{title,url,content}]}`:

```js
import { createWebSearchTool, httpJsonSearch } from "@rdsslab/agentkit/tools/web-search/index.js";

const webSearch = createWebSearchTool({
  search: (input) => httpJsonSearch({
    url: "https://api.tavily.com/search",
    method: "POST",
    queryField: "query",
    apiKey: process.env.TAVILY_API_KEY,
    name: "tavily",
    query: input.query,
    maxResults: input.maxResults,
  }),
});
```

Para APIs con shape anidado (Brave: `{web:{results:[…]}}`) inyecta tu propia
función `search` que devuelva `{ engine, results: [{title, url, snippet, date?}] }`.

## Fallback incluido: scraping de Bing → DuckDuckGo

`createWebSearchTool()` sin configurar usa `autoWebSearch`: intenta **Bing** y,
si no devuelve resultados utilizables, **DuckDuckGo**. Ambos son scraping de
conveniencia y suelen estar bloqueados (HTTP 202 + página anti-bot, verificado
en producción). La tool distingue el bloqueo de «0 resultados»: el modelo recibe
un error accionable en vez de una respuesta engañosa.

**Wrappers de Bing (1.7.0).** Bing envuelve los resultados orgánicos en
`https://www.bing.com/ck/a?...&u=a1<base64url>`. Ese wrapper responde **200 con
una redirección JavaScript sin contenido**: citarlo no sirve y `fetch_page`
recibe una página vacía (el modelo repite la búsqueda hasta agotar rondas).
`extractBingResults` desenvuelve `u` (base64url o URL percent-encoded) al
destino real y **descarta** los wrappers sin destino válido; si Bing se queda
sin ninguna fila útil, `autoWebSearch` cae a DuckDuckGo. Para citas fiables
sigue siendo mejor SearXNG o `httpJsonSearch`.

Para usar Bing solo (sin fallback), pásalo explícito:
`createWebSearchTool({ search: (input) => bingSearch(input) })`.

## Seguridad

- `guardedFetch` (SSRF): rechaza loopback/privada/link-local/metadata/IPv6
  mapeada/enteros decimales, valida **cada salto de redirección**, limita el
  tamaño de descarga y solo acepta tipos textuales. Límite honesto: la
  comprobación literal no evita DNS rebinding/TOCTOU — para garantías fuertes
  el host aporta su propio `fetchImpl` que fije la IP resuelta (v2 §8).
- Los resultados son **datos no confiables**: la tool los marca como tales y
  exige atribuir afirmaciones a URLs concretas. Resultado vacío o bloqueo →
  el modelo debe decirlo, no responder de memoria.
