# Contraste A/B de perfiles de modelo

- Fecha: 2026-11-29T14:09:32.151Z
- Modelos: lfm3-omni:2b, qwen3.5:4b
- Prompts: **held-out**, distintos de los usados por el perfilador.
- Sin perfil: configuración estándar. Con perfil: JSON generado por `tools/profile-model.mjs`.
- Misma temperatura, semilla y presupuesto de tokens en ambas variantes.
- Tareas: json, instruction, code, context
- Puente textual de herramientas: desactivado
- Guías filtradas por tarea: activado
- Cada tarea tiene un límite de reloj real para que un modelo con razonamiento largo no bloquee la corrida.

## lfm3-omni:2b

- Perfil: `tests/e2e/resultados_por_modelo/perfiles/lfm3-omni_2b.json` · hiddenReasoning=false · guías=2
- Calidad media: **100% → 100%** (+0)
- Modos ejecutados: baseline, profiled · límite por tarea: 60000 ms

| Tarea | Sin perfil | Con perfil | Δ |
| --- | ---: | ---: | ---: |
| json | 100% | 100% | +0 |
| instruction | 100% | 100% | +0 |
| code | 100% | 100% | +0 |
| context | 100% | 100% | +0 |

Guías aplicadas:
- Call a provided tool directly when needed. If tool calling is unavailable, say so explicitly instead of describing the tool catalog.
- For web pages, return one complete self-contained HTML document with inline CSS and JavaScript and close all root tags.

## qwen3.5:4b

- Perfil: `tests/e2e/resultados_por_modelo/perfiles/qwen3.5_4b.json` · hiddenReasoning=true · guías=3
- Calidad media: **8% → 100%** (+92)
- Modos ejecutados: baseline, profiled · límite por tarea: 60000 ms

| Tarea | Sin perfil | Con perfil | Δ |
| --- | ---: | ---: | ---: |
| json | 33% | 100% | +67 |
| instruction | 0% | 100% | +100 |
| code | 0% | 100% | +100 |
| context | 0% | 100% | +100 |

Guías aplicadas:
- For short non-reasoning tasks, answer directly and do not spend the output budget on hidden deliberation.
- Call a provided tool directly when needed. If tool calling is unavailable, say so explicitly instead of describing the tool catalog.
- For web pages, return one complete self-contained HTML document with inline CSS and JavaScript and close all root tags.

