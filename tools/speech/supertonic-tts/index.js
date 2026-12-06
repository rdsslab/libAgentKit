/**
 * TTS integration for `supertonic-tts` (https://github.com/rdsslab/supertonic-tts-local,
 * Docker: edwinspire/supertonic-tts) — Supertonic 3 on CPU with ONNX Runtime.
 *
 *   POST /v1/audio/speech  JSON { model, input, voice, response_format, speed }
 *     → audio bytes (Content-Type: audio/wav | audio/mpeg | audio/ogg | audio/flac)
 *   GET  /v1/styles → available voices
 *   GET  /v1/health → { status, model, sample_rate, ... }
 *
 * Contract notes honored here (from the service README):
 *   - `response_format` is ALWAYS sent explicitly: the server default is WAV
 *     (not MP3 as OpenAI clients may assume).
 *   - Valid formats: wav, flac, ogg, mp3 (opus/aac/pcm → HTTP 400).
 *   - speed range 0.7–2.0; voices M1–M5 / F1–F5 or imported ones.
 *   - The service performs no auth; the tool adds none by default.
 */

import { defineTool } from "../../../src/core/tools.js";

export const SPEAK_TOOL_NAME = "speak";
const DEFAULT_TIMEOUT_MS = 180_000; // synthesis is CPU-bound: ~27 s per 77 s audio measured
const VALID_FORMATS = new Set(["wav", "flac", "ogg", "mp3"]);
const MIME_BY_FORMAT = { wav: "audio/wav", flac: "audio/flac", ogg: "audio/ogg", mp3: "audio/mpeg" };
const EXT_BY_FORMAT = { wav: "wav", flac: "flac", ogg: "ogg", mp3: "mp3" };

function serviceError(status, body) {
  const detail = String(body ?? "").slice(0, 200);
  return new Error(`speech service error (HTTP ${status}): ${detail}`);
}

/**
 * @param {object} options
 * @param {string} options.baseUrl e.g. "http://127.0.0.1:8001"
 * @param {string} [options.model] default "supertonic-3".
 * @param {string} [options.voice] default "F1".
 * @param {string} [options.format] wav|flac|ogg|mp3 (always explicit).
 * @param {number} [options.speed] 0.7–2.0.
 * @param {number} [options.timeoutMs]
 * @param {Function} [options.fetchImpl]
 */
export function createSupertonicSpeaker({
  baseUrl,
  model = "supertonic-3",
  voice = "F1",
  format = "mp3",
  speed = 1.05,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = fetch,
} = {}) {
  if (typeof baseUrl !== "string" || baseUrl.length === 0) {
    throw new TypeError("createSupertonicSpeaker requires baseUrl");
  }
  if (!VALID_FORMATS.has(format)) {
    throw new TypeError(`unsupported format "${format}": use wav, flac, ogg or mp3`);
  }
  const base = String(baseUrl).replace(/\/+$/, "");

  /** Text → audio bytes. Returns the real bytes the service produced. */
  async function speak({ text, voice: voiceOverride, format: formatOverride, speed: speedOverride, signal } = {}) {
    const input = String(text ?? "").trim();
    if (!input) throw new TypeError("speak requires text");
    if (input.length > 4000) throw new Error("text too long for one speech request (max 4000 chars); split it");
    const requestedFormat = formatOverride ?? format;
    if (!VALID_FORMATS.has(requestedFormat)) {
      throw new Error(`unsupported format "${requestedFormat}": use wav, flac, ogg or mp3`);
    }
    const timeout = AbortSignal.timeout(timeoutMs);
    const composed = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await fetchImpl(`${base}/v1/audio/speech`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model,
        input,
        voice: voiceOverride ?? voice,
        response_format: requestedFormat,
        speed: Math.min(Math.max(Number(speedOverride ?? speed), 0.7), 2.0),
      }),
      signal: composed,
    });
    if (!response.ok) throw serviceError(response.status, await response.text().catch(() => ""));
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.byteLength === 0) throw new Error("speech service returned empty audio");
    return {
      bytes,
      mimeType: MIME_BY_FORMAT[requestedFormat],
      format: requestedFormat,
      durationHeader: response.headers.get("x-audio-duration"),
      sampleRateHeader: response.headers.get("x-sample-rate"),
    };
  }

  async function listVoices({ signal } = {}) {
    const timeout = AbortSignal.timeout(5_000);
    const composed = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await fetchImpl(`${base}/v1/styles`, { signal: composed });
    if (!response.ok) throw serviceError(response.status, await response.text().catch(() => ""));
    return response.json();
  }

  async function health({ signal } = {}) {
    const timeout = AbortSignal.timeout(5_000);
    const composed = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const response = await fetchImpl(`${base}/v1/health`, { signal: composed });
      if (!response.ok) return { up: false, detail: `HTTP ${response.status}` };
      const body = await response.json().catch(() => ({}));
      return { up: body?.status === "ok", detail: body };
    } catch (error) {
      return { up: false, detail: String(error?.message ?? "unreachable").slice(0, 120) };
    }
  }

  return { service: "supertonic-tts", baseUrl: base, speak, listVoices, health };
}

/**
 * Tool form: text → audio ARTIFACT. The library reports creation; the host
 * delivers the file to the end user (v2 §6). The model never receives the
 * audio bytes — only the bounded creation confirmation.
 */
export function createSpeakTool({ speaker, name = SPEAK_TOOL_NAME } = {}) {
  if (!speaker || typeof speaker.speak !== "function") {
    throw new TypeError("createSpeakTool requires a speaker (createSupertonicSpeaker)");
  }
  return defineTool({
    name,
    description:
      "Convert text to natural speech with a local TTS service and produce an audio file " +
      "(e.g. voice replies for the user). The audio is created as an artifact; " +
      "the consumer application delivers it.",
    parameters: {
      type: "object",
      properties: {
        text: { type: "string", minLength: 1, maxLength: 4000, description: "Text to synthesize." },
        voice: { type: "string", maxLength: 40, description: "Voice id (M1-M5, F1-F5 or an imported one)." },
        format: { type: "string", enum: ["wav", "flac", "ogg", "mp3"], description: "Audio format (always explicit)." },
        speed: { type: "number", minimum: 0.7, maximum: 2.0, description: "Speech rate." },
      },
      required: ["text"],
      additionalProperties: false,
    },
    output: "artifact",
    idempotent: true,
    annotations: { readOnly: false, destructive: false, openWorld: false },
    resource: (args) => String(args?.voice ?? "default"),
    handler: async (args, ctx) => {
      const outcome = await speaker.speak({
        text: args.text,
        voice: args.voice,
        format: args.format,
        speed: args.speed,
        signal: ctx?.signal,
      });
      return {
        filename: `speech.${EXT_BY_FORMAT[outcome.format]}`,
        mimeType: outcome.mimeType,
        bytes: outcome.bytes,
      };
    },
  });
}
