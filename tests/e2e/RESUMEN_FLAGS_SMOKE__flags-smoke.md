# Resultados E2E canónicos

- Fecha: 2026-11-29T04:14:53.589Z
- Core: v0.4.0 (1f4ca57)
- Node: v24.21.0
- Modo: real
- Provider: ollama
- Repeticiones: 1 (mediana; rangos en `resultados.json`)
- Temperatura: preset
- Reintento por truncamiento: no
- Descomposición por pasos: no
- Validador de archivo único: sí
- Continuación web acotada: sí (3072 tokens)
- Run ID: flags-smoke

| Modelo | Entorno | Suite | P01 | P02 | P03 | P04 | P05 | P06 | SelfContained |
|---|---|---|---|---|---|---|---|---|---|
| lfm3-omni:2b | local | quality | — | — | — | — | 75% · func 100% | — | — |

Los detalles y artefactos están en `resultados_por_modelo/`.

## Diagnóstico (fallo del modelo vs acción del harness)

- lfm3-omni:2b: 0 fallos (modelo 0, harness 0); 0 reparaciones aplicadas.

El detalle por check está en `diagnostico.json` de cada directorio de resultados.
