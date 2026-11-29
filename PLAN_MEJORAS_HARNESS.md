# Plan de implementación: mejoras del harness derivadas de la comparación de landing pages

Este plan convierte las recomendaciones de
[`tests/e2e/RESUMEN_LANDING_COMPARISON.md`](tests/e2e/RESUMEN_LANDING_COMPARISON.md)
en trabajo secuencial. Todos los identificadores nuevos (funciones, variables,
parámetros, campos y flags) están en inglés. Nada se activa por defecto salvo que
se indique lo contrario, para no alterar los baselines.

## Estado inicial

| ID | Recomendación | Estado |
|---|---|---|
| R1 | Documentar el límite de 300 s de `ollama-native` sin streaming | **Hecho**: `README.md`, `docs/AGENT_API_GUIDE.md`, JSDoc y `CHANGELOG.md` |
| R2 | Validador de "archivo único" para tareas web | **Hecho**: `web-self-contained.js`, preset `webSelfContained`, `--require-self-contained` |
| R3 | Continuación acotada para web truncado | **Hecho**: `response-continuation.js`, `--continue-web`, `--max-continuation-tokens=N` |
| R4 | Captura de salida parcial en diagnósticos | **Hecho**: `streamedOutput` con `chars`, `preview` y `truncatedBy` |
| R5 | Métricas de Ollama más completas | **Hecho**: `usage.timing` con load/prompt-eval/eval en ms |
| R6 | Alias en inglés para diagnósticos nuevos | **Hecho**: `diagnostics`, `appliedImprovements`, `attempts` + claves de caché |
| R7 | Perfil de capacidades disponible antes del primer prompt | **Hecho**: `runtime-profile.js`, detector registry, `AgentSession.setProvider()`/`profileModel()`; sin lógica por nombre de modelo |

## Principios

1. **Opt-in primero.** Los cambios de comportamiento (R2, R3) se activan con
   parámetros o flags explícitos. R7 es explícito por configuración/detector; la
   sonda previa es opcional. R4, R5 y R6 son aditivos y no cambian respuestas.
2. **Sin compatibilidad innecesaria, pero sin romper Called API.** Se añaden alias
   en inglés; los campos en español existentes se conservan en esta versión y se
   marcan como legacy para la siguiente major.
3. **Un helper inyectable por decisión.** Igual que `debeReintentarPorTruncamiento()`,
   cada política nueva expone una función sustituible por el host.
4. **El modelo y el harness se miden por separado.** Toda reparación se registra en
   `appliedImprovements`, nunca se atribuye al modelo.

---

## Fase 1 — Observabilidad (R4 + R5)

**Prioridad:** P1 · **Esfuerzo:** 0,5 día · **Riesgo:** bajo · **Cambia respuestas:** no

### Objetivos

- Distinguir "corte por tokens" de "timeout de transporte" sin leer logs.
- Separar carga del modelo, evaluación del prompt y generación real.

### Cambios

| Archivo | Cambio |
|---|---|
| `src/ia.js` | Extender `normalizeUsagePayload()` y `mergeUsageSamples()` con `loadDurationMs`, `promptEvalDurationMs`, `evalDurationMs` dentro de `usage.timing`. Leer `load_duration`, `prompt_eval_duration`, `eval_duration` de la respuesta nativa de Ollama. |
| `src/ia.js` | Añadir `streamedOutput` al envelope cuando exista un observador: `{ chars, preview, truncatedBy: "tokens" \| "transport" \| null }`. `preview` se limita a 512 caracteres para no inflar artefactos. |
| `src/agent.js` | Propagar `streamedOutput` en `diagnostics` y en el envelope de `askAgent()`. |
| `src/utils/harness-improvements.js` | Incluir `streamedOutput` en `diagnosticos` y en el alias `diagnostics` (R6). |

### API nueva

```js
usage.timing = {
  loadDurationMs,          // number | null
  promptEvalDurationMs,    // number | null
  evalDurationMs,          // number | null
};

diagnostics.streamedOutput = {
  chars,                   // number
  preview,                 // string <= 512 chars
  truncatedBy,             // "tokens" | "transport" | null
};
```

### Criterios de aceptación

- Con un provider falso que emite `usage: { eval_count: 10, eval_duration: 2e9 }`,
  `usage.timing.evalDurationMs === 2000` y `tokens_per_second === 5`.
- Un abort por `AbortController` deja `truncatedBy: "transport"`; un
  `finish_reason: "length"` deja `truncatedBy: "tokens"`.
- `npm test` sigue en verde y `createCacheKey()` no incluye `streamedOutput`.

---

## Fase 2 — Validador web de autocontenido (R2)

**Prioridad:** P1 · **Esfuerzo:** 1 día · **Riesgo:** medio · **Cambia respuestas:** solo si se activa

### Objetivos

- Detectar inmediatamente salidas como la de LFM3: `<link rel="stylesheet">`,
  `<script src>` o `url(http…)` cuando el brief exige un único archivo.
- Reutilizar el mismo validador en `enhancedAskAgent()` y en el runner canónico.

### Cambios

| Archivo | Cambio |
|---|---|
| `src/utils/web-self-contained.js` | **Nuevo.** `validateSelfContainedWeb(text, options)` → `{ ok, problems }`. Ignora el namespace `http://www.w3.org/2000/svg`, `data:` y `blob:`. Opciones: `allowInlineSvg`, `allowExternalUrls`. |
| `src/utils/validator-registry.js` | Registrar `singleFileWeb` en `VALIDATOR_PRESETS` bajo `webSelfContained`. |
| `src/utils/harness-improvements.js` | Aceptar `requireSelfContained = false`. Si es `true` y `taskType === "web"`, añadir el validador a la lista inyectable y alimentar `autoCorrect` con sus `problems`. Registrar `self_contained_ok` o `self_contained_failed` en `appliedImprovements`. |
| `tests/e2e/run_canonical.mjs` | Flag `--require-self-contained` (off por defecto) y columna `selfContained` en el resumen Markdown. |
| `tests/harness.test.js` | Casos con la salida real de LFM3 y con SVG namespace permitido. |

### API nueva

```js
enhancedAskAgent({
  taskType: "web",
  requireSelfContained: true,
  validatorPreset: "webSelfContained",
});
```

### Criterios de aceptación

- La salida guardada de `lfm3-omni-2b-q8_0/index.html` produce
  `problems: ["external stylesheet: style.css", "external script: script.js"]`.
- La salida de `qwen3-5-4b/index_continued.html` pasa (el `xmlns` del SVG no cuenta).
- Sin `--require-self-contained`, el runner reproduce los scores actuales byte a byte.

---

## Fase 3 — Continuación acotada para web (R3)

**Prioridad:** P1 · **Esfuerzo:** 1,5 días · **Riesgo:** medio-alto · **Cambia respuestas:** solo si se activa

### Objetivos

- Generalizar `complete_landing_continuation.mjs` a un helper reutilizable.
- Evitar repetir 6144 tokens cuando solo faltan ~2000.

### Cambios

| Archivo | Cambio |
|---|---|
| `src/utils/response-continuation.js` | **Nuevo.** `shouldContinueWeb()`, `createContinuationMessages()`, `repairContinuationJoin()`, `continueWebAnswer()` con `fetchImpl` inyectable. Un solo continue por respuesta, `maxContinuationTokens = 3072` por defecto, mismo `seed` y mismo proveedor. |
| `src/utils/response-continuation.js` | `repairContinuationJoin()` elimina el duplicado en la frontera solo cuando los últimos 40 chars del partial reaparecen al inicio de la continuación. No reescribe contenido legítimo. |
| `src/utils/harness-improvements.js` | Opción `continueWebTruncation = false`. Cuando `taskType === "web"` y `truncatedBy === "tokens"`, construir el mensaje de continuación y concatenar. Registrar `web_continuation:+3072` en `appliedImprovements`. |
| `src/utils/e2e-helpers.js` | Extender `debeReintentarPorTruncamiento()` con `mode: "retry" \| "continue"`, sin cambiar el default `retry` de código. |
| `tests/e2e/run_canonical.mjs` | Flags `--continue-web`, `--max-continuation-tokens=N` (off por defecto); metadatos `continueWeb` y `maxContinuationTokens`. |
| `tests/harness.test.js` | Partial sintético con duplicado en el empalme; aserción de un solo continue y de tope de tokens. |

### API nueva

```js
enhancedAskAgent({
  taskType: "web",
  continueWebTruncation: true,
  maxContinuationTokens: 3072,
});

createContinuationMessages(partialText, originalMessages, instruction)
repairContinuationJoin(partialText, continuationText)
```

### Criterios de aceptación

- Con el partial real de Qwen, el resultado cierra `</html>`, conserva el testimonio
  y contiene `<form>` (no `<div role="form">`).
- El total de tokens contabilizados es `6144 + ≤3072`, nunca el doble del prompt
  completo.
- El flag desactivado no cambia `metrics.json` ni los scores existentes.

### Riesgo mitigado

El modelo sustituyó `<form>` por `<div role="form">`; añadir
`normalizeRoleForm()` como reparación determinista **solo** si el HTML final tiene
`[role="form"]` sin `<form>` y el JavaScript referencia `checkValidity()`.

---

## Fase 4 — Alias en inglés (R6)

**Prioridad:** P2 · **Esfuerzo:** 0,5 día · **Riesgo:** bajo · **Cambia respuestas:** no

### Objetivos

- Que el API público nuevo sea consistente con `stepDecomposition`,
  `decomposeIntoTasks` y `getDecompositionPrompt()`.

### Cambios

| Archivo | Cambio |
|---|---|
| `src/utils/harness-improvements.js` | Añadir al resultado `diagnostics` (alias de `diagnosticos`), `appliedImprovements` (alias de `mejorasAplicadas`) y `attempts` (alias de `intentos`). Mantener los campos antiguos. |
| `src/index.js` | Exportar los tipos/JSDoc de los alias nuevos si aplica; no cambiar exports existentes. |
| `README.md` | Sección "Diagnostics" con la forma inglesa y nota de legacy. |
| `tests/harness.test.js` | Aserción de igualdad entre alias y campos antiguos. |

### Criterios de aceptación

- `result.diagnostics === result.diagnosticos` y
  `result.appliedImprovements === result.mejorasAplicadas` por referencia.
- `createCacheKey()` sigue sin depender de los alias.

---

## Fase 5 — Perfil de runtime antes del primer prompt (R7)

**Prioridad:** P2 · **Esfuerzo:** 0,5 día · **Riesgo:** medio · **Cambia respuestas:** solo con perfil explícito, detector o señal observada

### Objetivos

- Tener un perfil de capacidades/limitaciones al instanciar la sesión o al cambiar
  de proveedor/modelo, sin inferir nada del nombre del modelo.
- Separar la decisión semántica (`reasoning`) del campo de cableado de cada
  adaptador (`think` en Ollama nativo).

### Cambios

| Archivo | Cambio |
|---|---|
| `src/utils/runtime-profile.js` | **Nuevo.** `resolveRuntimeProfile()`, `resolveRuntimeDefaults()`, `detectHiddenReasoning()`, `probeRuntimeProfile()` y registry de detectores. Precedencia: `provider.runtime` → detector → señales observadas → defaults por adaptador. |
| `src/ia.js` | Hilo `runtimeProfile`/`runtimeSignals` hasta el adaptador; `OllamaNativeAdapter` traduce el default semántico a `think`. Eliminado `model-runtime-defaults.js`. |
| `src/session.js` | Perfil calculado en el constructor, refrescado por `setProvider()` y por override de turno; `profileModel()` y `runtimeProfiling.probe` opcionales. |
| `src/utils/model-profiler.js`, `tools/profile-model.mjs` | **Nuevo.** Sondas acotadas y CLI explícita que escriben un perfil JSON con medidas y guías; `parseRuntimeProfile()` lo carga en `runtimeProfile` o `provider.runtime`. Ninguna sonda corre en `npm test`. |
| `src/index.js` | Exporta la API genérica y del perfilador; `isQwen35()` / `resolveThinkOption()` desaparecen sin alias. |
| `tests/harness.test.js`, `tests/session.test.js`, `tests/model-profiler.test.js` | Configuración explícita, detector registrado, señales observadas, modelos desconocidos, excepción `reasoning` y perfilador cargable. |

### Criterios de aceptación

- `session.runtimeProfile` existe inmediatamente después de `new AgentSession()`.
- `setProvider()` refresca el perfil antes de cualquier prompt posterior.
- Sin `runtimeProfiling.probe` no hay llamadas extra al proveedor.
- Un llamador que pide `think:true` conserva el razonamiento.
- `node tools/profile-model.mjs --model=...` ejecuta sólo las sondas pedidas,
  registra fallos por sonda y escribe un JSON que `parseRuntimeProfile()` puede
  cargar sin inferir nada del nombre del modelo.

---

## Fase 6 — Validación y cierre

**Prioridad:** P1 · **Esfuerzo:** 0,5 día · **Depende de:** fases 1–5

1. `npm test` — objetivo 190+/190 (los tests nuevos de las fases 1–5 y del
   perfilador y puente textual). **Resultado: 215/215.**
2. `node --check` en todos los JS/MJS tocados y `git diff --check`.
   **Resultado: limpio.**
3. Replay sin modelo (ejecutado con los 3 directorios explícitos; el comando con
   comodín debe expandir los mismos 3):
   `node tests/e2e/run_canonical.mjs --replay=resultados_por_modelo/canonico_local__eval-local__local__* --output=RESUMEN_REPLAY_MEJORAS.md --run-id=mejoras-harness`.
   **Resultado:** `RESUMEN_REPLAY_MEJORAS__mejoras-harness.md`; gains funcionales
   de +29 (lfm3 P06), +28 (deepseek P06) y +100 (qwen2.5-coder P05 JS).
4. Corrida real corta con flags activados: se ejecutó `--suite=quality` con
   `lfm3-omni:2b` (no `q8_0`, que no está en la lista de targets del runner) y
   los tres flags. **Resultado: 75% · func 100%, 0 fallos**, metadata correcto.
   La suite local completa no se repitió: la primera landing con Qwen tardó
   ~28 min y el objetivo era medir el harness, no volver a comparar modelos.
5. Actualizar `MEJORAS_HARNESS_FINAL.md` con una §12.10 y el `CHANGELOG.md`.
   **Hecho**, junto con `README.md` y `tests/e2e/RESUMEN_MEJORAS_MEDICION.md`.

### Definition of done

- [x] Ningún flag nuevo cambia un baseline al estar desactivado (tests y smoke).
- [x] Toda reparación aparece en `appliedImprovements`, nunca como mérito del modelo.
- [x] Los artefactos de la comparación siguen disponibles para auditoría.
- [x] La documentación explica streaming, 300 s, `think` y continuación antes de la primera corrida larga.
- [x] Commit y push realizados tras petición explícita (release v0.5.0).

## Orden recomendado

`R1 (hecho) → R4/R5 → R2 → R3 → R6 → R7 → validación`

R4 y R5 van primero porque hacen visibles los datos que R2 y R3 necesitan para
decidir; R6 y R7 son limpieza de API y se pueden hacer en paralelo al final.
