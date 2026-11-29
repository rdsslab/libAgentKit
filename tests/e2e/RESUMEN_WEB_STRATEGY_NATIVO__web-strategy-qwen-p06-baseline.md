# Resultados E2E canónicos

- Fecha: 2026-11-29T15:25:08.827Z
- Core: v0.4.0 (1f4ca57)
- Node: v24.21.0
- Modo: real
- Provider: ollama-native
- Repeticiones: 1 (mediana; rangos en `resultados.json`)
- Temperatura: preset
- Reintento por truncamiento: no
- Descomposición por pasos: no
- Validador de archivo único: no
- Continuación web acotada: no
- Estrategia web desde perfil: no
- Perfil aplicado a la petición: no
- Guías filtradas por tarea: no
- Solo prueba: P06
- Run ID: web-strategy-qwen-p06-baseline

| Modelo | Entorno | Suite | P01 | P02 | P03 | P04 | P05 | P06 |
|---|---|---|---|---|---|---|---|---|
| qwen3.5:4b | local | local | — | — | — | — | — | 0% · func 0% |

Los detalles y artefactos están en `resultados_por_modelo/`.

## Diagnóstico (fallo del modelo vs acción del harness)

- qwen3.5:4b: 7 fallos (modelo 7, harness 0); 0 reparaciones aplicadas.

El detalle por check está en `diagnostico.json` de cada directorio de resultados.
