# Resultados E2E canónicos

- Fecha: 2026-11-28T21:16:41.451Z
- Core: v0.4.0 (1f4ca57)
- Node: v24.21.0
- Modo: real
- Provider: ollama
- Repeticiones: 1 (mediana; rangos en `resultados.json`)
- Temperatura: 0
- Reintento por truncamiento: sí (1 reintento, 2× tokens, máx. 8192)
- Run ID: eval-retry

| Modelo | Entorno | Suite | P01 | P02 | P03 | P04 | P05 | P06 |
|---|---|---|---|---|---|---|---|---|
| deepseek-r1:1.5b | local | local | ✓ 28920ms [28920–28920ms] | ip:✗ web:✗ | ✓ sin memoria | compact/olvidó | 63% · func 0% | 56% · func 57% · js truncado |

Los detalles y artefactos están en `resultados_por_modelo/`.

## Diagnóstico (fallo del modelo vs acción del harness)

- deepseek-r1:1.5b: 8 fallos (modelo 8, harness 0); 2 reparaciones aplicadas.

El detalle por check está en `diagnostico.json` de cada directorio de resultados.
