# libAgentKit v0.9.0

**Harness minimalista para agentes de IA locales** — núcleo pequeño con
contratos versionados, bucle acotado de herramientas, artefactos
reconstruibles, hilos de conversación y proveedores locales (Ollama nativo y
API compatible con OpenAI). Agnóstico de canal: Telegram, WhatsApp, CLI o web
son aplicaciones consumidoras, no dependencias.

Reconstrucción desde cero de la biblioteca anterior (v0.8.3) siguiendo
`guide/instrucciones_agente_libAgentKit_desde_cero_v2.md`. Historial del
proyecto previo: <https://github.com/rdsslab/libAgentKit>.

## Instalación

```bash
git clone https://github.com/rdsslab/libAgentKit.git
cd libAgentKit && npm install        # 1 dependencia directa: ajv
npm test                             # 123 pruebas offline (~2 s)
```

Requiere Node.js ≥ 22.

## Inicio rápido

```js
import { createAgent, createOllamaProvider, createCalculatorTool } from "@rdsslab/agentkit";

const agent = createAgent({
  provider: createOllamaProvider({ baseUrl: "http://127.0.0.1:11434", model: "qwen3.5:4b" }),
  tools: [createCalculatorTool()],
  limits: { maxToolRounds: 4, timeoutMs: 60_000 },
});

const session = agent.createSession({ id: "conv-1", system: "Eres un asistente útil y honesto." });
const result = await session.send({ messageId: "m-1", text: "¿Cuánto es 7*6?" });

result.status;    // "completed" | "needs_input" | "failed" | "cancelled"
result.content;   // bloques discriminados: text | json | artifact | question
result.usage;     // solo lo que reportó el proveedor (o null)
```

### API compatible con OpenAI

```js
import { createOpenAICompatibleProvider } from "@rdsslab/agentkit";
const provider = createOpenAICompatibleProvider({ baseUrl: "http://host/v1", model: "…", apiKey: "…" });
```

## Contrato del resultado (envelope v1)

```jsonc
{
  "version": 1,
  "status": "completed",
  "conversationId": "conversation-1",
  "messageId": "assistant-…",          // estable, referenciable después
  "inReplyToMessageId": "user-…",      // el mensaje de usuario que disparó la respuesta
  "content": [
    { "type": "text", "text": "…" },
    { "type": "json", "value": { "result": "42" } },
    { "type": "artifact", "artifactId": "…", "filename": "notas.md", "mimeType": "text/markdown",
      "sizeBytes": 7, "transfer": { "mode": "inline", "checksum": { "algorithm": "sha256", "value": "…" } },
      "content": "<base64>" }
  ],
  "toolExecutions": [],                // metadatos acotados, sin argumentos por defecto
  "warnings": [],                      // códigos estables con recuperabilidad
  "usage": null,                       // nunca inventado
  "error": null
}
```

**Crear un archivo no es entregarlo**: la biblioteca informa creación; la
entrega la confirma la aplicación consumidora. Archivos grandes → protocolo
de partes por eventos (`artifact.start/chunk/end`) con reconstrucción y
verificación de checksum (`assembleArtifact`).

## Lo que trae el núcleo

- **Sesión** con historial acotado, hilos por `replyToMessageId` (recuperación
  desde el índice acotado, referencias foráneas sin fuga de contenido),
  compactación manual/automática y estado exportable versionado.
- **Loop acotado** modelo→tool→modelo con límites de rondas/llamadas/tamaño,
  cancelación (`AbortSignal`), permisos por recurso (`allow/deny/ask`) y
  paralelización segura de tools `readOnly`.
- **Preguntas aclaratorias** como `needs_input` + bloque `question`
  (tool integrada `ask_user`), reanudables respondiendo al mensaje de la pregunta.
- **Cambio de proveedor en caliente** (`session.setProvider`) con
  re-detección de capacidades y compactación si el contexto encoge.
- **Capacidades reales**: `supported/unsupported/unknown` con fuente
  (`host-override > detected > declared`); Ollama se detecta vía `/api/tags`
  con caché TTL.

## Tools opcionales (`tools/`, código de producción fuera del núcleo)

| Tool | Descripción |
|---|---|
| `calculator` | Aritmética exacta con fracciones BigInt (sin punto flotante) |
| `run_command` | Ejecución de binarios, allowlist **vacía por defecto**, sin shell jamás, scrubbing de secretos |
| `web_search` | Búsqueda con interfaz inyectable + guard SSRF (cada salto de redirección) |
| `create_file` | Artefactos con el contrato del núcleo (checksum real) |
| `speech/whisper-local` | STT con [rdsslab/whisper-local](https://github.com/rdsslab/whisper-local) (Docker: `edwinspire/whisper-local`) |
| `speech/supertonic-tts` | TTS con [rdsslab/supertonic-tts-local](https://github.com/rdsslab/supertonic-tts-local) (Docker: `edwinspire/supertonic-tts`) |
| `media/frames` | Video → fotogramas acotados + audio → transcripción (STT inyectado), estrategia declarada (`frames`/`frames+stt`) |

## Evaluación

```bash
node scripts/eval.mjs --provider scripted --suite core.v1 --output results/          # offline
node scripts/eval.mjs --provider ollama --model qwen3.5:4b --suite core.v1 --output results/   # live opt-in
node scripts/compare.mjs results/…/<run-a> results/…/<run-b> --output results/       # comparar
```

Corpus versionado (`eval/core.v1.json`): 23 casos en 11 familias (español e
inglés). Resultados inmutables con manifiesto; el comparador marca cambios de
modelo/dataset. Ver `eval/README.md` y los resultados medidos en
`docs/PASO7_INFORME_ENTREGA.md`.

## CLI interactivo de pruebas

```bash
node scripts/cli.mjs --provider ollama --model qwen3.5:4b --tools calculator,web_search
node scripts/cli.mjs --provider ollama --model qwen3.5:4b --ask "¿Cuánto es 7*6?"
node scripts/cli.mjs --analyze results/cli/<log>.jsonl      # análisis del log
```

REPL con `you>`: muestra `status`, texto, uso de **tools verificado por turno**
(🔧 ok/✖ código + duración), artefactos **guardados en disco** (el CLI actúa
como consumidor y confirma la entrega), warnings y usage. Comandos:
`/tools` (capacidades efectivas), `/history`, `/exit`. Cada sesión queda en un
**log JSONL** (`results/cli/…`, gitignored) con config + eventos del harness +
envelope completo por turno — analyzable con jq o con `--analyze`, que reporta
uso de tools, histograma de warnings y oportunidades de mejora (tools
alucinadas, respuestas vacías, timeouts). Herramientas disponibles por flag:
`--tools calculator,create_file,web_search,run_command,speak,transcribe_audio`
(`run_command` requiere `--allow-binaries`, vacía = inerte).

## Seguridad (resumen — detalles en `docs/SECURITY.md`)

- El núcleo no hace red salvo al endpoint del proveedor: sin disco, shell ni
  herramientas privilegiadas por defecto.
- Las tools se autorizan por reglas del host; el modelo no puede
  auto-autorizarse; una tool alucinada nunca se convierte en ejecución.
- Contenido de tools/web/adjuntos = datos no confiables; eventos
  metadata-only; secretos jamás en logs ni errores.
- `AbortSignal` no garantiza detener handlers que lo ignoren: los efectos
  externos requieren controles propios del host.

## Documentación

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — módulos, dependencias y loop.
- [`docs/DECISIONS.md`](docs/DECISIONS.md) — decisiones de diseño con justificación.
- [`docs/SECURITY.md`](docs/SECURITY.md) — límites y responsabilidades del host.
- [`docs/MIGRATION_FROM_V0.md`](docs/MIGRATION_FROM_V0.md) — qué se conservó, portó y descartó del repo previo.
- [`docs/PASO7_INFORME_ENTREGA.md`](docs/PASO7_INFORME_ENTREGA.md) — informe honesto de entrega (§13).

## Licencia y atribución

MIT (véase `LICENSE`). Proyecto previo y motor de cálculo: rdsslab/libAgentKit.
`whisper-local` y `supertonic-tts` son proyectos propios empaquetados en
Docker (MIT; pesos de Supertonic 3 bajo OpenRAIL-M dentro de la imagen).
