# Orquestación multi-agente (maestro + especialistas delegados)

> Público: hosts humanos **y** agentes de IA que integren este kit. Esta guía
> es la fuente de verdad del contrato; `docs/DECISIONS.md` (D-17) la respalda.

## Qué es

Un **agente maestro** recibe la tarea, la divide y **delega subtareas** a
**agentes especialistas (workers)**, cada uno con su propio modelo/provider.
La delegación es una *tool* más: el maestro la llama por nombre, el kit ejecuta
una sesión hijo (`AgentSession.send`) y devuelve la respuesta como JSON.

No hay enrutado oculto ni grafo de agentes: el maestro decide **qué** delegar
y **a quién** eligiendo la tool `delegate_<worker>`. El bucle, el envelope, los
límites y la cancelación siguen siendo los del kit (no hay loop paralelo).

## Cuándo usarlo / cuándo NO

- **Usa `createOrchestrator`** cuando tenga sentido dividir: investigación +
  redacción, modelos distintos por tarea, o aislar un contexto pesado en un
  worker.
- **NO lo uses** si un solo modelo resuelve la tarea: delegar multiplica
  llamadas (latencia y coste) y añade una capa que el maestro debe entender.
- **NO delegues** tareas que requieren preguntar al usuario: el maestro es
  dueño de la conversación (`ask_user` vive en el maestro; los workers corren
  con `clarification: false`).

## API

### `createOrchestrator(options) → agent`

Devuelve un **agente normal** (resultado de `createAgent`): `createSession`,
`send` y todas las garantías de sesión aplican sin cambios.

| Opción | Tipo | Default | Descripción |
|---|---|---|---|
| `provider` | provider | — (requerido) | Modelo del **maestro**. |
| `workers` | array | — (requerido, ≥1) | Especialistas. Ver forma abajo. |
| `system` | string | prompt de orquestación | System prompt del maestro (inglés por política #16). |
| `limits` | object | `{}` | Límites del maestro (`maxToolRounds`, `timeoutMs`, …). |
| `tools` | array | `[]` | Tools extra del maestro (además de las `delegate_*`). |
| `onEvent` | function | `null` | Listener del host (recibe también `delegate.*`). |
| `clarification` | boolean | `true` | `ask_user` del maestro. |
| `askUserForm` | boolean | `false` | Menú v2 de formularios del maestro. |

**Forma de cada worker:**

| Campo | Tipo | Descripción |
|---|---|---|
| `name` | string (requerido) | Deriva el nombre de la tool `delegate_<name>`. Debe producir un nombre de tool válido (`/^[a-z_][a-z0-9_]{0,63}$/`). |
| `provider` | provider | El kit construye el agent del worker (`tools: []`, `clarification: false`, system por defecto). |
| `agent` | agent | Alternativa: traes tu propio agent (la profundidad pasa a ser tu responsabilidad). |
| `system` | string | System prompt del worker (default: «specialist worker…»). |
| `description` | string | Descripción de la tool (la ve el modelo del maestro). |
| `sessionOptions` | object | Opciones para la sesión hijo (`system`, `limits`, …). |
| `limits` / `timeoutMs` | object / number | Límites del worker / techo por delegación (default 120 s). |
| `readOnly` | boolean | `false` por defecto (delegar puede tener efectos). |

```js
import { createOrchestrator, createOllamaProvider, createOpenAICompatibleProvider } from "@rdsslab/agentkit";

const maestro = createOrchestrator({
  provider: createOllamaProvider({ baseUrl: "http://127.0.0.1:11434", model: "qwen2.5:3b-instruct" }),
  workers: [
    { name: "investigador", provider: createOllamaProvider({ baseUrl: "http://127.0.0.1:11434", model: "qwen2.5:3b-instruct" }) },
    { name: "redactor", provider: createOpenAICompatibleProvider({ baseUrl: "https://openrouter.ai/api/v1", model: "openai/gpt-4o-mini", apiKey }) },
  ],
});
const session = maestro.createSession({ id: "orch-1" });
const r = await session.send({ text: "Investiga X y redacta la conclusión." });
```

El modelo del maestro verá el menú `["delegate_investigador", "delegate_redactor", "ask_user"]`.

### `createDelegateTool(options) → tool`

Para composición **manual** (sin `createOrchestrator`): una tool que delega a
un `session` existente (memoria) o a un `agent` (sesión fresca por llamada).

| Opción | Default | Descripción |
|---|---|---|
| `name` | `delegate_task` | Nombre de la tool. |
| `session` | — | Reutiliza esta sesión (el worker conserva memoria; llamadas concurrentes → `SESSION_CONCURRENT` del hijo). |
| `agent` | — | Crea una sesión fresca por llamada (worker stateless; seguro en paralelo). |
| `sessionOptions` | `{}` | Para `agent.createSession()`. |
| `timeoutMs` | 120000 | Techo por delegación (el loop lo minima con el timeout del turno). |
| `readOnly` | `false` | Anotación MCP. |

También disponible en `@rdsslab/agentkit/tools/delegate` (re-export del core).

## Contrato de la delegación

**Input de la tool** (lo que el maestro envía):

```json
{ "task": "subtarea concreta", "context": "opcional: datos/constraints" }
```

**Resultado** (JSON que recibe el maestro como mensaje `tool`):

```json
{
  "ok": true,
  "status": "completed",
  "text": "respuesta del worker (≤8000 chars)",
  "messageId": "assistant-…",
  "childSessionId": "delegate-…",
  "warnings": ["…"]
}
```

En fallo: `{ ok: false, status: "error"|"cancelled", error: "CODIGO", message: "…" }`.
El turno del maestro **nunca se rompe** por un worker caído: el error viaja como
resultado estructurado y el maestro decide (reintentar, otra tool, disculparse).

**Eventos** (`onEvent`, solo metadatos — nunca el texto de la tarea ni el resultado):

- `delegate.started`: `{ worker, childSessionId, childMessageId, taskChars }`
- `delegate.finished`: `{ worker, ok, status, durationMs, childSessionId, childMessageId, warnings }`

Llevan la identidad de la sesión del maestro (`scopeId`, `sessionId`,
`messageId`) como todos los eventos del kit.

## Límites, seguridad y trazabilidad

- **Profundidad 1 (estructural).** Los workers que construye `createOrchestrator`
  se crean con `tools: []`: un worker **no** puede crear sus propios workers ni
  preguntar al usuario. Anidar más niveles es composición manual y responsabilidad del host.
- **Cancelación.** El turno hijo recibe el `AbortSignal` del turno del maestro:
  cancelar el maestro cancela la delegación (D-13).
- **Stateless por defecto.** Cada delegación crea una sesión hijo nueva; no hay
  memoria entre llamadas. Para memoria, usa `createDelegateTool({ session })`.
- **Timeout.** `timeoutMs` por tool (mínimo con el timeout del turno). Un worker
  colgado acota el error y el turno del maestro sigue.
- **Coste.** Cada delegación es una llamada de modelo más. En local (Ollama/CPU)
  evita tener varios modelos pesados cargados a la vez.
- **Privacidad.** Los eventos no llevan contenido; el resultado sí viaja al
  maestro (es su tool output) pero no se persiste en el historial del worker.

## Relación con `createRuntime`

`createRuntime` gestiona **scopes** (una conversación por `scopeId`); el
orquestador gestiona **agentes especialistas**. Son ortogonales: puedes crear
un orquestador por scope con `createAgentFor`/fábricas, o delegar desde una
sesión de runtime. El kit no mezcla ambos ciclos automáticamente (decisión
del host).

## Verificación

```bash
node --test tests/tools.orchestrator.test.js tests/tools.delegate.test.js   # offline
node demo/demo-16-orquestador-oficial.mjs                                   # guion sin modelo
node demo/demo-16-orquestador-oficial.mjs --real                            # Ollama real
```

## Notas para agentes de IA que integren este kit

- **No** registres tools `delegate_*` dentro de los workers: rompe la
  profundidad 1 y puede buclear coste.
- **No** pongas el texto de la tarea en eventos: el contrato es metadatos.
- Los nombres de worker deben ser `snake_case` minusculas (`investigador`,
  no `Investigador`): el nombre debe seguir siendo una tool name válida.
- Si un worker devuelve `status: "needs_input"`, es que pidió algo al usuario
  (solo posible con `clarification: true` manual): el maestro debe responder o
  re-delegar; no asumas que es un fallo.
- Para medir antes de adoptar: corre el demo scripted (determinista) y luego
  `--real` con el modelo del host; compara latencia/coste contra un solo modelo.
