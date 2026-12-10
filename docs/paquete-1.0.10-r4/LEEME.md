# Paquete 1.0.10-r4 — libAgentKit

Segunda pasada del arnés de evaluación, a partir de lo que dejó la primera
corrida con modelos reales (4 modelos locales, 2026-12-10). **No toca código de
producción**: `src/` y `tools/` quedan igual y `core.v2` sigue siendo la
referencia del gate.

## Contenido

```
apply.sh                     aplica los parches (idempotente, con 5 evidencias)
run-tests.sh                 batería de pruebas (--live para la matriz de modelos)
GUIA-AGENTE.md               instrucciones para el agente que implementa y prueba
1-parches/0001..0003.patch   commits en serie sobre 27ff704, con git am
SHA256SUMS                   huellas de todo lo anterior
```

## Uso rápido

```bash
git worktree add ../limpio 27ff704 && cd ../limpio
bash /ruta/al/paquete/apply.sh
bash /ruta/al/paquete/run-tests.sh                 # ~2 min, sin modelos
bash /ruta/al/paquete/run-tests.sh --live --repeat 3
```

## Qué arregla

| Problema real (visto en los datos) | Arreglo |
|---|---|
| `requires: ["vision"]` se ignoraba y los casos de visión fallaban en modelos que no ven | la capacidad se pregunta al proveedor; el caso se **omite con motivo** |
| El `p95` de las 4 baselines era el timeout (300 000 ms) | los timeouts van aparte: `timeouts`, `timedOutCases`, `p95WithTimeoutsMs` |
| Baselines con 9 y con 11 casos ejecutados se comparaban como iguales | `environment` + `executed` en métricas y baseline; el gate dice **NO CONCLUYENTE** si cambia (`--strict` para forzar) |
| El gate no miraba el `repeat` | aviso, `--require-same-repeat`, `noisy` en la baseline |
| Una URL citada dentro del bloque json contaba como «no citó» | check `contentOrJsonMatches` |
| Un fallo de transcripción (whisper) se leía como fallo del modelo | `metrics.cases[].metrics.components` → `chat` / `tools` / `stt` |

Detalle completo, veredicto de los 7 hallazgos propuestos para `core.v3` y orden
para re-fijar baselines: `docs/revision-r3.md` (dentro del repo tras aplicar).

## Antes de creer a una matriz

- Fija baselines con `--repeat 3` y **el mismo entorno** para todos los modelos.
- No compares `passRate` entre modelos que ejecutaron distinto número de casos.
- Un `fail` en `live.web.*` puede ser «citó donde no mirábamos»; uno en
  `live.video.*+stt` puede ser whisper, no el modelo.
