/**
 * Caso de uso: visión con video.
 *
 * Offline: ffmpeg extrae fotogramas de un clip generado con lavfi (ffmpeg está
 * disponible en esta máquina; si no, se omite), el contexto de video coloca
 * los frames y el proveedor scripted los recibe como imágenes.
 * Live (AGENTKIT_LIVE=1): analyzeVideo completo contra Ollama.
 */

import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { askAgent } from "../../src/agent.js";
import { analyzeVideo, prepareVideoContext } from "../../src/video.js";
import { assert, registerScriptedAdapter, isLive, liveSkipReason, liveModels } from "./helpers.js";

let ffmpegAvailable = true;
try {
	execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
} catch {
	ffmpegAvailable = false;
}
const ffmpegSkip = () => (ffmpegAvailable ? false : "ffmpeg no disponible");

/** Clip MP4 de 2s: azul el primer segundo, amarillo el segundo. */
async function makeTestVideo() {
	const dir = await mkdtemp(path.join(tmpdir(), "agentkit-video-"));
	const file = path.join(dir, "clip.mp4");
	execFileSync("ffmpeg", [
		"-y", "-loglevel", "error",
		"-f", "lavfi", "-i", "color=c=blue:size=160x120:rate=10:duration=1",
		"-f", "lavfi", "-i", "color=c=yellow:size=160x120:rate=10:duration=1",
		"-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[out]",
		"-map", "[out]", "-pix_fmt", "yuv420p", file,
	], { stdio: "ignore" });
	return { dir, file };
}

test("offline: prepareVideoContext extrae frames y los coloca en history", { skip: ffmpegSkip(), timeout: 60_000 }, async () => {
	const { dir, file } = await makeTestVideo();
	try {
		const data = await readFile(file);
		const sttFake = { transcribe: async () => ({ text: "" }) };
		const context = await prepareVideoContext({
			video: data,
			stt: sttFake,
			strategy: "frames",
			prompt: "Describe the video.",
			maxFramesOverride: undefined,
			frames: { maxFrames: 2, width: 160 },
		});
		assert.ok(context.frames.length >= 1, "debió extraer al menos un frame");
		assert.equal(context.history.length, 1);
		const parts = context.history[0].content;
		const imageParts = parts.filter((part) => part?.type === "image_url");
		assert.ok(imageParts.length >= 1, "los frames van como image_url");
		assert.equal(context.meta.frameCount, context.frames.length);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("offline: askAgent entrega los frames del video al proveedor como imágenes", { skip: ffmpegSkip(), timeout: 60_000 }, async () => {
	const { dir, file } = await makeTestVideo();
	try {
		const data = await readFile(file);
		const sttFake = { transcribe: async () => ({ text: "" }) };
		const context = await prepareVideoContext({
			video: data,
			stt: sttFake,
			strategy: "frames",
			prompt: "¿Qué color predominó al final?",
			frames: { maxFrames: 2, width: 160 },
		});
		const log = [];
		const provider = registerScriptedAdapter("mock-video-ok", [{ text: "Amarillo." }], log);
		const result = await askAgent({
			provider: { provider },
			prompt: context.prompt,
			history: context.history,
			images: context.images,
		});
		assert.ok(result.text.length > 0);
		// Los frames viajan dentro de los prompts como data URLs image/jpeg.
		const promptsText = JSON.stringify(log.map((entry) => entry.prompts));
		assert.ok(promptsText.includes("data:image/jpeg;base64,"), "el proveedor debió recibir frames en el prompt");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("offline: sin STT el video degrada con aviso visible y conserva frames", { skip: ffmpegSkip(), timeout: 60_000 }, async () => {
	const { dir, file } = await makeTestVideo();
	try {
		const data = await readFile(file);
		const context = await prepareMediaVideoWithoutStt(data);
		assert.ok(context.media.frameCount >= 1, `frameCount=${context.media.frameCount}`);
		assert.match(context.promptText, /not transcribed/i);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

// prepareMediaContext (ruta de askAgent) con video y sin STT configurado.
async function prepareMediaVideoWithoutStt(data) {
	const { prepareMediaContext } = await import("../../src/media-context.js");
	const context = await prepareMediaContext({
		attachments: [{ kind: "video", data, mimeType: "video/mp4", name: "clip.mp4" }],
		provider: { provider: "ollama", model: "vision" },
		media: { maxFrames: 2, frameWidth: 160 },
		config: { stt: { providers: {} } },
	});
	return context;
}

test("live: analyzeVideo responde sobre el contenido del clip (frames reales)", { skip: liveSkipReason() || ffmpegSkip(), timeout: 300_000 }, async () => {
	const { dir, file } = await makeTestVideo();
	try {
		const data = await readFile(file);
		for (const model of liveModels()) {
			const result = await analyzeVideo({
				provider: {
					provider: "ollama",
					model,
					baseUrl: process.env.AGENTKIT_OLLAMA_URL || "http://127.0.0.1:11434",
					temperature: 0.2,
					num_ctx: 8192,
					maxTokens: 256,
					// H17 del informe: HAY DOS timeouts y hay que subir AMBOS —
					// `timeout` (SDK OpenAI, default 60 s) y `responseTimeout`
					// (envoltorio externo). La evaluación de frames en CPU
					// supera los 60 s sin GPU.
					timeout: 240000,
					responseTimeout: 240000,
				},
				video: data,
				strategy: "frames",
				frames: { maxFrames: 3, width: 320 },
				prompt: "The video shows one solid color first and another solid color after. Answer in Spanish with the TWO colors in order, separated by a comma.",
				// Streaming: el camino recomendado para turnos largos (evita el
				// corte de respuesta no-streaming y reporta progreso).
				askAgentOptions: { onTextDelta: () => {} },
			});
			assert.ok(result.text.trim().length > 0, `[${model}] respuesta vacía`);
			const normalized = result.text.toLowerCase();
			assert.ok(
				/azul|blue/.test(normalized) && /amarill|yellow/.test(normalized),
				`[${model}] esperaba azul y amarillo, obtuve: ${result.text.slice(0, 160)}`,
			);
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
