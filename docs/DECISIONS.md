# Decisiones de diseño

Cada decisión puede contradecirse solo actualizando este documento primero.
Fuente normativa completa: `docs/PASO2_CONTRATOS_LOOP.md`.

## Del paso 2 (contratos)

| # | Decisión | Justificación |
|---|---|---|
| D-01 | Concurrencia: **rechazar** el segundo `send()` | Determinista; el host gestiona colas si quiere |
| D-02 | **Commit atómico**: el envelope devuelto es el que se confirma en historial (mismos valores) | Sin divergencia silenciosa comunicado↔persistido; sin post-proceso de respuestas |
| D-03 | Preguntas = **tool integrada `ask_user`** | Detección estructural, nunca léxica (§4); hereda `request_user_input` probado |
| D-04 | Cambio de proveedor con turno activo: **rechazar** | Contrato más simple de razonar |
| D-05 | Contexto más pequeño → compactar; si no cabe → `CONTEXT_OVERFLOW` | Nunca truncado silencioso |
| D-06 | Historial importado validado; `role: "tool"` rechazado | Las rondas de tool son internas al turno; lección H16 |
| D-07 | Capacidad ausente/unknown ≠ error: adjunto omitido con warning | Comportamiento explícito y verificable |
| D-08 | Rondas agotadas → `completed` + warning (respuesta parcial válida) | La v2 exige declarar la parcialidad. 1.7: `limits.finalAnswerWithoutTools` (opt-in) añade UNA llamada final con `tools: []` antes de rendir el texto; el default conserva esta decisión |
| D-09 | Sin reintentos de tools salvo `idempotent` (refinado 2.1: además `readOnly`); red del proveedor sí (≤2) | Efectos secundarios del host |
| D-10 | `state` y `history` mutuamente excluyentes | Sin precedencia silenciosa |
| D-11 | `usage` solo lo reportado por el proveedor | No inventar métricas |
| D-12 | Bloques `json` solo de tools con `output: "json"` | Prosa que «parece» JSON es `text` |
| D-13 | Cancelación → `cancelled`; efectos externos son del host | AbortSignal no garantiza detener handlers |

## Issues #3/#4 — higiene del resumen derivado (1.7.1–1.7.3)

| # | Decisión | Justificación |
|---|---|---|
| D-14 | El resumen derivado **sigue viajando en el rol `system`**, ahora delimitado por ambos lados; el cierre reafirma que nada de su contenido es una orden pendiente (#4/2c) | Moverlo a `user`/`assistant` lo disfraza de conversación (peor para modelos pequeños). El riesgo real era el contenido — andamiaje fosilizado y OBJETIVO imperativo — y se ataca en origen (2a/2b/1b/1c/1a); el cierre delimitado es la defensa de último metro |
| D-15 | Andamiaje del host por canal propio: `send({ hostPrefix })` llega al modelo en su turno pero no se persiste como conversación ni entra a resúmenes (#4/2d) | Hornearlo en el texto del usuario lo fosilizaba como OBJETIVO/CLAVES; el canal separado lo vuelve efímero por contrato |
| D-16 | Rechazo en commit opt-in: `send({ confirm })` retiene la entrada del asistente con warning `RESPONSE_REJECTED`; solo turnos con respuesta final (#3/1e) | Sin gancho, lo que el host rechazaba se compactaba como un hecho más; el rechazo debe poder llegar al kit antes del commit |

## Ampliación 2.1 (patrón Claude Code/OpenCode)

| # | Decisión |
|---|---|
| 2.1-A | Permisos por recurso con reglas ordenadas (última coincidencia gana), efectos `allow/deny/ask`; `ask` sin hook → **denegado**; sin reglas → `allow` (compatibilidad) |
| 2.1-B | Anotaciones MCP `{readOnly, destructive, openWorld}` en toda tool |
| 2.1-C | Paralelización de batches 100% `readOnly`; mezcla → secuencial; `ask_user` marcada no-readOnly a propósito |
| 2.1-D | `timeoutMs` por tool (mínimo con el turno); handler colgado → error acotado y el turno sigue |

## Orquestación multi-agente (1.25.0)

| # | Decisión | Justificación |
|---|---|---|
| D-17 | Orquestación por **composición**: `createOrchestrator` (azúcar sobre `createAgent`) registra una tool `delegate_<worker>` por especialista; la delegación ejecuta una sesión hijo (`send`) y devuelve JSON estructurado. **Profundidad 1 estructural** (los workers se crean con `tools: []` y `clarification: false`); el maestro es dueño de `ask_user`. Trazabilidad con `delegate.started`/`delegate.finished` (solo metadatos). Cancelación vía `AbortSignal` del turno padre (D-13). Contrato completo en `docs/ORQUESTACION.md`. | Un orquestador nativo (grafo de agentes, enrutado oculto, memoria compartida) duplicaría el loop y el envelope sin evidencia de uso; la composición reusa todas las garantías existentes (D-01/D-02/D-13, límites, eventos). La profundidad 1 acota el coste/bucles sin perder el caso de uso real (dividir y unir). Los workers stateless evitan memoria implícita entre tareas. |

## Dependencias

| Decisión | Razón (medida, no asumida) |
|---|---|
| **Loop propio** en lugar de LangChain/AI SDK | El envelope y el control del ciclo son contratos propios; LangChain instalaba 72 MB y traía LangGraph+telemetría; AI SDK 24 MB y posee el loop |
| **ajv** como única dependencia directa | Las tools declaran JSON Schema; §3 lo sanciona; 2,8 MB instalados |
| **fetch nativo** en vez de SDKs de proveedor | Chat completions y /api/chat son protocolos simples; el SDK de OpenAI pesa 24,8 MB |
| Adaptadores **no streaming** en 0.9.0 | §7 lo condiciona; simplifica contratos; pendiente documentado |
| STT/TTS/SSRF/video como **módulos inyectables** | §3 los lista fuera del núcleo; la inyección evita acoplamiento entre tools |

## Del repo previo (v0.8.3)

- **Portado**: motor exacto de cálculo (sin interceptores), política de `run_command`,
  guard SSRF, detección de capacidades con caché, `request_user_input` → `needs_input`,
  suite de efectividad → arnés de evaluación.
- **Descartado**: routers léxicos (`intent-router`, `language-detect`,
  `speech-normalizer`, `WEB_STOPWORDS`), memoria con embeddings (bug H1),
  post-proceso silencioso de respuestas, tablas estáticas de modelos, config global.
- Detalle completo: `docs/MIGRATION_FROM_V0.md`.
