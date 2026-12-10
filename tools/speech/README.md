# `speech` — TTS/STT con servicios locales propios

Integraciones con dos proyectos de edwinspire:

| Carpeta | Servicio | API usada |
|---|---|---|
| `whisper-local/` | [rdsslab/whisper-local](https://github.com/rdsslab/whisper-local) (Docker: `edwinspire/whisper-local`) | `POST /v1/audio/transcriptions` (multipart) · `X-API-Key` opcional |
| `supertonic-tts/` | [rdsslab/supertonic-tts-local](https://github.com/rdsslab/supertonic-tts-local) (Docker: `edwinspire/supertonic-tts`) | `POST /v1/audio/speech` (JSON) · `GET /v1/styles` · `GET /v1/health` |

La `X-API-Key` se envía **solo** al `baseUrl` configurado: si el servicio responde
un redirect, `transcribe()` falla en vez de seguir el salto (seguirlo entregaría
la clave y el audio al host que nombre la respuesta).

## Patrones de uso

**STT — preparación de adjuntos (recomendado para notas de voz):**

```js
import { createWhisperLocalTranscriber } from "@rdsslab/agentkit/tools/speech/whisper-local/index.js";

const stt = createWhisperLocalTranscriber({ baseUrl: "http://127.0.0.1:8080", apiKey: process.env.WHISPER_API_KEY });

// antes del turno:
const { text } = await stt.transcribe({ data: voiceNoteBytes, mimeType: "audio/ogg", language: "es" });
// la transcripción entra como contexto marcado; sin servicio → error estructurado,
// la biblioteca nunca finge que el audio fue analizado.
```

**STT como tool:** `createTranscribeAudioTool({ transcriber })` — el modelo pide
transcribir un adjunto que el host vinculó en `ctx.policy.attachments` (el
host provee los bytes; un nombre desconocido falla cerrado, lección H9).

**TTS — tool `speak`:**

```js
import { createSupertonicSpeaker, createSpeakTool } from "@rdsslab/agentkit/tools/speech/supertonic-tts/index.js";

const speaker = createSupertonicSpeaker({ baseUrl: "http://127.0.0.1:8001", format: "mp3" });
const speak = createSpeakTool({ speaker });
// output: "artifact" → bytes de audio como artefacto con checksum;
// el host entrega el archivo (crear ≠ entregar, v2 §6).
```

Notas de contrato respetadas: `response_format` siempre explícito (el default
del servidor es WAV); formatos válidos `wav|flac|ogg|mp3`; síntesis CPU-bound
(~27 s por 77 s de audio medidos) → timeout por defecto 180 s.

Las pruebas son **offline contra servidores falsos**; las live son opt-in con
los contenedores corriendo.
