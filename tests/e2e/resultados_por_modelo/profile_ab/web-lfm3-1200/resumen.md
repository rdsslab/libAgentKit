# Contraste A/B de perfiles de modelo

- Fecha: 2026-11-29T12:47:52.711Z
- Modelos: lfm3-omni:2b
- Prompts: **held-out**, distintos de los usados por el perfilador.
- Sin perfil: configuración estándar. Con perfil: JSON generado por `tools/profile-model.mjs`.
- Misma temperatura, semilla y presupuesto de tokens en ambas variantes.
- Tareas: web
- Cada tarea tiene un límite de reloj real para que un modelo con razonamiento largo no bloquee la corrida.

## lfm3-omni:2b

- Perfil: `tests/e2e/resultados_por_modelo/perfiles/lfm3-omni_2b.json` · hiddenReasoning=false · guías=2
- Calidad media: **100% → 100%** (+0)
- Modos ejecutados: baseline, profiled · límite por tarea: 180000 ms

| Tarea | Sin perfil | Con perfil | Δ |
| --- | ---: | ---: | ---: |
| web | 100% | 100% | +0 |

Guías aplicadas:
- Call a provided tool directly when needed. If tool calling is unavailable, say so explicitly instead of describing the tool catalog.
- For web pages, return one complete self-contained HTML document with inline CSS and JavaScript and close all root tags.

