# Resultados E2E canónicos

- Fecha: 2026-11-29T15:15:36.225Z
- Core: v0.4.0 (1f4ca57)
- Node: v24.21.0
- Modo: real
- Provider: ollama-native
- Repeticiones: 1 (mediana; rangos en `resultados.json`)
- Temperatura: preset
- Reintento por truncamiento: no
- Descomposición por pasos: no
- Validador de archivo único: no
- Continuación web acotada: sí (3072 tokens)
- Estrategia web desde perfil: per-file (web probe 197203ms (threshold 120000ms), closedDocument=false, selfContained=true)
- Perfil aplicado a la petición: probe (hiddenReasoning=true)
- Guías filtradas por tarea: no
- Solo prueba: P06
- Run ID: web-strategy-qwen-p06-final2

| Modelo | Entorno | Suite | P01 | P02 | P03 | P04 | P05 | P06 | SelfContained |
|---|---|---|---|---|---|---|---|---|---|
| qwen3.5:4b | local | local | — | — | — | — | — | 89% · func 71% | ✗ 3 problema(s) |

Los detalles y artefactos están en `resultados_por_modelo/`.

## Diagnóstico (fallo del modelo vs acción del harness)

- qwen3.5:4b: 2 fallos (modelo 2, harness 0); 0 reparaciones aplicadas.

El detalle por check está en `diagnostico.json` de cada directorio de resultados.
