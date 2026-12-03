/**
 * Caso de uso: visión con imágenes.
 *
 * Offline: la imagen llega intacta al adapter (data URL), el envelope informa
 * la estrategia y un proveedor sin soporte de imagen degrada con aviso.
 * Live (AGENTKIT_LIVE=1): los modelos declarados describen un PNG azul/amarillo.
 */

import { test } from "node:test";
import { askAgent } from "../../src/agent.js";
import { prepareMediaContext, providerSupportedMedia } from "../../src/media-context.js";
import { assert, makePng, BLUE_YELLOW_PIXEL, registerScriptedAdapter, isLive, liveSkipReason, liveModels, liveProvider } from "./helpers.js";

const png = makePng({ pixel: BLUE_YELLOW_PIXEL });

test("offline: la imagen se adjunta al último mensaje user y llega al proveedor", async () => {
	const log = [];
	const provider = registerScriptedAdapter("mock-vision-ok", [{ text: "Veo una imagen con dos colores." }], log);
	const result = await askAgent({
		provider: { provider },
		attachments: [{ kind: "image", data: png, mimeType: "image/png", name: "mitades.png" }],
		messages: [{ role: "user", content: "¿Qué colores tiene la imagen?" }],
		includeDiagnostics: true,
	});
	assert.equal(typeof result.text, "string");
	assert.ok(result.text.length > 0);
	// El adapter scripted registró exactamente una imagen.
	assert.equal(log[0].images.length, 1);
	// El envelope describe el adjunto como imagen nativa.
	const processed = result.media?.processed ?? [];
	assert.ok(processed.some((item) => item.strategy === "native-image"), `processed=${JSON.stringify(processed)}`);
});

test("offline: prepareMediaContext convierte la imagen a data URL con su mime", async () => {
	const context = await prepareMediaContext({
		attachments: [{ kind: "image", data: png, mimeType: "image/png", name: "mitades.png" }],
		provider: { provider: "ollama", model: "x" },
	});
	assert.equal(context.images.length, 1);
	assert.match(String(context.images[0]), /^data:image\/png;base64,/);
});

test("offline: un proveedor declarado sin imágenes degrada con aviso, sin fallar el turno", async () => {
	const textOnlyProvider = {
		provider: "ollama",
		model: "texto-only",
		media: { supportedMedia: [] }, // sin capacidad de serializar imágenes
	};
	const context = await prepareMediaContext({
		attachments: [{ kind: "image", data: png, mimeType: "image/png", name: "foto.png" }],
		provider: textOnlyProvider,
	});
	assert.equal(context.images.length, 0);
	const codes = context.media.warnings.map((w) => w.code);
	assert.ok(codes.includes("NATIVE_MEDIA_UNSUPPORTED"), `warnings=${JSON.stringify(codes)}`);
	assert.match(context.promptText, /not attached/i);
});

test("offline: el registro de capacidades por adaptador gobierna providerSupportedMedia", () => {
	assert.deepEqual(providerSupportedMedia("ollama"), ["image"]);
	assert.ok(providerSupportedMedia("google-gemini").includes("video"));
	// El host puede sobreescribir por proveedor sin tocar el registro.
	const override = providerSupportedMedia({ provider: "ollama", media: { supportedMedia: ["image", "audio"] } });
	assert.deepEqual(override, ["image", "audio"]);
});

test("live: el modelo describe la mitad izquierda azul del PNG (visión real)", { skip: liveSkipReason(), timeout: 180_000 }, async () => {
	for (const model of liveModels()) {
		const result = await askAgent({
			provider: liveProvider(model),
			images: [png],
			messages: [{ role: "user", content: "Look at the image. Answer with ONE word: what color is the LEFT half? Respond in Spanish." }],
		});
		assert.equal(typeof result.text, "string");
		assert.ok(result.text.trim().length > 0, `[${model}] respuesta vacía`);
		const normalized = result.text.toLowerCase();
		assert.ok(
			/azul|blue/.test(normalized),
			`[${model}] esperaba "azul" en la respuesta, obtuve: ${result.text.slice(0, 120)}`,
		);
	}
});
