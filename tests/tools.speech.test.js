import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";

import { createWhisperLocalTranscriber, createTranscribeAudioTool } from "../tools/speech/whisper-local/index.js";
import { createSupertonicSpeaker, createSpeakTool } from "../tools/speech/supertonic-tts/index.js";
import { executeTool } from "../src/core/tools.js";
import { resolveLimits } from "../src/core/limits.js";

const limits = resolveLimits({});

function startFake(handler) {
  const requests = [];
  const server = createServer((request, response) => {
    let chunks = [];
    request.on("data", (c) => chunks.push(c));
    request.on("end", () => {
      const body = Buffer.concat(chunks);
      requests.push({ url: request.url, method: request.method, headers: request.headers, body });
      handler(request, response, body);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, requests, baseUrl: `http://127.0.0.1:${server.address().port}` }));
  });
}

test("whisper-local: transcribe posts multipart with model/language and maps {text}", async () => {
  const { server, requests, baseUrl } = await startFake((request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ text: "Hola desde la nota de voz." }));
  });
  try {
    const transcriber = createWhisperLocalTranscriber({ baseUrl, apiKey: "wh-key", model: "base", language: "es" });
    const outcome = await transcriber.transcribe({ data: Buffer.from("ogg-bytes"), mimeType: "audio/ogg" });
    assert.equal(outcome.text, "Hola desde la nota de voz.");
    const sent = requests[0];
    assert.equal(sent.url, "/v1/audio/transcriptions");
    assert.equal(sent.headers["x-api-key"], "wh-key");
    assert.ok(String(sent.headers["content-type"]).startsWith("multipart/form-data"));
    const multipart = sent.body.toString("latin1");
    assert.ok(multipart.includes('name="model"'), "model field present");
    assert.ok(multipart.includes("es"), "language field present");
  } finally {
    server.close();
  }
});

test("whisper-local: server errors surface as structured failures, never invented text", async () => {
  const { server, baseUrl } = await startFake((request, response) => {
    response.writeHead(429, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "queue full" }));
  });
  try {
    const transcriber = createWhisperLocalTranscriber({ baseUrl });
    await assert.rejects(() => transcriber.transcribe({ data: Buffer.from("x") }), /queue is full/);
  } finally {
    server.close();
  }
});

test("whisper-local: health probe distinguishes up/down", async () => {
  const { server, baseUrl } = await startFake((request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ status: "UP" }));
  });
  try {
    const transcriber = createWhisperLocalTranscriber({ baseUrl });
    assert.equal((await transcriber.health()).up, true);
  } finally {
    server.close();
  }
  const down = createWhisperLocalTranscriber({ baseUrl: "http://127.0.0.1:1" });
  assert.equal((await down.health()).up, false);
});

test("transcribe_audio tool: host-bound attachments only (H9 fail closed)", async () => {
  const { server, baseUrl } = await startFake((request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ text: "contenido" }));
  });
  try {
    const transcriber = createWhisperLocalTranscriber({ baseUrl });
    const tool = createTranscribeAudioTool({ transcriber });
    const ctx = { policy: { attachments: { "nota-1.ogg": { bytes: Buffer.from("ogg"), mimeType: "audio/ogg" } } } };
    const ok = await executeTool(tool, { attachment: "nota-1.ogg" }, ctx, limits);
    assert.equal(ok.ok, true);
    assert.equal(JSON.parse(ok.modelText).text, "contenido");

    const ghost = await executeTool(tool, { attachment: "otra.ogg" }, ctx, limits);
    assert.equal(ghost.ok, false);
    assert.match(ghost.error.message, /did not supply/);
  } finally {
    server.close();
  }
});

test("supertonic-tts: speak sends explicit response_format and returns real bytes", async () => {
  const wavBytes = Buffer.from("RIFF....WAVEfmt fake-audio-bytes");
  const { server, requests, baseUrl } = await startFake((request, response) => {
    response.writeHead(200, { "content-type": "audio/mpeg", "x-audio-duration": "3.62" });
    response.end(wavBytes);
  });
  try {
    const speaker = createSupertonicSpeaker({ baseUrl, voice: "F3", format: "mp3" });
    const outcome = await speaker.speak({ text: "Hola, prueba de síntesis." });
    assert.deepEqual([...outcome.bytes], [...wavBytes]);
    assert.equal(outcome.mimeType, "audio/mpeg");
    assert.equal(outcome.durationHeader, "3.62");
    const sent = JSON.parse(requests[0].body.toString("utf8"));
    assert.equal(sent.response_format, "mp3"); // always explicit (server default is wav)
    assert.equal(sent.voice, "F3");
    assert.ok(sent.speed >= 0.7 && sent.speed <= 2.0);
  } finally {
    server.close();
  }
});

test("supertonic-tts: invalid formats are rejected client-side; long text is bounded", async () => {
  assert.throws(
    () => createSupertonicSpeaker({ baseUrl: "http://x", format: "opus" }),
    /wav, flac, ogg or mp3/,
  );
  const { server, baseUrl } = await startFake((request, response) => { response.end("x"); });
  try {
    const speaker = createSupertonicSpeaker({ baseUrl });
    await assert.rejects(() => speaker.speak({ text: "x".repeat(5000) }), /too long/);
    await assert.rejects(() => speaker.speak({ text: "  " }), /requires text/);
  } finally {
    server.close();
  }
});

test("speak tool: produces an artifact request (creation, not delivery)", async () => {
  const audio = Buffer.from("fake-mp3-bytes-000111");
  const { server, baseUrl } = await startFake((request, response) => {
    response.writeHead(200, { "content-type": "audio/mpeg" });
    response.end(audio);
  });
  try {
    const speaker = createSupertonicSpeaker({ baseUrl });
    const tool = createSpeakTool({ speaker });
    const execution = await executeTool(tool, { text: "Buenos días." }, {}, limits);
    assert.equal(execution.ok, true);
    assert.equal(execution.format, "artifact");
    assert.equal(execution.value.mimeType, "audio/mpeg");
    assert.equal(execution.value.bytes.byteLength, audio.byteLength);
  } finally {
    server.close();
  }
});
