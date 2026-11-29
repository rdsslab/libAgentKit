# Informe comparativo: landing page profesional (dos modelos locales)

## Condiciones comunes

- Brief idéntico para ambos modelos: landing de una sola página para **Nodo Sur**,
  estudio de ingeniería de software en Quito; estilo editorial-técnico, no SaaS
  genérico; paleta concreta y diez secciones obligatorias; HTML + CSS + JS en un
  único `index.html`, sin dependencias externas.
- Adapter: `ollama-native` (`/api/chat`), `temperature=0.2`, `top_p=0.9`,
  `seed=42`, `num_predict=6144`, `num_ctx=16384`, `think=false`, streaming activo,
  descomposición por pasos desactivada, búsqueda web y corrección automática
  desactivadas. Una sola llamada por modelo, sin reintentos.
- Artefactos: `resultados_por_modelo/landing_comparison/<modelo>/index.html`,
  `response.txt`, `provider.json` y `brief.txt`. Datos crudos en `metrics.json`.
- Script reproducible: `node tests/e2e/run_landing_comparison.mjs`.
- El score objetivo son 20 comprobaciones deterministas (estructura, sistema
  visual, contenido, accesibilidad y restricciones). No sustituye la revisión
  visual; sí expone incumplimientos verificables del brief.

## Resultados medidos

| Modelo | Estado | Tiempo pared | Prompt tokens | Completion tokens | Total tokens | Tok/s | Salida | Score objetivo |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| `lfm3-omni:2b-q8_0` | ✓ 1 intento | 223,3 s (3 min 43 s) | 875 | 1.796 | 2.671 | 8,04 | 5.619 B / 161 líneas | 65/100 |
| `qwen3.5:4b` | ✓ 1 intento, truncado | 1.673,4 s (27 min 53 s) | 862 | 6.144 (tope) | 7.006 | 3,67 | 23.740 B / 657 líneas | 75/100 |

Notas sobre la medición:

- `qwen3.5:4b` agotó exactamente `num_predict=6144`; el harness marcó
  `truncamiento_detectado:cerco_sin_cerrar` y cerró el cerco de Markdown, pero el
  HTML termina a mitad de `style="font-size`. El cierre del cerco **no** repara el
  documento.
- La URL `http://www.w3.org/2000/svg` que cuenta el rubric es el namespace del
  SVG, no una dependencia externa. Excluyéndola, el score de Qwen sería 80/100.
- El tiempo de Qwen incluye carga del modelo y generación; no hubo arranque en
  caliente porque se detuvo el modelo antes de cada corrida. Es ~7,5× más lento
  que LFM3 en esta máquina (i3-1115G4, CPU/GPU compartida).

## Calidad del trabajo

### `lfm3-omni:2b-q8_0`

**Lo que hace bien**

- Entrega un único bloque `html` bien cerrado, con `lang="es"`, `viewport`, un
  solo `<h1>`, siete `<section>`, tres servicios numerados, línea de tiempo,
  caso de estudio con antes/después, testimonio, modelos de trabajo y formulario
  con cuatro etiquetas.
- Incluye un SVG inline y cinco `aria-label`; no hay URLs externas, `lorem ipsum`
  ni frameworks. Termina sin señales de truncamiento.

**Lo que falla**

- **No es autocontenido:** referencia `style.css` y `script.js` externos que no
  existen. Sin CSS, la página se ve sin estilo; incumple la restricción central
  del brief.
- No hay variables CSS ni reglas `@media` (cero responsive real), ni
  `prefers-reduced-motion`, ni skip link, ni `:focus-visible`.
- La paleta solicitada no se aplica: solo aparecen dos colores dentro del SVG.
  El "panel de estado" es un círculo con una línea, no un diagrama de nodos.
- Detalles de copy genérico: "Home" en inglés, "Consultar ahora", CTA como
  `<div>` no interactivo y año del footer fijo en 2024.
- El proceso pide cuatro pasos y genera cinco.

**Veredicto:** contenido correcto, pero **no es una landing page entregable** tal
como se pide: falta toda la capa visual y no responde a móvil.

### `qwen3.5:4b`

**Lo que hace bien**

- Diseño con sistema real: 11 variables CSS, 10 `@media`, paleta exactamente
  solicitada, header fijo, hero asimétrico, contraste invertido en el caso de
  estudio, borde terracota en el testimonio y diagrama SVG con nodos API/DB/LOG.
- Copy específico y no genérico: "Sistemas críticos para empresas que no pueden
  fallar", "PAS-2.0", "Cobertura LATAM 98%", servicios con entregables concretos.
- Accesibilidad inicial sólida: skip link, `:focus-visible`, nueve `aria-label`,
  navegación con roles y CTA como `<button>`.

**Lo que falla**

- **Truncado por tokens:** se corta en el testimonio. Faltan el autor, los
  modelos de trabajo, el formulario, el footer y el JavaScript. Los `onclick`
  apuntan a `#contact-form-wrapper`, que no existe en el documento truncado.
- No hay bloque `<script>`: no hay menú móvil, validación de formulario ni año
  dinámico. Tampoco `prefers-reduced-motion` (y `scroll-behavior: smooth` va
  incondicional).
- `<main>` está anidado dentro de `<section id="hero">`, lo cual es inválido; el
  `<main>` debería envolver las secciones.
- La franja de confianza no tiene encabezado y el servicio dice "NUESTROS
  CAPACIDADES" (debería ser "NUESTRAS").

**Veredicto:** claramente superior en dirección visual y copy, pero **tampoco es
entregable en una sola llamada** con 6144 tokens: se queda a ~1.500–2.500 tokens
del final.

## Entregable para revisión

- `tests/e2e/resultados_por_modelo/landing_comparison/lfm3-omni-2b-q8_0/index.html`
  — salida íntegra del modelo, sin estilos.
- `tests/e2e/resultados_por_modelo/landing_comparison/qwen3-5-4b/index.html`
  — salida íntegra del modelo, truncada.
- `tests/e2e/resultados_por_modelo/landing_comparison/qwen3-5-4b/index_continued.html`
  — **artefacto recomendado para revisión**. Se completó con una continuación
  acotada del mismo Qwen3.5: 884,7 s adicionales, 2.288 tokens de continuación,
  9.769 chars y cierre correcto de `</html>`. Datos en `continuation.json`.

La continuación necesitó tres reparaciones deterministas en el empalme,
registradas en `continuation.json`:

1. Se eliminó un `<span style="font-size<…>` duplicado y mal formado justo donde
   empezó la continuación.
2. Se cambió `<div role="form">` por un `<form>` real: sin eso, el
   `addEventListener("submit")` y `checkValidity()` del JavaScript no funcionan.
3. Se sustituyó `form.focus()` por `form.scrollIntoView()`.

Verificación final del HTML continuado: etiquetas `html/head/body/header/main/
section/footer/div/span/form/script/style/svg/ul/li/button` balanceadas, 8
secciones, 10 `@media`, 5 `<label>`, `<script>` y `<form>` presentes. Quedan dos
detalles menores del modelo: `<main>` sigue anidado dentro de `<section id="hero">`
y no se emitió `prefers-reduced-motion`.

## Mejoras aplicables al harness

1. **Streaming obligatorio documentado (ya aplicado).** Sin `onTextDelta`/
   `onThinking`, `ollama-native` usa `/api/chat` sin streaming y undici aborta a
   los 300 s con `fetch failed`, aunque `responseTimeout` sea mayor. Está en
   `README.md`, `docs/AGENT_API_GUIDE.md`, los JSDoc y el `CHANGELOG.md`.
2. **Validador de "archivo único" para tareas web.** Detectar `<link rel="stylesheet">`,
   `<script src>` y `url(http…)` cuando el brief pide autocontenido, y usarlo como
   señal de `autoCorrect` (o como fallo). La salida de LFM3 habría sido marcada
   inmediatamente en vez de puntuarse como aceptable.
3. **Continuación acotada para web truncado (demostrada).** Hoy
   `--retry-truncation` cubre solo `code` y reenvía el prompt completo. Para
   landing pages, reanudar desde el último token con un techo adicional (3072) y
   el mismo `seed` costó 2.288 tokens frente a los 6.144 del primer intento y
   dejó un documento cerrado. `complete_landing_continuation.mjs` demuestra el
   patrón; el empalme necesita una reparación determinista (quitar el duplicado
   del corte) y conviene validar que el modelo no sustituya `<form>` por
   `<div role="form">`.
4. **Captura de salida parcial en el harness.** El script de comparación ya guarda
   `partial.txt` al abortar; conviene meterlo en `diagnosticos` para distinguir
   "corte por tokens" de "timeout de transporte".
5. **Métricas de Ollama más completas.** `normalizeUsagePayload()` expone tokens
   y `timing_ms`, pero no `load_duration`, `eval_duration` ni
   `prompt_eval_duration`. Separarlas permite comparar arranque del modelo frente
   a generación real.
6. **Alias en inglés para diagnósticos nuevos.** `stepDecomposition` ya usa inglés;
   `mejorasAplicadas`/`diagnosticos` siguen en español por compatibilidad. Los
   campos nuevos deberían publicarse en inglés (`appliedImprovements`,
   `diagnostics`) sin tocar los antiguos.
7. **Perfil de runtime para modelos con razonamiento oculto.** La decisión debe
   venir de configuración o de una señal observada, no del nombre del modelo; el
   adaptador la traduce al campo correspondiente (`think:false` en Ollama nativo)
   cuando la tarea no pide razonamiento.

## Conclusión

- **Calidad visual:** gana `qwen3.5:4b` por un margen amplio. Es el único que
  aplica el sistema de diseño pedido y evita el aspecto de plantilla.
- **Velocidad y robustez:** gana `lfm3-omni:2b-q8_0` (3 min 43 s frente a
  27 min 53 s, 8,04 frente a 3,67 tok/s, documento cerrado sin truncamiento).
- **Ninguna salida de una sola llamada es definitiva:** LFM3 entrega la estructura
  pero sin CSS/JS; Qwen entrega el diseño pero se corta antes del formulario.
- **Recomendación práctica:** para landing pages profesionales en esta máquina,
  usar `qwen3.5:4b` con streaming, `think:false` y un techo de ~8k–10k tokens;
  reservar `lfm3-omni:2b-q8_0` para borradores estructurales rápidos. Añadir al
  harness el validador de autocontenido y la continuación acotada convierte ambas
  salidas en entregables sin cambiar el modelo.
- **Para revisar ahora:** abrir
  `tests/e2e/resultados_por_modelo/landing_comparison/qwen3-5-4b/index_continued.html`.
  Es la versión con diseño completo y documento cerrado; las otras dos se
  conservan como evidencia íntegra de cada modelo en una sola llamada.
