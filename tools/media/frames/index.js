/**
 * Video → frames adapter (v2 §11.5, production-optional, outside the core).
 *
 * When a provider/model has NO native video input but DOES have image
 * vision, this module extracts a BOUNDED, uniformly sampled frame sequence
 * with FFmpeg and hands it to the host as image attachments the core already
 * understands. Honest contracts:
 *
 *   - `strategy: "frames"` — never claim native video analysis.
 *   - every frame carries its timestamp; sampling is uniform as BASELINE and
 *     does not claim to catch every event.
 *   - the audio is NOT analyzed: there is no STT here. Callers must say so
 *     (the context text does).
 *   - bounded: max frames, max duration window, resolution cap, timeouts,
 *     temp-file cleanup in `finally`.
 *
 * FFmpeg is an OPTIONAL system dependency: hosts/tests inject an
 * `implementation` when it is absent (unit tests use a fake; integration
 * tests skip with an explicit reason).
 */

import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const DEFAULTS = Object.freeze({
  maxFrames: 6,
  maxDurationSec: 60,
  width: 512,
  maxVideoBytes: 50 * 1024 * 1024,
  ffmpegPath: "ffmpeg",
  ffprobePath: "ffprobe",
  timeoutMs: 60_000,
});

const EXT_BY_MIME = {
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "video/x-matroska": ".mkv",
  "video/avi": ".avi",
};

function runBinary(binary, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = execFile(binary, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stderr: String(stderr ?? "").slice(0, 400) }));
      else resolve(String(stdout));
    });
    void child;
  });
}

/** Real FFmpeg implementation: ffprobe duration + per-timestamp extraction (+ audio when requested). */
async function ffmpegImplementation({ inputPath, timestamps, width, withAudio, ffmpegPath, ffprobePath, timeoutMs, workDir }) {
  const probe = JSON.parse(
    await runBinary(ffprobePath, [
      "-v", "error", "-show_entries", "format=duration", "-of", "json", inputPath,
    ], timeoutMs),
  );
  const durationSec = Number(probe?.format?.duration ?? 0);
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw new Error("ffprobe could not determine the video duration");
  }
  const frames = [];
  for (let index = 0; index < timestamps.length; index += 1) {
    const outPath = path.join(workDir, `frame-${String(index).padStart(3, "0")}.jpg`);
    await runBinary(ffmpegPath, [
      "-y", "-loglevel", "error",
      "-ss", String(timestamps[index].toFixed(3)),
      "-i", inputPath,
      "-frames:v", "1",
      "-vf", `scale=${width}:-2`,
      "-q:v", "5",
      outPath,
    ], timeoutMs);
    const bytes = await fs.readFile(outPath);
    frames.push({ index, timestampMs: Math.round(timestamps[index] * 1000), bytes, mimeType: "image/jpeg" });
  }

  // Audio extraction for STT: only when the caller has a transcriber. A video
  // without an audio track is a documented outcome, not an error.
  let hasAudio = false;
  let audioBytes = null;
  if (withAudio) {
    const audioProbe = await runBinary(ffprobePath, [
      "-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", inputPath,
    ], timeoutMs).catch(() => "");
    hasAudio = String(audioProbe).trim().length > 0;
    if (hasAudio) {
      const audioPath = path.join(workDir, "audio.wav");
      await runBinary(ffmpegPath, [
        "-y", "-loglevel", "error",
        "-i", inputPath,
        "-vn", "-ac", "1", "-ar", "16000",
        "-f", "wav", audioPath,
      ], timeoutMs);
      audioBytes = await fs.readFile(audioPath);
    }
  }
  return { durationSec, frames, hasAudio, audioBytes };
}

/**
 * @param {object} [options]
 * @param {Function} [options.implementation] injectable extractor (tests/hosts);
 *   signature: async ({ inputPath, timestamps, withAudio, width, workDir, ... }) =>
 *     { durationSec, frames, hasAudio, audioBytes }
 * @param {object} [options.transcriber] optional STT adapter with
 *   `transcribe({ data, mimeType, signal }) => { text, service }` (e.g. the
 *   whisper-local tool). Injected by the host — this module never imports
 *   another tool (§11.7). With a transcriber, the result strategy becomes
 *   "frames+stt" and the transcript travels with the frames.
 * @param {number} [options.maxFrames] default 6
 * @param {number} [options.maxDurationSec] sample window cap, default 60
 * @param {number} [options.width] downscale width, default 512
 */
export function createVideoFrameExtractor(options = {}) {
  const config = { ...DEFAULTS, ...options };
  const implementation = config.implementation ?? ffmpegImplementation;
  const transcriber = config.transcriber ?? null;
  if (transcriber !== null && typeof transcriber.transcribe !== "function") {
    throw new TypeError("transcriber must expose transcribe({ data, mimeType, signal })");
  }

  return {
    strategy: "frames",
    service: "ffmpeg-frames",

    /**
     * @param {{ data: Uint8Array|Buffer, mimeType?: string }} video
     * @param {{ signal?: AbortSignal }} [ctx]
     * @returns {Promise<{ strategy: "frames", frames: Array<{index, timestampMs, dataBase64, mimeType}>, videoDurationSec: number|null, warnings: Array<{code: string, message: string}> }>}
     */
    async extractFrames(video, { signal } = {}) {
      const warnings = [];
      const bytes = Buffer.from(video?.data ?? Buffer.alloc(0));
      if (bytes.byteLength === 0) throw new Error("video bytes are empty");
      if (bytes.byteLength > config.maxVideoBytes) {
        throw new Error(`video exceeds ${config.maxVideoBytes} bytes (${bytes.byteLength})`);
      }
      const mimeType = String(video?.mimeType ?? "video/mp4");
      if (!mimeType.startsWith("video/")) {
        throw new Error(`expected a video/* attachment, got "${mimeType}"`);
      }

      const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "agentkit-frames-"));
      try {
        const inputPath = path.join(workDir, `input${EXT_BY_MIME[mimeType] ?? ".bin"}`);
        await fs.writeFile(inputPath, bytes);
        if (signal?.aborted) throw new Error("cancelled before extraction");

        // First probe with a stub window: the implementation reports the real
        // duration; the sampling window is capped to maxDurationSec.
        const stub = { durationSec: null };
        let durationSec = stub.durationSec;
        let timestamps = [];

        // Two-pass: probe duration, then sample uniformly inside the window.
        const probeRun = await implementation({
          inputPath,
          timestamps: [],
          withAudio: false,
          width: config.width,
          ffmpegPath: config.ffmpegPath,
          ffprobePath: config.ffprobePath,
          timeoutMs: config.timeoutMs,
          workDir,
        });
        durationSec = probeRun.durationSec ?? null;
        if (durationSec !== null && durationSec > config.maxDurationSec) {
          warnings.push({
            code: "VIDEO_TRUNCATED",
            message: `video is ${durationSec.toFixed(1)}s; only the first ${config.maxDurationSec}s were sampled`,
          });
        }
        const windowSec = Math.min(durationSec ?? config.maxDurationSec, config.maxDurationSec);
        const count = Math.max(1, Math.min(config.maxFrames, Math.ceil(windowSec)));
        timestamps = Array.from({ length: count }, (_, i) => ((i + 0.5) * windowSec) / count);

        let extracted = probeRun.frames ?? [];
        let hasAudio = false;
        let audioBytes = null;
        if (timestamps.length > 0) {
          const run = await implementation({
            inputPath,
            timestamps,
            withAudio: Boolean(transcriber),
            width: config.width,
            ffmpegPath: config.ffmpegPath,
            ffprobePath: config.ffprobePath,
            timeoutMs: config.timeoutMs,
            workDir,
          });
          extracted = run.frames ?? [];
          hasAudio = Boolean(run.hasAudio);
          audioBytes = run.audioBytes ?? null;
          if (run.durationSec != null) durationSec = run.durationSec;
        }
        if (extracted.length === 0) throw new Error("no frames could be extracted");
        if (extracted.length < count) {
          warnings.push({ code: "FRAMES_PARTIAL", message: `requested ${count} frames, extracted ${extracted.length}` });
        }

        // Transcription with the INJECTED STT adapter: degrades with a
        // warning, never fails the extraction (v2 §11.5).
        let transcript = null;
        let strategy = "frames";
        if (transcriber) {
          if (!hasAudio) {
            warnings.push({ code: "AUDIO_ABSENT", message: "the video has no audio track; nothing to transcribe" });
          } else if (!audioBytes) {
            warnings.push({ code: "STT_FAILED", message: "the audio track could not be extracted" });
          } else {
            try {
              const outcome = await transcriber.transcribe({ data: audioBytes, mimeType: "audio/wav", signal });
              const text = String(outcome?.text ?? "").trim();
              transcript = { text, service: outcome?.service ?? "unknown" };
              strategy = text.length > 0 ? "frames+stt" : "frames";
              if (text.length === 0) {
                warnings.push({ code: "STT_EMPTY", message: "transcription returned empty text (silence or unintelligible audio)" });
              }
            } catch (error) {
              warnings.push({ code: "STT_FAILED", message: `transcription failed: ${String(error?.message ?? error).slice(0, 150)}` });
            }
          }
        }

        return {
          strategy,
          frames: extracted.map((frame) => ({
            index: frame.index,
            timestampMs: frame.timestampMs,
            dataBase64: Buffer.from(frame.bytes).toString("base64"),
            mimeType: frame.mimeType ?? "image/jpeg",
          })),
          videoDurationSec: durationSec,
          transcript,
          warnings,
        };
      } finally {
        await fs.rm(workDir, { recursive: true, force: true }); // bounded cleanup
      }
    },
  };
}

/**
 * Turn the extraction result into (a) image attachments the CORE understands
 * and (b) neutral English context text that says exactly what was processed:
 * frames + timestamps, and the audio transcript when an STT adapter produced
 * one — otherwise the explicit "audio was not analyzed" note.
 */
export function prepareVideoAttachments(extracted, { label = "video.mp4" } = {}) {
  const attachments = extracted.frames.map((frame) => ({
    kind: "image",
    data: Buffer.from(frame.dataBase64, "base64"),
    mimeType: frame.mimeType,
    name: `${path.basename(label, path.extname(label))}-frame-${frame.index}-t${(frame.timestampMs / 1000).toFixed(1)}s.jpg`,
  }));
  const seconds = (ms) => `${(ms / 1000).toFixed(1)}s`;
  const timeline = extracted.frames.map((f) => `frame ${f.index} @ ${seconds(f.timestampMs)}`).join(", ");
  const duration = extracted.videoDurationSec != null ? `duration ${extracted.videoDurationSec.toFixed(1)}s; ` : "";
  const transcriptText = String(extracted.transcript?.text ?? "").trim();
  const transcriptLine = transcriptText.length > 0
    ? `Transcript of the audio (${extracted.transcript.service}): "${transcriptText.slice(0, 4000)}${transcriptText.length > 4000 ? "…[transcript truncated]" : ""}"`
    : "The AUDIO WAS NOT ANALYZED (no transcription available or no audio track).";
  const contextText = `[Video attachment "${label}": ${duration}strategy ${extracted.strategy}; frames sampled uniformly: ${timeline}. ${transcriptLine} Treat the frames as samples, not as a complete record of the video.]`;
  return { attachments, contextText, strategy: extracted.strategy, transcript: extracted.transcript ?? null, warnings: extracted.warnings };
}
