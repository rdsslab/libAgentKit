# Evaluación real del perfilador de modelos

Fecha: 2026-11-29. Modelos usados: `lfm3-omni:2b` y `qwen3.5:4b` (ambos
disponibles localmente y ya empleados en comparaciones anteriores).

El trabajo se publicó en la release **v0.5.0**; las mediciones se realizaron
sobre el commit base `1f4ca57`.

## 1. Perfiles generados

Comando:

```bash
node tools/profile-model.mjs --model=<modelo> --provider=ollama-native \
  --base-url=http://127.0.0.1:11434 \
  --output=tests/e2e/resultados_por_modelo/perfiles/<slug>.json
```

| Modelo | Perfil | `hiddenReasoning` | Sondas | Guías | Confianza |
| --- | --- | --- | --- | ---: | --- |
| `lfm3-omni:2b` | `perfiles/lfm3-omni_2b.json` | `false` | 7/7 ok | 2 | `complete` |
| `qwen3.5:4b` | `perfiles/qwen3.5_4b.json` | `true` | 7/7 ok | 3 | `complete` |

Hallazgos comunes de las sondas: JSON estricto, formato exacto, código y
recuperación corta OK; llamada nativa de herramientas `false`; HTML sin
dependencias externas pero sin `</html>` cerrado.

### Problema detectado y corregido durante la evaluación

La primera corrida real con `qwen3.5:4b` se colgaba en las sondas posteriores a
`reasoning`: el modelo gastaba el presupuesto en razonamiento oculto. El
perfilador ahora reutiliza el perfil parcial ya medido para las siguientes
sondas, de modo que cada adaptador aplica su default semántico de
no-razonamiento sin escribir campos específicos del proveedor ni mirar el nombre
del modelo. Tras el cambio, las 7 sondas terminan correctamente.

## 2. Contraste A/B con prompts held-out

Script: `tests/e2e/run_profile_ab.mjs`. Los prompts son **distintos** de los del
perfilador para medir guías transferidas, no repetición de sondas. Ambas
variantes usan la misma temperatura, semilla y presupuesto de tokens; cada
tarea tiene un límite de reloj de 45 s.

Resultado agregado:

| Modelo | Sin perfil | Con perfil | Delta |
| --- | ---: | ---: | ---: |
| `lfm3-omni:2b` | 81% | 81% | 0 |
| `qwen3.5:4b` | 11% | 81% | **+70** |

Detalle por tarea:

| Modelo | Tarea | Sin perfil | Con perfil |
| --- | --- | ---: | ---: |
| `lfm3-omni:2b` | JSON | 100% | 100% |
| `lfm3-omni:2b` | Instrucción exacta | 100% | 100% |
| `lfm3-omni:2b` | Herramienta | 50% | 50% |
| `lfm3-omni:2b` | HTML autocontenido | 33% | 33% |
| `lfm3-omni:2b` | Código JS | 100% | 100% |
| `lfm3-omni:2b` | Recuperación corta | 100% | 100% |
| `qwen3.5:4b` | JSON | 33% | 100% |
| `qwen3.5:4b` | Instrucción exacta | 0% | 100% |
| `qwen3.5:4b` | Herramienta | 0% | 50% |
| `qwen3.5:4b` | HTML autocontenido | 33% | 33% |
| `qwen3.5:4b` | Código JS | 0% | 100% |
| `qwen3.5:4b` | Recuperación corta | 0% | 100% |

Artefactos:

- Resumen: `tests/e2e/resultados_por_modelo/profile_ab/final-dos-modelos/resumen.md`
- Detalle completo (textos, checks, errores, señales y consumo):
  `tests/e2e/resultados_por_modelo/profile_ab/final-dos-modelos/resultados.json`

## 3. Interpretación

- **`qwen3.5:4b`**: sin perfil, el razonamiento oculto consumió la respuesta:
  JSON, herramientas, código y recuperación quedaron vacíos o agotaron el
  tiempo; en los casos que devolvieron texto había 116–255 caracteres de
  señal de razonamiento y 0 caracteres visibles. Con el perfil, el default
  semántico `hiddenReasoning: true` se traduce en `think: false` para tareas no
  de razonamiento: las respuestas visibles vuelven y la calidad media sube de
  11% a 81%. Ésta es la mejora más clara y directamente atribuible al perfil.
- **`lfm3-omni:2b`**: no hay regresión (81% → 81%). Ya no tiene razonamiento
  oculto que eliminar. Las dos limitaciones medidas por el perfil (llamada de
  herramientas y cierre de `</html>`) no se corrigen sólo con guías de system
  en este modelo de 2 B: siguen en 50% y 33%. Es una conclusión útil: el
  perfil reporta la limitación con precisión, pero no la convierte en una
  reparación del harness.
- **HTML**: el 33% inicial fue un artefacto de mi límite de 45 s y del
  presupuesto de 768 tokens usado en la comparación. Con el presupuesto canónico
  local (1200 tokens), `lfm3-omni:2b` pasa a **100% → 100%** en 75–80 s.
  `qwen3.5:4b` sigue sin terminar el documento monolítico antes de 300 s, así
  que ahí el cuello es de latencia, no de calidad: corresponde usar la
  generación `por-archivo` de la suite canónica, no culpabilizar al perfil.
  Detalle: `profile_ab/web-lfm3-1200/` y `profile_ab/web-qwen-1200/`.

## 4. Validación técnica

- `npm test`: **215/215**.
- `node --check`: limpio en `src/utils/model-profiler.js`,
  `src/utils/runtime-profile.js`, `src/agent.js`,
  `src/utils/harness-improvements.js`, `tools/profile-model.mjs`,
  `tests/model-profiler.test.js`, `tests/e2e/run_profile_ab.mjs` y
  `tests/e2e/run_canonical.mjs`.
- `git diff --check`: limpio.
- Los perfiles JSON se cargaron con `parseRuntimeProfile()` y las guías se
  inyectaron una sola vez en el system prompt durante las corridas reales.
- No se hicieron commits ni pushes.

## 5. Ajuste aplicado: puente textual de herramientas

El perfil reporta `tools.nativeToolCall: false` en ambos modelos. Se añadió la
opción explícita `askAgent({ toolCallFallback: true })`: el harness inyecta un
protocolo `TOOL_CALL:<tool>:<json>`, ejecuta el handler ya asegurado por
capabilities y registra `toolExecutions[].viaTextFallback`. El parser acepta
también variantes tolerantes (`TOOL_CALL:<echo>:HOLA-987`, `echo:{...}`).

Resultado con `--tasks=tools --tool-call-fallback`:

| Modelo | Sin perfil | Con perfil + fallback |
| --- | ---: | ---: |
| `lfm3-omni:2b` | 100% | 100% |
| `qwen3.5:4b` | 0% | **100%** |

Detalle: `profile_ab/tools-fallback-v3/`. Sin la opción, el comportamiento
sigue siendo el baseline original.

## 6. Ajuste aplicado: guías filtradas por tarea

`resolveRuntimeGuidance()` acepta `{ taskScoped, taskType, tags }`. Los perfiles
nuevos guardan `guidance.byTaskType`; los guardados antes usan firmas
deterministas de las líneas generadas. `askAgent()` solo filtra cuando se pasa
`taskScopedGuidance: true` (y opcionalmente `guidanceTags`).

A/B held-out sin web ni herramientas:

| Modelo | Sin perfil | Con perfil + guías filtradas |
| --- | ---: | ---: |
| `lfm3-omni:2b` | 100% | 100% |
| `qwen3.5:4b` | 8% | **100%** |

Detalle: `profile_ab/task-scoped-guidance-v2/`. La primera corrida mostró una
colisión real: el tag `js` se usaba tanto para JavaScript como para el bloque
JS de una web, y filtró la guía web dentro de una tarea de código de lfm3. Se
corrigió con un tag separado `web-js`; la repetición quedó en 100% para ambos.

## 7. Ajuste aplicado: estrategia `web` desde el perfil

`resolveWebStrategy()` deriva la estrategia de `measurements.web` sin mirar el
nombre del modelo:

- `durationMs > 120000` (configurable) → generación `por-archivo`, 768 tokens y
  300 s por archivo.
- `closedDocument: false` → continuación acotada.
- `selfContained: false` → validación de archivo único. Solo en ese caso; un
  documento sin `</html>` no implica que falte autocontención.

Se activa con `enhancedAskAgent({ profileWebStrategy: true })` o con
`--profile=<json> --profile-web-strategy` en la suite canónica. El perfil
también se pasa a la petición, y `--provider=ollama-native` es necesario para
que el adaptador traduzca `hiddenReasoning` a `think:false`.

P06 de `qwen3.5:4b` con `--only=P06 --provider=ollama-native`:

| Variante | Calidad | Funcional | Bloques | Duración |
| --- | ---: | ---: | ---: | ---: |
| Sin perfil | 0% | 0% | 0/3 | 180 s |
| Con perfil + estrategia | 89% | **71%** | 3/3 | 566 s |

Detalle: `canonico_local__nativo__web-strategy-qwen-p06-baseline__local__qwen3.5_4b/`
y `canonico_local__nativo__web-strategy-qwen-p06-final2__local__qwen3.5_4b/`.
El perfil de lfm3 no cruza el umbral de latencia, así que mantiene generación
`single`: P06 quedó en 83% de calidad y 86% funcional, con un único fallo del
modelo (le faltó enlazar `script.js`), no del harness.

Las dos opciones nuevas siguen siendo opt-in; sin ellas, los baselines no
cambian.
