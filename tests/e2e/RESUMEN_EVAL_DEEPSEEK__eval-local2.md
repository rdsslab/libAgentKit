# Resultados E2E canónicos

- Fecha: 2026-11-28T13:17:07.169Z
- Core: v0.4.0 (1f4ca57)
- Node: v24.21.0
- Modo: real
- Provider: ollama
- Repeticiones: 1 (mediana; rangos en `resultados.json`)
- Temperatura: 0
- Run ID: eval-local2

| Modelo | Entorno | Suite | P01 | P02 | P03 | P04 | P05 | P06 |
|---|---|---|---|---|---|---|---|---|
| deepseek-r1:1.5b | local | local | ✓ 26027ms [26027–26027ms] | ip:✗ web:✗ | ✓ sin memoria | compact/olvidó | 75% · func 0% | 56% · func 57% · js truncado |

Los detalles y artefactos están en `resultados_por_modelo/`.
