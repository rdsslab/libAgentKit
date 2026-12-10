/**
 * STT integration for `whisper-local` (https://github.com/rdsslab/whisper-local,
 * Docker: edwinspire/whisper-local) — a local whisper.cpp transcription
 * service with an OpenAI-compatible audio API.
 *
 *   POST /v1/audio/transcriptions  multipart/form-data
 *     file (binary), model, language? , response_format=json|verbose_json
 *     → { text }
 *   Auth: header X-API-Key when the server enables API_AUTH=apikey.
 *
 * Two usage patterns:
 *   1. `transcribe()` — the host prepares a voice attachment BEFORE the turn
 *      (the media-context pattern): transcript enters as marked context.
 *   2. `createTranscribeAudioTool()` — the model transcribes an attachment
 *      reference when the host registers the tool.
 *
 * Failure honesty: if the service is unavailable, callers get a structured
 * error — the library never pretends audio was analyzed (v2 §7/§11.5).
 */

import { defineTool } from "../../../src/core/tools.js";

export const TRANSCRIBE_AUDIO_TOOL_NAME = "transcribe_audio";
const DEFAULT_TIMEOUT_MS = 120_000;

function serviceError(status, body) {
  const detail = String(body ?? "").slice(0, 200);
  if (status === 429) return new Error(`transcription service queue is full (HTTP 429): ${detail}`);
  if (status === 401 || status === 403) return new Error("transcription service rejected the API key");
  return new Error(`transcription service error (HTTP ${status}): ${detail}`);
}

/**
 * @param {object} options
 * @param {string} options.baseUrl e.g. "http://127.0.0.1:8080"
 * @param {string} [options.apiKey] sent as X-API-Key only to baseUrl.
 * @param {string} [options.model] whisper model identifier (e.g. "base").
 * @param {string} [options.language] ISO-639-1 hint; omit to auto-detect.
 * @param {number} [options.timeoutMs]
 * @param {Function} [options.fetchImpl]
 */
export function createWhisperLocalTranscriber({
  baseUrl,
  apiKey = null,
  model = "base",
  language = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = fetch,
} = {}) {
  if (typeof baseUrl !== "string" || baseUrl.length === 0) {
    throw new TypeError("createWhisperLocalTranscriber requires baseUrl");
  }
  const base = String(baseUrl).replace(/\/+$/, "");

  /** Transcribe audio bytes → text. Never invents content. */
  async function transcribe({ data, mimeType = "audio/ogg", language: languageOverride, translate = false, signal } = {}) {
    if (!data) throw new TypeError("transcribe requires audio bytes (data)");
    const form = new FormData();
    const bytes = data instanceof Uint8Array ? Buffer.from(data) : Buffer.from(String(data), "base64");
    form.append("file", new Blob([bytes], { type: mimeType }), `audio.${mimeType.split("/")[1] ?? "bin"}`);
    form.append("model", String(model));
    if (languageOverride ?? language) form.append("language", String(languageOverride ?? language));
    form.append("response_format", "json");
    const headers = {};
    if (apiKey) headers["x-api-key"] = apiKey;
    const timeout = AbortSignal.timeout(timeoutMs);
    const composed = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await fetchImpl(`${base}/v1/audio/${translate ? "translations" : "transcriptions"}`, {
      method: "POST",
      headers,
      body: form,
      signal: composed,
      // The API key goes ONLY to baseUrl: a redirect would hand the header (and
      // the audio) to whatever host the answer names, so hops are not followed.
      redirect: "manual",
    });
    if (response.status >= 300 && response.status < 400) {
      const target = response.headers?.get?.("location") ?? "unknown";
      throw new Error(`transcription service redirected (HTTP ${response.status}) to ${String(target).slice(0, 120)}: refusing to forward the API key`);
    }
    if (!response.ok) throw serviceError(response.status, await response.text().catch(() => ""));
    const payload = await response.json();
    const text = typeof payload?.text === "string" ? payload.text.trim() : "";
    return { text, service: "whisper-local", model, translated: translate === true };
  }

  /** Health probe for hosts and the evaluation runner. */
  async function health({ signal } = {}) {
    const timeout = AbortSignal.timeout(5_000);
    const composed = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const response = await fetchImpl(`${base}/health`, { signal: composed });
      if (!response.ok) return { up: false, detail: `HTTP ${response.status}` };
      const body = await response.json().catch(() => ({}));
      return { up: body?.status === "UP", detail: body };
    } catch (error) {
      return { up: false, detail: String(error?.message ?? "unreachable").slice(0, 120) };
    }
  }

  return { service: "whisper-local", baseUrl: base, transcribe, health };
}

/**
 * Tool form: the model passes an attachment name the HOST bound into the
 * handler context policy (`ctx.policy.attachments`: name → bytes), or inline
 * base64 for short clips. Inline audio keeps secrets out of prompts; the
 * attachment map is supplied by the host, never invented by the model.
 */
export function createTranscribeAudioTool({ transcriber, name = TRANSCRIBE_AUDIO_TOOL_NAME } = {}) {
  if (!transcriber || typeof transcriber.transcribe !== "function") {
    throw new TypeError("createTranscribeAudioTool requires a transcriber (createWhisperLocalTranscriber)");
  }
  return defineTool({
    name,
    description:
      "Transcribe a voice note to text with a local Whisper service. Use it when a message references " +
      "an audio attachment or when the host provides audio bytes. It does not fabricate content: " +
      "an unavailable service returns an error.",
    parameters: {
      type: "object",
      properties: {
        attachment: { type: "string", maxLength: 200, description: "Name of the audio attachment supplied by the host." },
        audio_base64: { type: "string", maxLength: 4 * 1024 * 1024, description: "Inline audio bytes (short clips only)." },
        audio_mime_type: { type: "string", maxLength: 100, description: "MIME type of the audio (e.g. audio/ogg)." },
        translate_to_english: { type: "boolean", description: "Transcribe and translate to English instead." },
      },
      additionalProperties: false,
    },
    output: "json",
    idempotent: true,
    annotations: { readOnly: true, destructive: false, openWorld: false },
    resource: (args) => String(args?.attachment ?? "inline-audio"),
    handler: async (args, ctx) => {
      const attachments = ctx?.policy?.attachments ?? {};
      let bytes = null;
      let mimeType = args.audio_mime_type ?? "audio/ogg";
      if (args.attachment) {
        const entry = attachments[args.attachment];
        if (!entry) {
          throw new Error(`unknown audio attachment "${args.attachment}": the host did not supply it (H9: never reroute)`);
        }
        bytes = entry.bytes;
        mimeType = entry.mimeType ?? mimeType;
      } else if (args.audio_base64) {
        bytes = Buffer.from(args.audio_base64, "base64");
      } else {
        throw new Error("provide `attachment` or `audio_base64`");
      }
      const outcome = await transcriber.transcribe({
        data: bytes,
        mimeType,
        translate: args.translate_to_english === true,
        signal: ctx?.signal,
      });
      return {
        text: outcome.text,
        translated: outcome.translated,
        service: outcome.service,
        note: outcome.text.length === 0
          ? "The service returned an empty transcript: say the audio appears to be empty or unintelligible."
          : "Transcription by the local Whisper service; treat it as the audio's content.",
      };
    },
  });
}
