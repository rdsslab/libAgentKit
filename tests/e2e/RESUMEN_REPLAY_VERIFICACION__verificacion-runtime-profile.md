# Replay del harness sobre artefactos guardados

- Fecha: 2026-11-29T11:29:02.087Z
- Sin llamadas al modelo: se re-puntuan las respuestas crudas con las reglas actuales.
- Run ID: verificacion-runtime-profile

| Modelo | Prueba | Calidad (antes → ahora) | Funcional (antes → ahora) | Cambios | Señales |
|---|---|---|---|---|---|
| lfm3-omni:2b | P05/javascript | 75 → 75 | 100 → 100 | — | — |
| lfm3-omni:2b | P05/python | 75 → 75 | 100 → 100 | — | — |
| lfm3-omni:2b | P06/landing | 83 → 83 | 86 → 86 | — | — |
| deepseek-r1:1.5b | P05/javascript | 75 → 75 | 0 → 0 | — | llaves_sin_cerrar |
| deepseek-r1:1.5b | P05/python | 75 → 75 | 0 → 0 | — | — |
| deepseek-r1:1.5b | P06/landing | 56 → 56 | 57 → 57 | — | js_truncado |
| qwen2.5-coder:3b | P05/javascript | 100 → 100 | 100 → 100 | — | — |
| qwen2.5-coder:3b | P05/python | 100 → 100 | 100 → 100 | — | — |
| qwen2.5-coder:3b | P06/landing | 87 → 87 | 100 → 100 | — | — |
