# Replay del harness sobre artefactos guardados

- Fecha: 2026-11-28T21:34:15.401Z
- Sin llamadas al modelo: se re-puntuan las respuestas crudas con las reglas actuales.
- Run ID: eval-local

| Modelo | Prueba | Calidad (antes → ahora) | Funcional (antes → ahora) | Cambios | Señales |
|---|---|---|---|---|---|
| lfm3-omni:2b | P05/javascript | 75 → 75 | 100 → 100 | — | — |
| lfm3-omni:2b | P05/python | 75 → 75 | 100 → 100 | — | — |
| lfm3-omni:2b | P06/landing | 83 → 83 | 57 → 86 | +js_referencia_dom:✓, +selectores_coinciden:✓, -js_referencia_ids, -ids_coinciden | — |
| lfm3-omni:2b | P05/javascript | 75 → 75 | 100 → 100 | — | — |
| lfm3-omni:2b | P05/python | 75 → 75 | 100 → 100 | — | — |
| lfm3-omni:2b | P06/landing | 83 → 83 | 86 → 86 | — | — |
| deepseek-r1:1.5b | P05/javascript | 75 → 75 | 0 → 0 | — | llaves_sin_cerrar |
| deepseek-r1:1.5b | P05/python | 75 → 75 | 0 → 0 | — | — |
| deepseek-r1:1.5b | P06/landing | 43 → 56 | 29 → 57 | +js_referencia_dom:✓, +selectores_coinciden:✓, -js_referencia_ids, -ids_coinciden | js_truncado |
| deepseek-r1:1.5b | P05/javascript | 75 → 75 | 0 → 0 | — | llaves_sin_cerrar |
| deepseek-r1:1.5b | P05/python | 75 → 75 | 0 → 0 | — | — |
| deepseek-r1:1.5b | P06/landing | 56 → 56 | 57 → 57 | — | js_truncado |
| qwen2.5-coder:3b | P05/javascript | 75 → 100 | 0 → 100 | +email_valido:✓, +email_con_punto_y_tag:✓, +sin_arroba:✓, +sin_dominio_punto:✓, +vacio:✓, +con_espacio:✓, -ejecucion | ejemplos_recortados |
| qwen2.5-coder:3b | P05/python | 100 → 100 | 50 → 100 | archivo_existente:✗→✓ | — |
| qwen2.5-coder:3b | P06/landing | 87 → 87 | 100 → 100 | +js_referencia_dom:✓, +selectores_coinciden:✓, -js_referencia_ids, -ids_coinciden | — |
| qwen2.5-coder:3b | P05/javascript | 100 → 100 | 100 → 100 | — | — |
| qwen2.5-coder:3b | P05/python | 100 → 100 | 100 → 100 | — | — |
| qwen2.5-coder:3b | P06/landing | 87 → 87 | 100 → 100 | — | — |
