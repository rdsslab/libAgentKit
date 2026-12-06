/**
 * Video frames adapter tests (v2 §11.5): unit tests use a FAKE extractor
 * implementation (no ffmpeg); the real integration test generates a clip
 * with ffmpeg and is SKIPPED with an explicit reason when ffmpeg is absent.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createVideoFrameExtractor, prepareVideoAttachments, DEFAULTS } from "../tools/media/frames/index.js";
import { twoTonePng, BLUE, YELLOW } from "../eval/fixtures.mjs";

function fakeImplementation(framesPerCall = null) {
  let calls = 0;
  return async ({ timestamps }) => {
    calls += 1;
    const list = framesPerCall ?? timestamps;
    return {
      durationSec: 4.2,
      frames: list.map((t, index) => ({
        index,
        timestampMs: Math.round(t * 1000),
        bytes: twoTonePng({ width: 8, height: 8, left: BLUE, right: YELLOW }),
        mimeType: "image/jpeg",
      })),
      __calls: calls,
    };
  };
}

test("frames: uniform sampling with timestamps inside the window (fake implementation)", async () => {
  const extractor = createVideoFrameExtractor({ implementation: fakeImplementation(), maxFrames: 4, maxDurationSec: 60 });
  const extracted = await extractor.extractFrames({ data: Buffer.from("fake-video-bytes"), mimeType: "video/mp4" });
  assert.equal(extracted.strategy, "frames");
  assert.equal(extracted.frames.length, 4);
  assert.equal(extracted.videoDurationSec, 4.2);
  // Uniform: first frame near 0.525s of a 4.2s video (window/4*0.5)
  assert.ok(extracted.frames[0].timestampMs > 300 && extracted.frames[0].timestampMs < 700, `t0=${extracted.frames[0].timestampMs}`);
  // Strictly increasing timestamps, in order
  for (let i = 1; i < extracted.frames.length; i += 1) {
    assert.ok(extracted.frames[i].timestampMs > extracted.frames[i - 1].timestampMs);
  }
  // Decodable base64 payload per frame
  assert.ok(Buffer.from(extracted.frames[0].dataBase64, "base64").byteLength > 0);
});

test("frames: bounded — max duration window and frame cap produce warnings, never unbounded reads", async () => {
  let requested = null;
  const implementation = async ({ timestamps }) => {
    requested = timestamps;
    return { durationSec: 900, frames: timestamps.map((t, index) => ({ index, timestampMs: Math.round(t * 1000), bytes: Buffer.alloc(4), mimeType: "image/jpeg" })) };
  };
  const extractor = createVideoFrameExtractor({ implementation, maxFrames: 6, maxDurationSec: 30 });
  const extracted = await extractor.extractFrames({ data: Buffer.alloc(10), mimeType: "video/mp4" });
  assert.equal(requested.length, 6); // capped by maxFrames within the 30s window
  assert.ok(requested.every((t) => t <= 30));
  assert.ok(extracted.warnings.some((w) => w.code === "VIDEO_TRUNCATED"));
});

test("frames: input validation — empty bytes, oversize, non-video MIME", async () => {
  const extractor = createVideoFrameExtractor({ implementation: fakeImplementation() });
  await assert.rejects(() => extractor.extractFrames({ data: Buffer.alloc(0) }), /empty/);
  const big = createVideoFrameExtractor({ implementation: fakeImplementation(), maxVideoBytes: 10 });
  await assert.rejects(() => big.extractFrames({ data: Buffer.alloc(100), mimeType: "video/mp4" }), /exceeds/);
  await assert.rejects(() => extractor.extractFrames({ data: Buffer.alloc(4), mimeType: "image/png" }), /video\//);
});

test("frames: partial extraction warns instead of failing silently", async () => {
  const extractor = createVideoFrameExtractor({
    implementation: async ({ timestamps }) => ({ durationSec: 10, frames: timestamps.slice(0, 2).map((t, index) => ({ index, timestampMs: Math.round(t * 1000), bytes: Buffer.alloc(4), mimeType: "image/jpeg" })) }),
    maxFrames: 5,
  });
  const extracted = await extractor.extractFrames({ data: Buffer.alloc(4), mimeType: "video/mp4" });
  assert.ok(extracted.warnings.some((w) => w.code === "FRAMES_PARTIAL"));
  assert.equal(extracted.frames.length, 2);
});

test("frames: prepareVideoAttachments declares strategy and the un-analyzed audio", () => {
  const extracted = {
    strategy: "frames",
    videoDurationSec: 4.2,
    warnings: [],
    frames: [
      { index: 0, timestampMs: 525, dataBase64: Buffer.from("a").toString("base64"), mimeType: "image/jpeg" },
      { index: 1, timestampMs: 1575, dataBase64: Buffer.from("b").toString("base64"), mimeType: "image/jpeg" },
    ],
  };
  const prepared = prepareVideoAttachments(extracted, { label: "clip.mp4" });
  assert.equal(prepared.attachments.length, 2);
  assert.equal(prepared.attachments[0].kind, "image");
  assert.match(prepared.attachments[0].name, /frame-0-t0\.5s/);
  assert.match(prepared.contextText, /strategy frames/);
  assert.match(prepared.contextText, /AUDIO WAS NOT ANALYZED/);
  assert.match(prepared.contextText, /samples, not as a complete record/);
});

test("frames: temp files are cleaned up even on failure", async () => {
  const tmpRoot = os.tmpdir();
  const before = fs.readdirSync(tmpRoot).filter((d) => d.startsWith("agentkit-frames-")).length;
  const extractor = createVideoFrameExtractor({
    implementation: async () => { throw new Error("ffprobe broken"); },
  });
  await assert.rejects(() => extractor.extractFrames({ data: Buffer.alloc(4), mimeType: "video/mp4" }), /ffprobe broken/);
  const after = fs.readdirSync(tmpRoot).filter((d) => d.startsWith("agentkit-frames-")).length;
  assert.equal(after, before);
});

const FFMPEG = spawnSync("which", ["ffmpeg"]).status === 0 && spawnSync("which", ["ffprobe"]).status === 0;

function fakeImplementationWithAudio({ hasAudio = true, audioBytes = Buffer.from("fake-wav") } = {}) {
  return async ({ timestamps, withAudio }) => ({
    durationSec: 4.2,
    frames: timestamps.map((t, index) => ({
      index,
      timestampMs: Math.round(t * 1000),
      bytes: twoTonePng({ width: 8, height: 8, left: BLUE, right: YELLOW }),
      mimeType: "image/jpeg",
    })),
    hasAudio: withAudio ? hasAudio : false,
    audioBytes: withAudio && hasAudio ? audioBytes : null,
  });
}

test("frames+stt: injected transcriber transcribes the audio; strategy becomes frames+stt", async () => {
  const transcribed = [];
  const transcriber = {
    service: "whisper-fake",
    transcribe: async ({ data, mimeType }) => {
      transcribed.push({ bytes: Buffer.from(data).byteLength, mimeType });
      return { text: "El cielo despejado es azul.", service: "whisper-fake" };
    },
  };
  const extractor = createVideoFrameExtractor({ implementation: fakeImplementationWithAudio(), transcriber, maxFrames: 2 });
  const extracted = await extractor.extractFrames({ data: Buffer.alloc(10), mimeType: "video/mp4" });
  assert.equal(extracted.strategy, "frames+stt");
  assert.equal(extracted.transcript.text, "El cielo despejado es azul.");
  assert.equal(extracted.transcript.service, "whisper-fake");
  assert.equal(transcribed.length, 1);
  assert.equal(transcribed[0].mimeType, "audio/wav");
  const prepared = prepareVideoAttachments(extracted, { label: "clip.mp4" });
  assert.match(prepared.contextText, /frames\+stt/);
  assert.match(prepared.contextText, /Transcript of the audio \(whisper-fake\): "El cielo despejado es azul\."/);
  assert.ok(!prepared.contextText.includes("AUDIO WAS NOT ANALYZED"));
});

test("frames+stt: video without audio track → AUDIO_ABSENT, strategy stays frames", async () => {
  const extractor = createVideoFrameExtractor({
    implementation: fakeImplementationWithAudio({ hasAudio: false }),
    transcriber: { transcribe: async () => ({ text: "no debería llamarse", service: "x" }) },
    maxFrames: 2,
  });
  const extracted = await extractor.extractFrames({ data: Buffer.alloc(10), mimeType: "video/mp4" });
  assert.equal(extracted.strategy, "frames");
  assert.equal(extracted.transcript, null);
  assert.ok(extracted.warnings.some((w) => w.code === "AUDIO_ABSENT"));
  const prepared = prepareVideoAttachments(extracted);
  assert.match(prepared.contextText, /AUDIO WAS NOT ANALYZED/);
});

test("frames+stt: STT failure degrades with a warning, never fails the extraction", async () => {
  const extractor = createVideoFrameExtractor({
    implementation: fakeImplementationWithAudio(),
    transcriber: { transcribe: async () => { throw new Error("whisper down"); } },
    maxFrames: 2,
  });
  const extracted = await extractor.extractFrames({ data: Buffer.alloc(10), mimeType: "video/mp4" });
  assert.equal(extracted.strategy, "frames");
  assert.equal(extracted.transcript, null);
  const sttFailed = extracted.warnings.find((w) => w.code === "STT_FAILED");
  assert.ok(sttFailed);
  assert.match(sttFailed.message, /whisper down/);
});

test("frames+stt: invalid transcriber rejected at creation", () => {
  assert.throws(() => createVideoFrameExtractor({ transcriber: { noTranscribe: true } }), /transcribe/);
});

test("frames: REAL integration with ffmpeg — generated clip, blue first, yellow last", { skip: !FFMPEG ? "system ffmpeg/ffprobe not installed (integration is opt-in, v2 §11.5)" : false }, async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentkit-frames-it-"));
  try {
    const clipPath = path.join(workDir, "clip.mp4");
    execFileSync("ffmpeg", [
      "-y",
      "-f", "lavfi", "-i", "color=c=blue:size=64x64:duration=1",
      "-f", "lavfi", "-i", "color=c=yellow:size=64x64:duration=1",
      "-filter_complex", "[0][1]concat=n=2:v=1[a]", "-map", "[a]", "-pix_fmt", "yuv420p", clipPath,
    ], { timeout: 30_000 });
    const extractor = createVideoFrameExtractor({ maxFrames: 2, width: 64 });
    const extracted = await extractor.extractFrames({ data: fs.readFileSync(clipPath), mimeType: "video/mp4" });
    assert.equal(extracted.strategy, "frames");
    assert.equal(extracted.frames.length, 2);
    assert.ok(extracted.frames[0].timestampMs < 1000); // blue segment
    assert.ok(extracted.frames[1].timestampMs >= 1000); // yellow segment
    assert.equal(extracted.videoDurationSec >= 1.9, true);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("frames: REAL audio extraction — a tone clip yields non-empty audio for the transcriber", { skip: !FFMPEG ? "system ffmpeg/ffprobe not installed" : false }, async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentkit-frames-audio-"));
  try {
    const clipPath = path.join(workDir, "tone.mp4");
    execFileSync("ffmpeg", [
      "-y", "-loglevel", "error",
      "-f", "lavfi", "-i", "color=c=gray:size=32x32:duration=1",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
      "-shortest", "-pix_fmt", "yuv420p", clipPath,
    ], { timeout: 30_000 });
    const calls = [];
    const transcriber = {
      transcribe: async ({ data, mimeType }) => {
        calls.push({ bytes: data.byteLength, mimeType });
        return { text: "", service: "fake" }; // a tone: empty transcript is honest
      },
    };
    const extractor = createVideoFrameExtractor({ implementation: undefined, transcriber, maxFrames: 1, width: 32 });
    const extracted = await extractor.extractFrames({ data: fs.readFileSync(clipPath), mimeType: "video/mp4" });
    assert.equal(extracted.strategy, "frames"); // empty transcript → frames
    assert.equal(calls.length, 1);
    assert.ok(calls[0].bytes > 1000, `real audio bytes expected, got ${calls[0].bytes}`);
    assert.equal(calls[0].mimeType, "audio/wav");
    assert.ok(extracted.warnings.some((w) => w.code === "STT_EMPTY"));
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
