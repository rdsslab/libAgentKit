# Mejoras del harness — estado canónico

> Este documento reemplaza las conclusiones de los runners antiguos. Las secciones
> 1–11 son el histórico de las rondas anteriores (core v0.4.0, `67570fd`,
> 2026-11-20, Node v24.21.0; en su momento 42/42 → 78/78 tests).
> **Estado actual (2026-11-29):** core v0.5.0, commit base `1f4ca57`, Node v24.21.0;
> `npm test`: **215/215 pasan**. La sección 12 documenta la ronda del roadmap y sus
> resultados E2E comparativos, publicados en la release v0.5.0.

## 1. Correcciones aplicadas

| Área | Antes | Ahora |
|---|---|---|
| `src/utils/response-cleaner.js` | Regex global con fuga de `lastIndex`; extraer código borraba markdown de chat | Sin estado entre llamadas, alias de lenguaje, `extractCodeBlocks()`, chat conservado |
| `src/agent.js` | `provider.system` / `provider.systemPrompt` ignorados | Se convierten en mensaje `system`, junto con `system` de nivel superior (deduplicado) |
| `src/agent.js` | Post-procesamiento destructivo por defecto | `responseProcessing` / `postProcess` opt-in; detección de rechazo y contenido mínimo separados |
| `src/agent.js` | `autoCompact` no conectado a la llamada | Compacta el historial **antes** del proveedor y expone `result.compaction` |
| `src/ia.js` | `top_k`, `repeat_penalty`, `options.num_ctx` enviados a `/v1/chat/completions` (rechazados por Ollama) | Parámetros universales por defecto; nativos solo con `sendNativeProviderParams` / `nativeProviderParams: true` |
| `src/ia.js` | Reintento con temperatura `0` la cambiaba a `0.1` y descartaba tool calls | `temperature: 0` se conserva; el reintento mantiene `tool_calls` |
| `src/utils/harness-improvements.js` | Reintentos con mensajes `tool` inválidos, import sobrante | Historial limpio (`system`/`user`), temperatura de reintento correcta, validación sintáctica y caché opcionales |
| `src/config/presets.js` | `getModelConfig()` devolvía un objeto que los runners pasaban entero como `provider` | Sigue devolviendo configuración plana por compatibilidad, con `system` dentro; los runners canónicos la consumen bien |

## 2. Utilidades nuevas (fuera del core del proveedor)

- `src/utils/syntax-validator.js`: `node --check` para JS y `ast.parse` para Python
  (con test omitido automáticamente si no hay `python3`).
- `src/utils/response-cache.js`: caché LRU con TTL y `createCacheKey()`.
- `src/utils/adaptive-timeout.js`: `suggestTimeoutMs()` y `TimeoutPolicy` con muestras reales.
- `src/utils/model-registry.js`: recomendaciones informativas por tarea/entorno.
- Exportaciones públicas añadidas en `src/index.js`.

`num_ctx` se mantiene como límite para métricas/compactación. Para cambiar
realmente la ventana de contexto en Ollama hay que usar Modelfile o la API
nativa `/api/generate`; el endpoint OpenAI-compatible lo ignora.

## 3. Resultados E2E canónicos

### Local vs remoto (P01–P06)

| Modelo / entorno | P01 | P02 | P03 | P04 | P05 | P06 |
|---|---|---|---|---|---|---|
| `lfm3-omni:2b` local | ✓ 5.253 ms | ip ✓ 12.194 ms / web ✓ 13.944 ms | ✓ recuerda nombre, clínica y servicios | compact 93→6 msgs, recuerda dato | 75 | 83 (HTML 91, CSS 75, JS 83) |
| `lfm3-omni:latest` remoto | ✓ 7.733 ms, 5.58 tok/s | ip ✓ 21.902 ms / web ✓ 39.117 ms | ✓ recuerda todo | compact 93→6 msgs, recuerda dato | 75 | 51 (HTML 91, CSS 63, JS ausente) |
| `qwen2.5-coder:3b` remoto | ✓ 33.125 ms | — | ✓ recuerda todo | compact 93→6 msgs, recuerda dato | 88 | 30 (solo HTML 91) |
| `qwen2.5:1.5b-instruct` remoto | ✓ 13.561 ms | — | ✓ recuerda todo | compact 93→6 msgs, recuerda dato | 75 | 30 (solo HTML 91) |

P04 fuerza `providerOverrides: { contextLength: 16384 }` para que el umbral del
25 % sea alcanzable y verificable (5900 tokens estimados = 36,01 %). Sin ese
override, la ventana real del modelo no dispara la compactación en una prueba
corta. Los modelos anteriores reportaban «no recuerda nada» porque **no se
enviaba el historial completo** a P03; ya está corregido.

P06 puntúa siempre tres archivos (HTML, CSS, JS). Un bloque ausente cuenta 0:
por eso HTML 91 + CSS 63 sin JS da 51. La puntuación no es solo pass/fail.

### P02: uso real de herramientas

P02 tiene dos subpruebas. La de IP expone un tool local `get_local_ip` calculado
con `os.networkInterfaces()` y exige que la respuesta contenga **la misma IP**
que devolvió el tool. La de web expone `web_search` contra DuckDuckGo real con
`preSearch: false`, y exige tres señales: tool invocado con éxito, results con el
dato y respuesta final fundamentada en ese dato (`Quito`).

| Modelo / entorno | `get_local_ip` | `web_search` | `tool_choice` forzado |
|---|---|---|---|
| `lfm3-omni:2b` local | ✓ 12.194 ms, IP `192.168.100.129` | ✓ 13.944 ms, DuckDuckGo, `Quito` | No hizo falta |
| `lfm3-omni:latest` remoto | ✓ 21.902 ms, IP `192.168.100.129` | ✓ 39.117 ms, DuckDuckGo, `Quito` | No hizo falta |
| `qwen2.5-coder:3b` remoto | ✓ 10.850 ms, IP `192.168.100.129` | ✓ 20.071 ms, DuckDuckGo, `Quito` | No hizo falta |

El runner registra cada ejecución de herramienta (nombre, argumentos, resultado
y `ok`) en `resultados.json`. Si un modelo pequeño ignora el tool, hay un segundo
intento con `toolChoice` forzado; se marca como `toolChoiceForzado: true` para no
confundir «sabe usar tools» con «acepta el empujón del harness». En la primera
ronda de P02 ninguno lo necesitó; `qwen2.5-coder:3b` sí falló la subprueba web
por un argumento mal formado y se corrigió en el core (ver §7).

### Calidad con `enhancedAskAgent` (suite `quality`)

| Modelo | Intentos | Mejoras aplicadas | Puntuación | Sintaxis |
|---|---|---|---|---|
| `lfm3-omni:2b` local | 2 | `system_prompt_code_en`, `fewshot_javascript`, `reintento_descartado_1` | 75 | válida |
| `lfm3-omni:latest` remoto | 2 | `system_prompt_code_en`, `fewshot_javascript`, `reintento_descartado_1` | 75 | válida |
| `qwen2.5-coder:3b` remoto | 1 | `...`, `validacion_ok_p100` | 100 | válida |

### Idioma del system prompt

Ver `IDIOMA_SYSTEM_PROMPT.md`: con `lfm3-omni:2b`, código JS 75/75 y sintaxis
válida en ES (30.841 ms) y EN (4.874 ms); web ES 45 (3 bloques, 69.752 ms) vs
EN 30 (solo HTML, 115.409 ms). Una sola muestra por celda: no generalizar sobre
velocidad.

## 4. Cómo reproducir

```bash
npm test

node tests/e2e/run_canonical.mjs --suite=local
node tests/e2e/run_canonical.mjs --suite=remote --output=RESUMEN_REMOTO.md
node tests/e2e/run_canonical.mjs --suite=tools --output=RESUMEN_CANONICO_TOOLS.md
node tests/e2e/run_canonical.mjs --suite=idioma --output=RESUMEN_IDIOMA_VALIDO.md
node tests/e2e/run_canonical.mjs --suite=quality --output=RESUMEN_CALIDAD_ENHANCED.md
```

Artefactos por suite y modelo en
`tests/e2e/resultados_por_modelo/canonico_<suite>__<entorno>__<modelo>/`
(`resultados.json` + `codigo_js.js`, `codigo_py.py`, `index.html`, `style.css`,
`script.js` según aplique). Resúmenes en `tests/e2e/RESUMEN_*.md`.

## 5. Recomendaciones derivadas

| Tarea | Modelo sugerido | Motivo |
|---|---|---|
| Chat corto remoto | `qwen2.5:1.5b-instruct` | 13,6 s, coherencia correcta |
| Código remoto | `qwen2.5-coder:3b` | Mejor puntuación (88–100) |
| Web / 3 archivos | `lfm3-omni:2b` local | Único que entregó HTML+CSS+JS en la suite local |
| Calidad con reintento | `qwen2.5-coder:3b` | Vote 100 en el primer intento |

Los runners `run_comparativo_*.mjs` y `run_e2e_presets.mjs` están marcados como
**superados**; no usarlos para nuevos reportes.

## 6. Segunda ronda: calidad y robustez del harness

Correcciones adicionales detectadas al auditar el código (solo `src/` y `tests/`):

| Archivo | Problema | Corrección |
|---|---|---|
| `src/utils/response-cleaner.js` | `extractCodeBlock(text, "javascript")` no reconocía bloques ```` ```js ```` y devolvía el primer bloque (HTML) en respuestas multi-archivo | Alias de lenguaje (`js`/`node`/`mjs`, `py`, `htm`) y selección del bloque por idioma antes que por posición |
| `src/utils/response-cleaner.js` | `No puedo creer...` en un comentario se detectaba como rechazo | Se ignoran las líneas de comentario al buscar negativas |
| `src/agent.js` | Varios mensajes `system` (nivel superior, preset e historial) llegaban por separado; algunos chat templates de modelos pequeños responden vacío | Se consolidan en **un único** mensaje `system`, deduplicado |
| `src/utils/system-prompts-en.js` | `taskType` = `js`, `html` o `css` caía al prompt genérico de `chat` | Alias a `code` / `web` |
| `src/utils/task-enhancer.js` | Si el llamador ya traía un mensaje `system`, se descartaban las reglas de tarea y el few-shot | Se añaden al último mensaje `system` sin duplicar |
| `src/utils/harness-improvements.js` | El reintento se aceptaba por ser más largo, sin revalidarlo, y repetía temperatura/seed | Revalidación del reintento, se acepta solo si puntúa igual o mejor, temperatura a la mitad y seed retirada; la contaminación también dispara corrección |
| `src/utils/response-cache.js` | La clave incluía `apiKey` y no distinguía `umbralPuntuacion`, `validarSintaxis`, etc. | Clave sin secretos y con todos los parámetros de calidad |
| `src/utils/output-validator.js` | Constante `HTML_TAGS_REQUIRED` sin uso | Eliminada |

### Utilidad nueva: `generateMultiFile()`

`src/utils/multi-file-generator.js` resuelve el fallo más repetido en P06: en
una sola respuesta, los modelos pequeños entregan el HTML pero omiten CSS y JS.
La utilidad divide la petición en **una llamada por archivo**, cada una con su
propio system prompt y su few-shot, y después reúne los bloques:

```js
import { generateMultiFile, MULTI_FILE_TEMPLATES } from "@rdsslab/agentkit";

const resultado = await generateMultiFile({
  provider: getModelConfig("lfm3-omni:2b", "web", { baseUrl: "http://localhost:11434" }),
  brief: "Landing responsive para una clínica veterinaria",
  files: MULTI_FILE_TEMPLATES.webTriad,
  validators: { css: (texto) => validarCSSSalida(texto) },
});
// resultado.files.html / .css / .js, resultado.missing, resultado.text
```

Prueba real con `lfm3-omni:2b` local: **3/3 archivos** (HTML 1.604 chars,
CSS 1.321, JS 1.251) en ~126 s. Es más lento que una única llamada, pero
convierte un 0 en calidad (bloques ausentes) en tres archivos validables.
`stripWrapperTags()` elimina además los envoltorios `<style>`/`<script>` que
los modelos pequeños añaden aunque se les pida un archivo plano.

Para refrescar los números canónicos con esta revisión hay que volver a ejecutar
las cinco suites de la sección 4 (la nueva `tools` incluye P02).

## 7. Rerun de código: qué cambió y qué no

Se repitieron `quality`, `idioma`, `local` y `remote` con las correcciones de la
segunda ronda. Los JSON anteriores se conservaron con sufijo
`_baseline_pre_rerun` y los resúmenes como `*.baseline.md`.

| Suite / métrica | Antes | Después | Lectura |
|---|---|---|---|
| `quality` · `lfm3-omni:2b` local | 75, 2 intentos, 17.536 ms | 75, 2 intentos, 15.624 ms | Mismo código válido; aparece `reintento_descartado_1` |
| `quality` · `lfm3-omni:latest` remoto | 75, 2 intentos, 28.295 ms | 75, 2 intentos, 21.407 ms | Igual: el reintento malo se descarta en vez de reemplazar al bueno |
| `quality` · `qwen2.5-coder:3b` | 100, 1 intento, 52.690 ms | 100, 1 intento, 42.745 ms | Sin cambio de puntuación (ya estaba en el techo) |
| `idioma` · código ES/EN | 75 / 75, sintaxis válida | 75 / 75, sintaxis válida | Sin cambio; única diferencia, tiempos |
| `idioma` · web ES/EN | 45 / 30 | 45 / 30 | Sin cambio |
| P05 `local` · `lfm3-omni:2b` | 75 | 75 | Sin cambio |
| P06 `local` · `lfm3-omni:2b` | 55 (JS presente pero no puntuado) | **83** (JS 83, sintaxis válida) | Mejora real por bug del harness |
| P05/P06 `remote` | 75/51, 88/30, 75/30 | 75/51, 88/30, 75/30 | Sin cambio |

### Bug de P06 corregido

`extractCodeBlocks()` normaliza ` ```js ` a `language: "javascript"`, pero el
runner canónico guardaba los bloques bajo esa clave y después buscaba
`bloques.js`. Resultado: el bloque JavaScript existía, pero se puntuaba como
ausente. Se añadió `normalizeBlockKey()` en `run_canonical.mjs` y el mismo
modelo pasó de **55 a 83** sin cambiar su respuesta: el JS ya se extrae y su
sintaxis se valida.

### Bug de tools corregido

`qwen2.5-coder:3b` llamó a `web_search` con el argumento mal formado:

```json
{ "query": { "type": "string", "description": "Search query.", "value": "capital de Ecuador" } }
```

El handler veía `[object Object]`, la búsqueda volvía vacía y el modelo
respondía `Quito` de memoria: P02 web fallaba aunque el tool se hubiera
invocado. `normalizeToolArguments()` en `src/ia.js` ahora desenvuelve objetos
que solo contienen `value` + metadatos de schema, y el handler de `web_search`
tiene una segunda línea de defensa. P02 web de `qwen2.5-coder:3b` pasó a ✓ con
`query: "capital de Ecuador"` y resultado de DuckDuckGo. Hay test unitario
nuevo (en ese momento 43/43; la revisión actual tiene 51/51, ver §8).

## 8. Ronda 3: métrica funcional, seguridad, estabilidad y adapter nativo

Se implementaron las cinco áreas pendientes; quedaron incluidas en la release v0.5.0.

| Mejora | Dónde | Resultado |
|---|---|---|
| Validación funcional de código | `tests/utils/code-behavior.js`, integrada en `scoreCode()`, P05, P06 y `quality` | Nueva métrica `funcional`, ejecutada en VM/subprocess con timeout |
| Capabilities fail-closed | `src/policies.js` (`shouldRunPreSearch`), `src/agent.js` | `web:false` o `tools.web_search:false` ya no lanzan pre-search; `{mcp:{enabled:false}}` no conecta servidores |
| `toolChoice` sanitizado | `tests/utils/e2e-helpers.js`, `run_canonical.mjs` | `Get-Local.IP` → `get_local_ip`, igual que `sanitizeToolNamePart()` del core |
| Estabilidad/optimización | `multi-file-generator.js`, `run_canonical.mjs`, `ia.js` | `parallel`/`concurrency` opcionales, `--offline`, comparador de baselines, fix de `webSearchOptions`, sin retry al haber tool calls |
| Adapter nativo | `src/ia.js` (`ollama-native`) | `/api/chat` con `num_ctx`, `top_k`, `repeat_penalty` y `num_predict` reales |

### 8.1 Qué significa ahora «funcional»

Antes un `isValidEmail` que siempre devolviera `true` podía sacar 75–100 si
tenía comentarios y sintaxis válida. Ahora:

- JavaScript se ejecuta en `node:vm` con timeout de 2 s y seis casos
  (válidos, sin `@`, sin punto, vacío, con espacio).
- Python se ejecuta en `python3` con timeout de 5 s contra un archivo real y
  uno inexistente; `input()` queda bloqueado.
- La landing se comprueba por «wiring»: IDs referenciados por el JS que deben
  existir en el HTML, eventos, enlaces a `style.css`/`script.js` y reglas CSS.
- La puntuación antigua (`calidad.puntuacion`) se conserva para comparar con
  baselines; `calidad.funcional` y `funcionalMedia` son columnas nuevas.

Resultados reales de esta ronda (una muestra por celda, no generalizable):

| Suite | Modelo | Calidad | Funcional |
|---|---|---|---|
| `quality` | `lfm3-omni:2b` local | 75 | **100** (6/6 casos) |
| `quality` | `lfm3-omni:latest` remoto | 75 | **100** (6/6) |
| `quality` | `qwen2.5-coder:3b` remoto | 100 | **100** (6/6) |
| P05 local | `lfm3-omni:2b` | 75 | **100** (JS + Python) |
| P06 local | `lfm3-omni:2b` | 83 | **100** (wiring HTML/JS) |

En estos ejemplos el código generado sí hacía lo pedido: la mejora es que el
harness ya puede demostrarlo en vez de asumirlo. El validador vive en `tests/`,
no en el core, y no añade dependencias al proveedor.

### 8.2 Errores del harness corregidos de paso

- **`webSearchOptions` no llegaba a `askAgent`.** El runner pasaba la clave
  `webSearchOptions`, pero `askAgent` lee `webSearch`. Ahora los límites
  (`maxResults`, `timeoutMs`, `maxInjectedContextChars`) se aplican de verdad.
- **Retry desperdiciado con tool calls.** El core reintentaba cuando el texto
  estaba vacío, aunque la respuesta ya contuviera `tool_calls` (el texto suele
  estar vacío por diseño). Ahora no reintenta en ese caso: el test del adapter
  nativo pasó de 4 peticiones a 2.
- **`toolChoice` forzado sin sanitizar.** El fallback de P02 construía el
  nombre crudo; ahora usa el mismo patrón `[^a-z0-9_]+ → _` que el core.

### 8.3 Estabilidad y comparación

- `node tests/e2e/run_canonical.mjs --suite=tools --offline` sustituye
  DuckDuckGo por un fixture con `Quito`, sin red. Los artefactos llevan
  sufijo `__offline` para no sobrescribir los reales. Las tres ejecuciones
  offline de P02 pasaron (local y dos remotos).
- `node tests/e2e/compare_baselines.mjs` compara cada `canonico_*` con su
  `_baseline_pre_rerun`: booleanos que pasan a `false` o bajadas > 5 puntos son
  regresión. Duración es informativa salvo `--check-duration`. Última corrida:
  **8 suites comparadas, 0 regresiones** (`RESUMEN_COMPARACION.md`).
- `generateMultiFile({ parallel: true, concurrency: 3 })` usa un pool acotado;
  el valor por defecto sigue siendo secuencial para no cambiar el comportamiento
  en iGPU/RAM limitada. Test unitario: concurrencia 1 vs 2 verificada.

### 8.4 Adapter `ollama-native`

`provider: "ollama-native"` usa `/api/chat` en lugar de `/v1/chat/completions`:

- `options` incluye `num_ctx` (ventana real), `top_k`, `repeat_penalty`, `seed`,
  `temperature`, `top_p` y `num_predict`.
- Convierte tools y tool calls al formato nativo, mantiene los IDs para los
  mensajes de rol `tool` y soporta streaming NDJSON.
- `tool_choice` con función concreta se mapea a `"required"` (Ollama no permite
  fijar una función específica).

Validación: test unitario con servidor HTTP simulado (comprueba la body
`/api/chat`, `num_ctx:4096`, `top_k:17`, `repeat_penalty:1.2`, ejecución de tools
y mensaje `tool_name`), prueba rápida contra Ollama local y suite completa
`--suite=local --provider=ollama-native`:

| Métrica | OpenAI-compatible | `ollama-native` |
|---|---|---|
| P01 | ✓ 5.299 ms | ✓ 15.044 ms |
| P02 | ip ✓ / web ✓ | ip ✓ / web ✓ |
| P03 / P04 | memoria ✓ / compact 93→6, recuerda ✓ | igual |
| P05 / P06 | 75 / 83 | 75 / 83 |
| Funcional P05 / P06 | 100 / 100 | 100 / 100 |

La diferencia de latencia es de una sola muestra; el punto del adapter no es
ir más rápido, sino que `num_ctx` deje de ser solo una métrica.

### 8.5 Estado

- `node --check` en runner y `src/ia.js`: OK.
- `npm test`: **51/51** (8 tests más que los 43/43 de la ronda anterior:
  validación funcional ×3, paralelismo, preSearch/capabilities ×2,
  sanitización de tools y adapter nativo).
- Resúmenes nuevos: `RESUMEN_CANONICO_NATIVO.md`,
  `RESUMEN_CANONICO_TOOLS_OFFLINE.md`, `RESUMEN_COMPARACION.md`.
- No se hicieron commits ni pushes.

## 9. Ronda 4: calidad real de la salida (harness únicamente)

Cinco mejoras seleccionadas para atacar la calidad, no solo la puntuación.
Ninguna toca la GUI ni añade validación de lenguaje al núcleo del proveedor.

### 9.1 Validación funcional dentro del bucle de auto-corrección

`enhancedAskAgent()` acepta un hook opcional:

```js
validarComportamiento: ({ texto, taskType, lenguaje }) => validateCodeBehavior(texto, lenguaje),
validarComportamientoId: "code-behavior-v1"
```

- La puntuación final de cada intento es `min(validación léxica, funcional)`.
  Un `isValidEmail` que compila pero devuelve `true` para todo baja a 17 y
  dispara el reintento; antes solo se miraban comentarios/sintaxis.
- Los casos fallidos se convierten en problemas concretos del prompt de
  corrección (`caso funcional "email_invalido" falló: devolvió true`).
- El hook vive en `tests/utils/code-behavior.js`; el core sigue agnóstico.
- `createCacheKey()` identifica el hook por `validarComportamientoId` para que
  una función no colapse la clave serializada a `undefined`.

### 9.2 Reintento quirúrgico de archivos faltantes en P06

`MAX_TOKENS.web` es 600 en remoto: el tercer bloque se truncaba con frecuencia.
Ahora, si faltan `html`/`css`/`js` (contando assets incrustados), el runner
pide **solo** el archivo ausente con un prompt mínimo y el doble de techo
(`min(2 × MAX_TOKENS.web, 1800)`). `mergeBlocks()` conserva el primero válido
de cada idioma. El campo `continuacion` del artefacto registra faltantes,
duración y `maxTokens`.

Ejemplo real (`lfm3-omni:latest`, remoto):

| Antes | Después |
|---|---|
| P06 calidad 55, funcional 57%, bloques `html,css` | P06 calidad **83**, funcional **71%**, bloques `html,css,js` |
| Continuación anterior: 144.833 ms, regeneraba todo y truncaba `js` | Continuación: **26.008 ms**, `maxTokens=1200`, bloque `js` completo |

### 9.3 Prompt y scorer alineados

Los presets y los system prompts ES/EN decían «no uses bloques Markdown»,
mientras los scorers esperan bloques etiquetados. Ahora:

- Una sola función → código sin cercos (sigue funcionando el fallback de
  `firstBlock()`).
- Varios archivos → un bloque cercado por archivo con etiqueta `html`, `css`,
  `js`, sin texto entre bloques.

### 9.4 Idioma del system prompt auto-detectado

`idiomaSystemPrompt` admite `"auto"` (por defecto) y detecta marcadores del
último mensaje de usuario; si no hay evidencia, mantiene `"en"`. El runner de
`quality` ya no fija `"en"` con prompts en español. `runQuality` reporta
`diagnosticos.idiomaEfectivo` y la lista `mejorasAplicadas` incluye
`system_prompt_code_es`. La suite `idioma` sigue forzando ES/EN para comparar.

### 9.5 Normalización genérica de argumentos y contexto en retries

- `src/utils/tool-arguments.js` centraliza el unwrap de
  `{type, description, value}` (con envoltorios anidados) y lo usa tanto
  `src/ia.js` como `src/agent.js`, de modo que también los handlers inyectados
  reciben valores limpios. Se exporta desde `src/index.js`.
- `construirMensajesRetry()` sigue descartando mensajes `tool` (para no enviar
  `tool_result` huérfanos), pero añade un resumen compacto de tools y
  resultados web ya ejecutados, marcado como
  `CONTEXTO DE HERRAMIENTAS YA EJECUTADAS`.

### 9.6 Verificación

- `npm test`: **58/58** (7 tests nuevos: idioma ×2, hook funcional, recap de
  tools, unwrap anidado, clave de caché y fusión de bloques).
- `node --check` OK en los 11 archivos JS/MJS modificados.
- Suite local canónica: P01 ✓, P02 ✓/✓, P03 ✓, P04 ✓, P05 75/func 100,
  P06 79/func 100, bloques `html,css,js`.
- `quality`: `lfm3-omni:2b` y `lfm3-omni:latest` 75/func 100 con retry
  descartado; `qwen2.5-coder:3b` 100/func 100 sin retry.
- Revalidación completa posterior: `tools --offline` (3/3 ✓/✓), `tools` real
  (3/3 ✓/✓), suite local con `--provider=ollama-native` (P01–P04 ✓,
  P05 75/func 100, P06 79/func 100) y `remote --models=qwen2.5-coder:3b`
  (P05 100/func 75, P06 **83/func 100**; el baseline tenía calidad 30 y
  aún no registraba la métrica funcional).
- Durante esa revalidación apareció un fallo de estabilidad: P06 de
  `qwen2.5-coder:3b` abortaba a los 200 s por el techo del `TimeoutPolicy`,
  dando un 0/0 falso. Se subió `maxMs` a 300000 en el runner y la repetición
  terminó correctamente.
- `compare_baselines.mjs`: **8 suites, 0 regresiones** (tras el arreglo).
- Resúmenes: `RESUMEN_CANONICO.md`, `RESUMEN_CANONICO_CALIDAD.md`,
  `RESUMEN_CANONICO_REMOTO_LFM3.md`, `RESUMEN_CANONICO_REMOTO_QWEN.md`,
  `RESUMEN_CANONICO_TOOLS.md`, `RESUMEN_CANONICO_TOOLS_OFFLINE.md`,
  `RESUMEN_CANONICO_NATIVO.md`, `RESUMEN_COMPARACION.md`.
- No se hicieron commits ni pushes.

## 10. Suite `web-complex`: landing multipágina y diseño no genérico

P06 midía tres archivos y un solo HTML. El prompt de
`tests/e2e/prompts/landing_multipagina.md` eleva el listón a **4 páginas +
CSS + JS**, con animaciones, diseño editorial y hooks de prueba, y sirve para
encontrar límites del propio harness sin tocar el core ni la GUI.

### 10.1 Parser por ruta

`extractCodeBlocks()` ya aceptaba etiquetas `html-index`, pero
`blocksByLanguage()` las guardaba como claves distintas y `missingBlockLanguages()`
creía que faltaba `html`. Ahora `tests/utils/e2e-helpers.js` añade:

- `MULTIPAGE_BLOCKS`: contrato etiqueta → archivo.
- `blocksByPath()`: agrupa por nombre de archivo y quita el comentario de la
  primera línea.
- `missingBlockPaths()`, `mergePathBlocks()` y `blockTagForPath()`.

P06 sigue usando las funciones originales, así que no hay regresiones.

### 10.2 Reparación por archivo y presupuesto propio

`runWebComplex()` genera **cada archivo en su propia llamada**, con la etiqueta
exacta (`html-precios`, `script.js`, ...) y un techo por tipo (`html` 900,
`css`/`js` 1400). La suite tiene `MAX_TOKENS.web-complex` de 6000 local /
4000 remoto y `TimeoutPolicy.maxMs = 420000` únicamente para ella. El modo
monolítico original queda detrás de `--web-generacion=monolitico` como prueba
de estrés: en la primera corrida real agotó 300 s sin devolver ni un bloque.

### 10.3 Funcionalidad simulada y originalidad medible

`validateMultiPage()` (`tests/utils/code-behavior.js`) combina:

- **Estático**: 4 páginas, `<title>`, landmarks, `h1` único, enlaces relativos
  que resuelven, `data-page`, IDs referenciados, tokens CSS, `clamp()`,
  `@keyframes` ≥ 2, `@media` ≥ 2, `prefers-reduced-motion`, `:focus-visible`,
  SVG inline y hooks JS.
- **Dinámico**: `createDomStub()` (`tests/utils/dom-stub.js`) ejecuta el JS en
  `vm` con un DOM mínimo y simula `DOMContentLoaded`, click del menú/tema/FAQ/
  precios, submit inválido y válido, `IntersectionObserver` y scroll.
- **Anti-plantilla**: `originalidad` es un eje separado que penaliza `Lorem
  ipsum`, emoji, `#667eea`, `linear-gradient(135deg`, recursos externos,
  `eval`, `fetch` y handlers inline.

`calidad.puntuacion` histórico no se toca: la nueva suite reporta
`puntuacionMedia`, `funcional` y `originalidad` como campos propios.

### 10.4 Verificación

- `npm test`: **65/65** (7 tests nuevos: parser por ruta, fusión/continuación,
  validación completa, hooks con selector/`classList`/`alert`,
  `nextElementSibling`/`FormData`, fences sin cerrar / etiquetas genéricas y
  detección de anti-patrones).
- `node --check` OK en runner, helpers, validador, stub y tests.
- Arranque de la suite con `--models=modelo_inexistente`: sin errores de
  importación ni de despacho.
- Artefactos: `canonico_web-complex__<entorno>__<modelo>/` con los seis
  archivos y `resultados.json`; resumen `resumen_web-complex.json`.
- Primera corrida real (`qwen2.5-coder:3b`, modo monolítico): calidad 81,
  funcional 64%, originalidad 71%, 6/6 archivos pero 855 s y 300 s perdidos
  en la llamada inicial. Conservada en
  `canonico_web-complex__remoto__qwen2.5-coder_3b_monolitico_baseline/`.
- El stub acepta ahora hooks con valor de selector y cambios de `classList`,
  además de `aria-expanded`; distingue fallos reales del modelo (IDs
  `name`/`message` inexistentes, enlaces `#anchor`, sin `clamp()`) de
  limitaciones del evaluador.
- El primer intento `por-archivo` fue una **regresión del harness**, no una
  medida del modelo (calidad 10, 1/6 archivos, 1492 s): el prompt de cada
  archivo repetía el contrato de seis bloques y las respuestas truncadas se
  re-parseaban concatenadas, cerrando un fence con el de la llamada siguiente.
  Ahora `instruccionArchivo()` es corta, `blockForPath()` exige bloque cerrado,
  `fenceBalance()` dispara un reintento acotado, cada respuesta se guarda en
  `respuestasPorLlamada` y se parsea por separado, y un deadline de pared de
  15 min evita corridas de 25 min (`deadlineAlcanzado`).
- Relanzamiento corregido (`qwen2.5-coder:3b`): calidad **85**, funcional
  **86%** (72% antes de arreglar el stub), originalidad 71%, 6/6 archivos y
  **599 s** vs 855 s del baseline monolítico. Seis llamadas, cero reintentos y
  cero aborts. El re-escore del mismo código con el stub mejorado quedó
  registrado en `resultados.json` (`reescorado`): 14 puntos eran del evaluador,
  no del modelo.
- `lfm3-omni:2b` (local): calidad 56, funcional 39%, originalidad 43%, 5/6
  archivos y 411 s. `script.js` se truncó dos veces (fence impar, bucle de
  repetición y código roto), así que se marcó como faltante en lugar de
  puntuarse. La suite discrimina entre modelos donde P05/P06 no lo hacían.
  Resumen conjunto: `RESUMEN_CANONICO_WEB_COMPLEX.md`.

## 11. Reparación determinista y reintentos conscientes del corte (2026-11-21)

### 11.1 Cambios genéricos en el harness

Ninguna función depende de `landing`, clínicas, IPs ni de las suites locales.
Todas son capacidades del harness para cualquier prompt.

- **`src/utils/response-repair.js` (nuevo)**: reparación determinista de la
  *forma* de la respuesta, sin conocimiento del dominio:
  - cierra cercos Markdown desbalanceados;
  - quita prólogos en prosa antes del primer cerco y envolventes
    `<style>`/`<script>` (solo en tareas de código; en chat la respuesta se
    devuelve intacta, porque un bloque de código puede ser legítimo);
  - recorta bucles de líneas repetidas al final;
  - detecta (sin reescribir) identificadores con repetición interna:
    reescribirlos podía colisionar con otro símbolo del mismo archivo;
  - recorta una declaración de función incompleta en la última línea;
  - elimina bloques de función **idénticos** repetidos (en JS un nombre
    duplicado es error de sintaxis; no se tocan reimplementaciones distintas).
  - Devuelve `reparaciones`, `truncado` y `senales` para que el llamador decida.
  - La reparación solo se aplica cuando se espera código. El núcleo no conoce
    nombres de suite: el llamador pasa un tipo de tarea genérico (`web`, `code`,
    `css`…) en `postProcess.language`. En `chat` la respuesta se devuelve intacta.
- **`askAgent`**: `postProcess: { repair: true }` activa la reparación antes de
  extraer bloques. Es opt-in; el comportamiento por defecto sigue intacto.
- **`enhancedAskAgent`**: activa la reparación en la llamada inicial y en cada
  reintento; cuando hay señales de truncamiento, `providerParaRetry()` baja la
  temperatura, quita la semilla **y amplía `maxTokens` ×1,6**. Antes se pedía lo
  mismo con el mismo techo y se reproducía el corte.
- **`system-prompts-en.js`**: el idioma de la respuesta ya no va fijo en
  español dentro de los prompts en inglés; se añade según el idioma detectado.
  `enhancedAskAgent` pasa el mismo idioma para instrucciones y respuesta.
- **Evaluador**: reintento tras truncamiento aunque la reparación haya cerrado
  el cerco, techo ampliado en ese reintento, y se conserva la mejor versión
  (completa antes que truncada; entre completas, la más larga). El validador
  funcional marca todas las interacciones como fallidas cuando el JS no
  ejecuta: antes ese caso ocultaba los fallos y hacía que un JS roto puntuara
  mejor que uno ejecutable con interacciones incompletas.

### 11.2 Medición

Mismo validador para todas las filas (re-escore de los artefactos guardados):

| Corrida `web-complex` | Calidad | Funcional | Archivos |
|---|---|---|---|
| `lfm3-omni:2b` antes | 56 | 39% | 5/6 |
| `lfm3-omni:2b` con todas las correcciones | **70** | **47%** | **6/6** |
| `qwen2.5-coder:3b` antes | 85 | 86% | 6/6 |
| `qwen2.5-coder:3b` después | 85 | 86% | 6/6 |

El modelo local pasó de perder `script.js` a entregarlo con sintaxis válida;
la subida de calidad es de +14 puntos y la funcional de +8 puntos porcentuales.
El modelo fuerte no se degradó. Las corridas intermedias se conservaron en
`canonico_web-complex__local__lfm3-omni_2b_{baseline_pre_repair,r1,r2,r3}/`.

`npm test`: **78/78**. Las mejoras que se descartaron por el propio ciclo de
medición: colapsar identificadores repetidos (creaba nombres duplicados) y
aceptar el último bloque generado sin comparar (un reintento podía empeorar).

## 12. Ronda 5: arquitectura inyectable y comparación de modelos pequeños

### 12.1 Cambios aplicados (P0–P3)

| Prioridad | Cambio | Archivos |
|---|---|---|
| P0 | `short()` respeta el presupuesto contando la elipsis; `prefilterWebDecision()` distingue una corrección de código de una disputa factual; `detectPromptLanguage()` usa puntuación y marcadores inyectables; las imágenes pasan por un gate de capacidades; los `catch {}` vacíos del cierre MCP emiten telemetría. | `src/policies.js`, `src/utils/system-prompts-en.js`, `src/media-context.js`, `src/ia.js`, `src/utils/internal-errors.js` |
| P1 | Configuración de políticas, router de intenciones y registro de validadores inyectables; `MULTI_FILE_TEMPLATES.webTriad`; registro de modelos creable por el host. | `src/utils/policy-config.js`, `src/utils/intent-router.js`, `src/utils/validator-registry.js`, `src/utils/harness-improvements.js`, `src/utils/multi-file-generator.js`, `src/utils/model-registry.js` |
| P2 | Un único cálculo de presupuesto para web/recall/tools con reserva de salida; grounding con `minConfidence`; proveedores `http-json` prioritizados en modo `auto`; modelo de embeddings inyectable. | `src/utils/injection-budget.js`, `src/session.js`, `src/websearch.js`, `src/memory.js` |
| P3 | El runner canónico acepta `deepseek-r1:1.5b` en `--suite=local`, valida `--models` y permite resúmenes separados por modelo con `--output=`. | `tests/e2e/run_canonical.mjs` |

Todas las listas nuevas son **sugerencias por defecto** que el host puede
sustituir; ninguna decisión depende de un nombre de modelo quemado. La API se
quedó solo con los nombres canónicos (ver §12.5).

`package.json` declara `engines.node: ">=22"` porque `pdfjs-dist` v6 usa
`Promise.withResolvers`. Se añadieron 16 tests de regresión en
`tests/roadmap.test.js` y uno más de preferencia de bloques completos en
`tests/harness.test.js`: **`npm test` 169/169**, 0 fallos, ~2 s. `node --check`
pasa en todos los archivos JS/MJS modificados o nuevos.

### 12.2 Suite local completa, modelo por modelo

Mismo runner, mismo prompt, mismo proveedor (`ollama`), una sola muestra por
celda. Los tiempos son informativos: la máquina es una iGPU sin GPU dedicada y
7,5 GB de RAM, con el modelo cargado bajo demanda.

| Modelo | P01 | P02 | P03 | P04 | P05 | P06 |
|---|---|---|---|---|---|---|
| `lfm3-omni:2b` | ✓ 12.543 ms, 3,97 tok/s | ip ✓ 6.270 ms / web ✓ 15.046 ms, DuckDuckGo, sin forzar `toolChoice` | ✓ 4/4 turnos; recuerda nombre, clínica y servicios | ✓ 35,99 % del contexto, 93→6 mensajes, recuerda el dato | 75 / func 100 (JS y Python con sintaxis válida y casos funcionales correctos) | 83 / func 86 %, 3/3 bloques, 128.728 ms; único fallo funcional: no enlaza `script.js` |

`lfm3-omni:2b` mantuvo su papel de línea base: respondió en español, llamó a
`get_local_ip` y `web_search` sin empujones, conservó el historial y entregó
HTML+CSS+JS. La penalización de P06 no fue de sintaxis: el HTML no incluía
`<script src="script.js">`, aunque el bloque JS existía y era válido. Es una
medición útil del validador de *wiring*, no un error del extractor.

**Primera corrida de `deepseek-r1:1.5b`** (conservada como
`canonico_local__local__deepseek-r1_1.5b_baseline_pre_merge`):

| Modelo | P01 | P02 | P03 | P04 | P05 | P06 |
|---|---|---|---|---|---|---|
| `deepseek-r1:1.5b` (baseline) | ✓ 25.407 ms, 9,16 tok/s | ip ✗ / web ✗, 105.042 ms + 60.259 ms, ninguna llamada a tool ni siquiera con `toolChoice` forzado | ✓ 4/4 turnos, pero mezcla español e inglés y reformula los servicios | compact ✓ 93→6, pero responde «green» en vez de `verdeota-73` | 63 / func 0; JS con regex `\A` inválida y Python con `import exceptions` inexistente | 12 / func 0 %, solo bloque `html`, truncado dentro de `<style>` |

La diferencia no es solo velocidad: `deepseek-r1:1.5b` respondió más rápido por
token (9,16 tok/s) pero tardó el doble en P01 y **no ejecutó ninguna herramienta**
en P02. En P03 y P04 el historial llegó correctamente al modelo (el harness
compactó y sumarizó como en `lfm3`), así que la pérdida del dato clave es de
seguimiento de instrucciones del modelo, no de memoria. En P05 y P06 los fallos
son de sintaxis y de formato: no hay una lista quemada del harness que explique
`\A` en JavaScript ni `import exceptions` en Python.

Sí apareció un fallo real del harness: la continuación de P06 devolvió un HTML
más completo que el inicial, con CSS y JS incrustados, pero `mergeBlocks()`
conservaba siempre el primer bloque. El modelo no entregó los tres archivos, pero
el harness tampoco aprovechó el material recuperable.

### 12.3 P4: preferir bloques completos al fusionar (mejora derivada del E2E)

`mergeBlocks()` eligía siempre el **primer** bloque de cada idioma. Ahora aplica
una heurística puramente estructural —sin listas de dominios ni de modelos—:
`</html>` para HTML, llaves balanceadas para CSS, y llaves, paréntesis y corchetes
balanceados para JS. Solo se sustituye el bloque anterior cuando está truncado y
el nuevo está completo; un reintento peor no reemplaza a uno bueno (la lección
de la ronda 4). El cambio vive en `tests/utils/e2e-helpers.js` con su test en
`tests/harness.test.js`, y `npm test` subió a **169/169**.

`deepseek-r1:1.5b` se ejecutó de nuevo con la corrección; la primera corrida se
conservó en `canonico_local__local__deepseek-r1_1.5b_baseline_pre_merge` y en
`RESUMEN_DEEPSEEK.baseline.md`. `lfm3-omni:2b` no necesita rerun: su P06 no tuvo
continuación (`continuacion: null`), por lo que la ruta modificada nunca se
ejecutó en su caso.

| `deepseek-r1:1.5b` | P01 | P02 | P03 | P04 | P05 | P06 |
|---|---|---|---|---|---|---|
| Baseline pre-P4 | ✓ 25.407 ms, 9,16 tok/s | ✗ / ✗ | ✓ 4/4, `memoria` parcial | compact ✓, `recuerda=false` | 63 / func 0 | 12 / func 0 %, `cssIncrustado=false`, `jsIncrustado=false` |
| Final tras P4 | ✓ 18.660 ms, 11,61 tok/s | ✗ / ✗ (126.343 ms + 43.564 ms) | ✓ 4/4 pero `memoria=false` | compact ✓, `recuerda=true` | 63 / func 0 | **58 / func 29 %**, `cssIncrustado=true`, `jsIncrustado=true` |

El modelo produjo **exactamente la misma continuación** (157 s, HTML con
`</html>`, `<style>` y `<script>`). Antes se descartaba; ahora se reutiliza: el
CSS incrustado puntúa 100 y el JS incrustado 37, con `eventListener` y
`dom` correctos. `bloquesEncontrados` sigue siendo `["html"]` —el modelo no
entregó bloques `css`/`js` separados— pero los archivos evaluados aprovechan el
material real. La mejora es del harness, no una ilusión de puntuación: los
casos funcionales `js_escucha_eventos` y `css_con_reglas` pasaron de `false` a
`true`.

### 12.4 Conclusiones comparativas

| Dimensión | `lfm3-omni:2b` | `deepseek-r1:1.5b` |
|---|---|---|
| Velocidad P01 | 12.543 ms, 3,97 tok/s | 18.660 ms, 11,61 tok/s |
| Tools (P02) | ✓ IP y web, sin forzar nada | ✗ ninguna llamada, ni con `toolChoice: "required"` |
| Memoria (P03) | recuerda nombre, clínica y servicios | historial enviado; no recuerda, mezcla español/inglés/chino |
| Compactación (P04) | 93→6, dato preservado | 93→6, dato preservado en el rerun |
| Código (P05) | 75 / func 100 | 63 / func 0 (regex `\A`, `import exceptions`) |
| Multipágina (P06) | 83 / func 86 %, 3 bloques | 58 / func 29 %, HTML con CSS/JS incrustados |

- `lfm3-omni:2b` sigue siendo la línea base válida para la suite local: es más
  lento por token, pero es el único que usa herramientas de forma autónoma,
  mantiene el hilo en español y entrega los tres archivos con sintaxis válida.
- `deepseek-r1:1.5b` es un caso extremo útil, no un sustituto: declara
  `capabilities: tools` en `ollama show`, pero no emite `tool_calls` aunque el
  runner fuerce `toolChoice`. Es un fallo de seguimiento de instrucciones del
  modelo de 1,5 B, no del registro de herramientas ni del provider: el mismo
  pipeline con `lfm3-omni:2b` llama a las tools sin empujones.
- La compactación y el suministro de historial son correctos en ambos modelos
  (93→6 mensajes y 35,99 % del contexto en los dos). Las respuestas erróneas
  («green», chino) son del modelo: el resumen inyectado contiene `verdeota-73`.
- El único defecto atribuible al harness fue la fusión de bloques; quedó
  corregido y medido antes/después con la misma corrida del modelo.
- El vídeo demo sigue sin transcribirse (no hay `faster-whisper`); no forma
  parte de `--suite=local` y no bloquea esta comparación.

### 12.5 Recomendaciones finales aplicadas y limpieza de compatibilidad

| Mejora | Cambio verificable |
|---|---|
| Timeouts por tarea | `TimeoutPolicy.record()/get()` separan muestras por `modelo:tarea`; un tools de 100 s ya no infla el chat de 1 s, y `--suite=web-complex` puede subir su techo a 420 s. |
| `firstBlock()` estricto | Un bloque `html` ya no se puntúa como JavaScript; el texto plano sin cercos sigue aceptándose. |
| Targets inyectables | `--targets=modelo@url[@etiqueta]` y `--base-url=` sustituyen a las listas quemadas; `tokensFor()` usa la configuración local como default para etiquetas nuevas. |
| Repeticiones y reproducibilidad | `--repeat`, `--temperature` y `--run-id`; la celda se reporta como mediana con rango min–max y las corridas crudas se guardan en `resultados.json`. |
| Diagnóstico de tools | P02 registra `herramientasAnunciadas`, `toolsOfrecidos`, `hasTools` y `toolChoice` por intento: permite distinguir «no se ofreció» de «se ofreció y no se llamó». |
| Fusión multipágina | `mergePathBlocks()` prefiere bloques completos y `blocksByPath()` conserva las seis rutas; `fenceBalance()` cuenta líneas de cerco, no coincidencias de texto. |
| Completitud robusta | `isCompleteBlock()` ignora llaves dentro de literales y comentarios; P06 solo acepta un bloque estructuralmente cerrado. |
| Checks de memoria inyectables | `--memory-checks=archivo.mjs` reemplaza las cuatro regex por defecto sin editar el runner. |
| Compatibilidad eliminada | Desaparecen aliases y wrappers sin uso real: `askAgentText`, `askAIWithTools`, `askIAWithMCP`, `getSystemPromptEN/ES`, `recommendModels/recommendModel`, `PROJECT_CONFIG_LEGACY`, `VALIDADORES_POR_TIPO`, `MULTI_FILE_TEMPLATES.landing`, los aliases españoles de `generateMultiFile()`, `descripcion` en `listTaskTypes()` y las grafías legacy de tipos de tarea. Llamadores, tests y docs usan los nombres canónicos. |

`getSystemPrompt(taskType, idioma)` sustituye a los dos wrappers por idioma; la
cláusula de idioma de respuesta se añade en `chat`/`reasoning` para que el system
prompt no fuerce español en una pregunta en inglés. `resolveValidators()` resuelve
el validador por `taskType` cuando no hay preset, sin tabla hard-codeada en
`enhancedAskAgent()`.

### 12.6 Ronda final de validación (recomendaciones aplicadas)

Corrida canónica completa con `--repeat=2 --temperature=0 --run-id=final` sobre
`lfm3-omni:2b` local, después de todas las mejoras y la limpieza de alias. Los
valores son medianas de dos ejecuciones; el rango de P01 se muestra en el
resumen y todos los rangos quedan en `resultados.json`.

| Prueba | Resultado |
|---|---|
| P01 | ✓ 5.194 ms [5.130–5.258], 9,63 tok/s |
| P02 | ip ✓ 5.538 ms / web ✓ 9.496 ms (DuckDuckGo), sin forzar `toolChoice` |
| P03 | ✓ 4/4 turnos; recuerda nombre, clínica y servicios |
| P04 | compact ✓ 35,99 % del contexto, 93→6 mensajes, recuerda el dato |
| P05 | 75 / func 100 (JS y Python válidos y funcionales) |
| P06 | 83 / func 57 %, 3/3 bloques `html,css,js`, 116.640 ms |

La puntuación de calidad de P06 se mantuvo en 83 y los tres bloques siguen
presentes. La funcionalidad bajó de 86 % a 57 % respecto a la corrida de la
sección 12.2 porque el JS usa `querySelector('form')`, `input` y `button` en vez
de IDs: fallaban `js_referencia_ids`, `ids_coinciden` y `enlaza_js`. En aquel
momento se atribuyó a variación del modelo; la ronda 6 (§12.7) demostró que los
dos primeros eran **falsos negativos del harness**. Solo `enlaza_js` sigue siendo
fallo del modelo: el HTML de esa respuesta no incluye `<script src="script.js">`.

Estado de esta ronda: artefactos en
`tests/e2e/resultados_por_modelo/`, resúmenes en `RESUMEN_LFM3.md`,
`RESUMEN_LFM3_FINAL__final.md`, `RESUMEN_DEEPSEEK.md` y
`RESUMEN_DEEPSEEK.baseline.md`.

### 12.7 Ronda 6: tres modelos locales, fallos del modelo frente a fallos del harness

Se evaluaron tres perfiles distintos con condiciones idénticas:
`--suite=local --repeat=1 --temperature=0 --run-id=eval-local` (antes) y
`--run-id=eval-local2` (después), un modelo cargado a la vez por RAM.

| Modelo | Perfil | P01 | P02 | P03 | P04 | P05 antes → después | P06 antes → después |
|---|---|---|---|---|---|---|---|
| `lfm3-omni:2b` | baseline | ✓ 9,7 s → 9,0 s (5,2→5,6 tok/s) | ip ✓ / web ✓ | ✓, recuerda | compact ✓, recuerda | 75 / 100 → 75 / 100 | 83 / 57 % → 83 / **86 %** |
| `deepseek-r1:1.5b` | razonamiento | ✓ 28,4 s → 26,0 s (10,1→11,0 tok/s) | ip ✗ / web ✗ | turnos ✓, sin memoria | compact ✓, olvida | 75 / 0 → 75 / 0 | 43 / 29 % → **56 / 57 %**, JS rescatado |
| `qwen2.5-coder:3b` | código | ✓ 13,2 s → 12,1 s (3,7→4,1 tok/s) | ip ✓ / web ✓ | ✓, recuerda | compact ✓, recuerda | 88 / 25 → **100 / 100** | 87 / 100 → 87 / 100 |

#### Fallos atribuidos al harness (corregidos y verificados)

| Síntoma observado | Causa real | Corrección | Evidencia antes → después |
|---|---|---|---|
| lfm3 P06 funcional 57 % con JS correcto | `validateLandingWiring()` solo reconocía IDs (`getElementById`, `#id`) | Acepta ID, clase, etiqueta y atributo; checks renombrados a `js_referencia_dom` / `selectores_coinciden` | 2/7 checks → 4/7; funcional 57 % → 86 % con el mismo código y la misma calidad 83 |
| qwen P05 JS inválido por 23 `console.log` truncados | Los ejemplos de uso se pegaban al final de la función y rompían la sintaxis | `stripTrailingTopLevelCalls()` en `repararRespuesta()`, aplicado en `postProcess` y al puntuar | Reparar el artefacto antiguo da **byte a byte** el código nuevo (2.554→230 chars); sintaxis y funcionalidad 0 → 100 |
| qwen P05 Python funcional 50 % | `leer_archivo()` devuelve `readlines()` (lista de líneas) y el driver solo aceptaba `str` | `as_text()` normaliza `str`/`list`/`tuple` | Mismo código de 610 chars: funcionalidad 50 % → 100 % |
| deepseek P06 sin JS (`js=null`) | `extractEmbeddedAssets()` exigía `</script>`; el modelo se cortó dentro de una regex | Captura el `<script>` sin cierre y marca `jsTruncado` | JS de 3.413 chars rescatado del artefacto anterior; calidad 43 → 56, funcionalidad 29 % → 57 % |

Además, `trailingOpenFence()` detecta cercos abiertos cuando la paridad de ```
engaña (dos bloques abiertos seguidos) y `repararRespuesta()` los cierra sin
perder la señal de truncamiento.

#### Fallos atribuidos al modelo (no los arregla el harness)

- **deepseek P02**: ofrece `get_local_ip` y `web_search`, e incluso fuerza
  `toolChoice`, pero nunca emite `tool_calls`. El runner lo distingue con
  `herramientasAnunciadas`, `toolsOfrecidos`, `hasTools` y `toolChoice` por intento.
- **deepseek P05**: ambos bloques se cortan a mitad de sentencia (`return`,
  `os mode='r'`). No hay Ejemplos que recortar: la reparación no puede inventar
  el resto. La suite `quality` (con `enhancedAskAgent`) es la vía de corrección,
  no la suite `local` de baseline.
- **deepseek P03/P04**: responde y compacta, pero no conserva el dato ni el
  nombre; es fallo de memoria del modelo.
- **lfm3 P06 `enlaza_js=false`**: el HTML generado no contiene
  `<script src="script.js">`; el harness no debe inyectarlo.
- **deepseek P06 `js_escucha_eventos=false`**: el JS rescatado define
  `validarContraseña()` pero no registra ningún `addEventListener` ni `on*`.

`npm test` 176/176 y `node --check` limpio. Resúmenes de esta ronda:
`RESUMEN_EVAL_LFM3__eval-local2.md`, `RESUMEN_EVAL_DEEPSEEK__eval-local2.md` y
`RESUMEN_EVAL_QWEN_CODER__eval-local2.md`; los crudos de `eval-local` y
`eval-local2` están en `tests/e2e/resultados_por_modelo/`.

### 12.8 Tercera mejora derivada: replay, reintento acotado y diagnóstico estructurado

Tras la ronda 6 quedaban tres preguntas sin respuesta mecanizada: ¿las mejoras
vinieron del modelo o del scorer?, ¿se puede compensar un corte de tokens sin
alterar los baselines? y ¿quién falla realmente, el modelo o el harness? Se
añadió una capacidad para cada una, sin tocar el core.

#### Replay de artefactos (`--replay`)

`node tests/e2e/run_canonical.mjs --replay=dir1,dir2 --output=RESUMEN_REPLAY.md
--run-id=eval-local` vuelve a puntuar los `resultados.json` guardados con las
reglas actuales. No llama a ningún modelo ni usa red: `runReplay()` hace un
early return en `main()` antes de `selectTargets()`. Escribe
`tests/e2e/RESUMEN_REPLAY__<runid>.md` y
`resultados_por_modelo/resumen_replay_<runid>.json`, con calidad antes → ahora,
funcional antes → ahora, diferencias de checks y señales de truncamiento.

Sobre los seis artefactos de `eval-local` + `eval-local2` reprodujo exactamente
el efecto de las correcciones (y confirmó que `eval-local2` ya era idempotente):

| Modelo | Prueba | Antes → ahora |
|---|---|---|
| `lfm3-omni:2b` | P06 funcional | 57 % → **86 %** (+`js_referencia_dom`, +`selectores_coinciden`) |
| `qwen2.5-coder:3b` | P05 JS funcional | 0 → **100** (seis casos recuperados) |
| `qwen2.5-coder:3b` | P05 Python funcional | 50 → **100** (`archivo_existente`) |
| `deepseek-r1:1.5b` | P06 calidad / funcional | 43 → **56** / 29 % → **57 %** (JS rescatado) |

Esto cierra la duda abierta en §12.6: el mismo texto antiguo, re-puntuado sin
regenerarlo, produce la puntuación nueva. La mejora es del harness, no de una
variación del modelo.

#### Reintento por truncamiento (`--retry-truncation`, opt-in)

`callAgent()` reconstruye la configuración por intento y, solo para tareas
`code`, puede hacer un segundo intento con `2× maxTokens` (tope 8192). La
decisión está en `debeReintentarPorTruncamiento()`
(`tests/utils/e2e-helpers.js`): habilitado, primer intento, señales presentes y
techo que pueda crecer; cualquier otra combinación devuelve `null`. Las señales
unan `diagnostics.respuestaTruncada` del proveedor con
`detectarTruncamiento()` sobre el texto devuelto, porque el `postProcess` puede
cerrar un cerco antes de reportar el corte. Cada intento tiene su propio reloj
para que un primer intento lento no aborte el segundo. La bandera está
desactivada por defecto y se registra en `metadata.retryTruncation` y en el
resumen Markdown.

Corrida real `eval-retry` con deepseek (`--retry-truncation`, temperatura 0):
P01 ✓ 28.920 ms, P02 ip✗/web✗, P03 ✓ sin memoria, P04 compact/olvida, P05
63 % / func 0 %, P06 56 % / func 57 % (`truncado=js`). El reintento **no se
disparó**: el JS terminó en `E2E global timeout` y el Python era código
malformado (`os mode='r'`), no un corte; `detectarTruncamiento()` devolvió
`{truncado:false, senales:[]}` para ambos. Es el comportamiento esperado: no se
gasta un segundo intento cuando no hay señal de corte. La política está cubierta
por tests unitarios (habilitación, señales vacías, segundo intento, tope 8192 y
techo ya superior al tope).

#### Diagnóstico estructurado (`diagnostico.json`)

`tests/utils/e2e-diagnostico.js` exporta `diagnosticarP02()`,
`diagnosticarP05()`, `diagnosticarP06()`, `buildDiagnostico()` y
`resumirDiagnostico()`. Cada corrida escribe `diagnostico.json` junto a
`resultados.json` y añade una sección al resumen. Cada entrada tiene `prueba`,
`sub`, `check`, `clasificacion` (`modelo`/`harness`), `senal`, `detalle` y
`tipo`. `tipo: "fallo"` cuenta para el resumen; `tipo: "accion"` documenta una
reparación del harness y **no** se contabiliza como fallo del modelo.

En `eval-retry` el diagnóstico dio 8 fallos (8 del modelo, 0 del harness) y 2
acciones del harness: `sin_tool_calls` en P02, cortes y sintaxis inválida en
P05, y `js_truncado` / `js_rescatado` / `sin_enlace_js` en P06. Así, la frase
«el modelo falló» deja de depender de leer artefactos a mano.

#### Verificación y estado

`npm test` 180/180, `node --check` limpio en todos los JS/MJS tocados. Nuevos
artefactos: `RESUMEN_REPLAY__eval-local.md`,
`resultados_por_modelo/resumen_replay_eval-local.json` y
`canonico_local__eval-retry__local__deepseek-r1_1.5b/` (con `diagnostico.json`).
Incluido en la release v0.5.0; la medición se hizo sobre `1f4ca57`.

### 12.9 Cuarta mejora derivada: descomposición de tareas en pasos pequeños

La petición era que el harness pudiera pedir al modelo que una tarea grande se
resolviera en pasos pequeños y detallados, sin degradar las respuestas de código.
Se añadió como **opt-in** en la capa de harness, no en el core:

- `getDecompositionPrompt(language, { visible, maxSteps, template })` en
  `src/utils/system-prompts-en.js` construye el protocolo en inglés o español.
  Cada paso exige `goal`, `input`, `action`, `expected result` y `verification`.
  El modo por defecto es **interno**: el modelo planifica y verifica, pero no
  imprime el plan.
- `addSystemInstruction(messages, instruction)` en `src/utils/task-enhancer.js`
  fusiona la instrucción en el último mensaje `system` sin duplicados.
- `enhancedAskAgent()` acepta `decomposeIntoTasks`, `maxSteps`, `showSteps`,
  `stepTemplate` y `stepTemplateId`. El resultado expone
  `stepDecomposition: { enabled, showSteps, maxSteps, templateId, promptChars }`
  y registra `step_decomposition_internal` o `step_decomposition_visible` en
  `mejorasAplicadas`.
- `createCacheKey()` incluye las nuevas opciones; una función `stepTemplate` se
  identifica por su nombre o por `stepTemplateId`, no por su cuerpo.
- El runner canónico añade `--decompose-steps`, `--max-steps=N` y `--show-steps`.
  Solo afectan a la corrida `quality` y se registran en `metadata` y en el
  resumen Markdown. Por defecto siguen desactivados.

El modo visible existe para `chat`/`reasoning`. En `code`/`web` se mantiene el
plan interno porque los validadores esperan solo código: imprimir el plan
contaminaría la salida y reduciría la puntuación. Para tareas muy grandes, el
siguiente nivel sería orquestar `planificar → ejecutar paso → validar`, con un
`validarPaso` inyectable; eso cambia el número de llamadas y no se activó en la
suite canónica.

`npm test` 184/184 y `node --check` limpio. Incluido en la release v0.5.0; la
medición se hizo sobre `1f4ca57`.

### 12.10 Quinta mejora derivada: métricas, archivo único y continuación acotada

Implementación de `PLAN_MEJORAS_HARNESS.md` (R1–R7), siempre sin alterar los
baselines cuando los flags están apagados:

- **R4/R5 (observabilidad):** `normalizeUsagePayload()` y `mergeUsageSamples()`
  exponen `usage.timing.{loadDurationMs,promptEvalDurationMs,evalDurationMs}` a
  partir de los nanosegundos nativos de Ollama. `createStreamedTextCollector()`
  guarda `chars`, un `preview` de 512 caracteres y `truncatedBy` (`"tokens"` por
  `finish_reason: length`, `"transport"` por abort) sin cambiar el contrato del
  `onTextDelta` del llamador.
- **R2 (archivo único):** `validateSelfContainedWeb()` detecta `<link
  rel=stylesheet>`, `<script src>`, `url(...)` y URLs absolutas. El namespace
  SVG y los `data:` / `blob:` / `#` no cuentan como dependencias. El preset
  `webSelfContained` lo registra como validador `web`. `requireSelfContained`
  añade el campo `selfContained` y una columna en el resumen del runner.
- **R3 (continuación acotada):** `shouldContinueWeb()` sólo actúa en `web`, una
  vez y con señales de corte; `createContinuationMessages()` reconstruye el turno
  sin mensajes `tool`; `repairContinuationJoin()` elimina cercos, duplicados
  verificados y fragmentos de etiqueta partidos por el corte;
  `normalizeRoleForm()` convierte `role="form"` en `<form>` real cuando no hay
  uno. `mergeContinuationUsage()` conserva el consumo del primer intento.
  El flag `--continue-web` usa `--max-continuation-tokens=N` (3072 por defecto).
- **R6 (API en inglés):** `enhancedAskAgent()` añade `diagnostics`,
  `appliedImprovements` y `attempts` como alias del mismo objeto/array que
  `diagnosticos`, `mejorasAplicadas` e `intentos`. `createCacheKey()` incluye los
  flags nuevos para que dos corridas con distinta política no compartan caché.
- **R7 (perfil de runtime):** `runtime-profile.js` resuelve capacidades sin leer
  nombres de modelo: `provider.runtime` → detectores registrados → señales
  observadas → defaults por adaptador. `AgentSession` lo resuelve al construirse
  y lo refresca con `setProvider()`; `profileModel()` y `runtimeProfiling.probe`
  son opcionales. `taskType` elige un default semántico de razonamiento y cada
  adaptador lo traduce a su campo de cableado (`think` en Ollama nativo).
  `isQwen35()` / `resolveThinkOption()` se eliminaron sin alias de compatibilidad.
  El perfilador explícito (`src/utils/model-profiler.js`,
  `tools/profile-model.mjs`) ejecuta siete sondas acotadas, guarda las medidas y
  genera `guidance.system`; `parseRuntimeProfile()` lo carga en `runtimeProfile`
  o `provider.runtime` y el harness lo aplica una sola vez. No corre en `npm test`.

**Medición (detalle en `tests/e2e/RESUMEN_MEJORAS_MEDICION.md`):**

- `npm test` **215/215** (31 tests nuevos, incluidos los del perfilador, puente
  textual, guías filtradas y estrategia web),
  `node --check` y `git diff --check` limpios.
- Replay de 3 modelos: P06 de lfm3 **57 → 86** funcional; P06 de deepseek
  **43 → 56** calidad y **29 → 57** funcional; P05 JS de qwen2.5-coder
  **75 → 100** calidad y **0 → 100** funcional; P05 python **50 → 100**
  funcional. Ninguna corrida empeoró.
- Artefactos de la comparación: LFM3 (score 65) cierra `</html>` pero **sí
  depende** de `style.css`/`script.js`; el validador nuevo lo detecta donde el
  rubric antiguo decía `noExternalUrls: true`. Qwen crudo (score 80 con el
  falso positivo SVG excluido) no cierra `html`/`body`; la continuación lo deja
  en **95**, con etiquetas balanceadas, `<form>`, `<script>`, 5 labels y 8
  secciones, a coste de 2.288 tokens y 884.744 ms adicionales.
- Smoke real con flags activados (`--suite=quality`, `lfm3-omni:2b`): 75% ·
  func 100%, 0 fallos; metadata registra `requireSelfContained: true`,
  `continueWeb: true` y `maxContinuationTokens: 3072`.

La suite local completa no se repitió con generación nueva: la primera respuesta
de la landing con Qwen ya tardó ~28 min. La comparación de modelos sigue en
`tests/e2e/RESUMEN_LANDING_COMPARISON.md`. Publicado en v0.5.0; medición sobre `1f4ca57`.
