# Resultados E2E canónicos

- Fecha: 2026-11-29T14:17:13.399Z
- Core: v0.4.0 (1f4ca57)
- Node: v24.21.0
- Modo: real
- Provider: ollama
- Repeticiones: 1 (mediana; rangos en `resultados.json`)
- Temperatura: preset
- Reintento por truncamiento: no
- Descomposición por pasos: no
- Validador de archivo único: no
- Continuación web acotada: sí (3072 tokens)
- Estrategia web desde perfil: single (web probe 74311ms (threshold 120000ms), closedDocument=false, selfContained=true)
- Run ID: web-strategy-lfm3-v2

| Modelo | Entorno | Suite | P01 | P02 | P03 | P04 | P05 | P06 | SelfContained |
|---|---|---|---|---|---|---|---|---|---|
| lfm3-omni:2b | local | local | ✓ 5178ms [5178–5178ms] | ip:✓ web:✓ | ✓ memoria | compact/recuerda | 75% · func 100% | 83% · func 86% | ✗ 1 problema(s) |

Los detalles y artefactos están en `resultados_por_modelo/`.

## Diagnóstico (fallo del modelo vs acción del harness)

- lfm3-omni:2b: 1 fallos (modelo 1, harness 0); 0 reparaciones aplicadas.

El detalle por check está en `diagnostico.json` de cada directorio de resultados.
