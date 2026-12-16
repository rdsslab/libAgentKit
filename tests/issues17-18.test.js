import test from "node:test";
import assert from "node:assert/strict";

import { createAgent } from "../src/core/session.js";
import { createOllamaProvider } from "../src/providers/ollama.js";
import { resolveModelProfile } from "../src/providers/model-profile.js";
import { autoLimitsFromProvider } from "../compose/batteries-runtime.js";
import { imageDimensions, decodePng, encodePng, downscalePng } from "../src/core/image-resize.js";
import { resolveLimits } from "../src/core/limits.js";
import { createFakeProvider } from "./helpers.js";

/**
 * Issues #17/#18 (evidencia 2026-12-16, lfm3-omni:2b en CPU):
 * #17 tope de resolución de adjuntos, abort por repetición del provider y
 *     perfil tiny/small con visión.
 * #18 histéresis de compactación, señal de respuesta atrapada y detalles de
 *     SUMMARY_DERIVED.
 */

// PNG de prueba: `width`×2, mitad izquierda negra / derecha blanca (grayscale).
function makeTestPng(width) {
  const pixels = new Uint8Array(width * 2 * 1);
  for (let y = 0; y < 2; y += 1) {
    for (let x = 0; x < width; x += 1) {
      pixels[y * width + x] = x < width / 2 ? 0 : 255;
    }
  }
  return encodePng({ width, height: 2, colorType: 0, pixels });
}

// Cabecera JPEG mínima con SOF0 (dimensiones legibles sin decodificar).
function makeFakeJpeg(width, height) {
  const bytes = [
    0xff, 0xd8,             // SOI
    0xff, 0xc0,             // SOF0
    0x00, 0x0c,             // longitud del segmento
    0x08,                   // precision
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x00, 0x00, 0x00, 0x00, 0x00, // relleno para cumplir la longitud
  ];
  return new Uint8Array(bytes);
}

// ---------------------------------------------------------------------------
// #17 — imageDimensions / downscalePng (sin dependencias)
// ---------------------------------------------------------------------------

test("#17: imageDimensions lee PNG (IHDR) y JPEG (SOF) sin decodificar", () => {
  const png = makeTestPng(64);
  assert.deepEqual(imageDimensions(png), { format: "png", width: 64, height: 2 });
  const jpeg = makeFakeJpeg(2800, 1500);
  assert.deepEqual(imageDimensions(jpeg), { format: "jpeg", width: 2800, height: 1500 });
  assert.equal(imageDimensions(new Uint8Array([1, 2, 3, 4])), null);
  assert.equal(imageDimensions(new Uint8Array(0)), null);
});

test("#17: downscalePng reduce el lado mayor preservando proporciones y promediando", () => {
  const png = makeTestPng(200); // 200×2, mitad negra / mitad blanca
  const result = downscalePng(png, 100);
  assert.ok(result);
  assert.equal(result.width, 100);
  assert.equal(result.height, 1);
  const decoded = decodePng(result.bytes);
  assert.equal(decoded.width, 100);
  // Bloque 0-49 cubre columnas negras → 0; bloque 50-99 cubre blancas → 255.
  assert.equal(decoded.pixels[0], 0);
  assert.equal(decoded.pixels[99], 255);
});

test("#17: downscalePng devuelve null cuando no hace falta reducir o el PNG no es procesable", () => {
  const small = makeTestPng(64);
  assert.equal(downscalePng(small, 1280), null);
  const interlaced = makeTestPng(64);
  interlaced[28] = 1; // byte de interlace del IHDR: el decodificador lo rechaza
  assert.equal(downscalePng(interlaced, 8), null);
});

// ---------------------------------------------------------------------------
// #17 — limits.attachmentImageMaxEdge en la sesión
// ---------------------------------------------------------------------------

function visionProvider() {
  return createFakeProvider({ script: [{ text: "ok" }], capabilities: { vision: true } });
}

function sentImageDimensions(provider, callIndex = 0) {
  const turn = provider.calls[callIndex];
  const userTurn = turn.messages.find((m) => m.role === "user");
  const image = userTurn?.images?.[0];
  assert.ok(image, "el turno debe llevar la imagen");
  return { image, dims: imageDimensions(Buffer.from(image.dataBase64, "base64")) };
}

test("#17: default off envía la imagen tal cual (comportamiento histórico)", async () => {
  const provider = visionProvider();
  const agent = createAgent({ provider, tools: [] });
  const png = makeTestPng(2000);
  const r = await agent.createSession({ id: "s" }).send({
    messageId: "u1",
    text: "¿qué es esto?",
    attachments: [{ name: "foto.png", mimeType: "image/png", data: png }],
  });
  assert.equal(r.status, "completed");
  assert.ok(!r.warnings.some((w) => w.code === "ATTACHMENT_IMAGE_DOWNSCALED"));
  assert.ok(!r.warnings.some((w) => w.code === "ATTACHMENT_IMAGE_UNRESIZED"));
  const { dims } = sentImageDimensions(provider);
  assert.deepEqual(dims, { format: "png", width: 2000, height: 2 });
});

test("#17: attachmentImageMaxEdge reduce el PNG en el cliente y avisa DOWNSCALED", async () => {
  const provider = visionProvider();
  const agent = createAgent({ provider, tools: [], limits: { attachmentImageMaxEdge: 1280 } });
  const png = makeTestPng(2000);
  const r = await agent.createSession({ id: "s" }).send({
    messageId: "u1",
    text: "¿qué es esto?",
    attachments: [{ name: "foto.png", mimeType: "image/png", data: png }],
  });
  assert.equal(r.status, "completed");
  const { dims } = sentImageDimensions(provider);
  assert.ok(dims && Math.max(dims.width, dims.height) <= 1280, `enviada a ${JSON.stringify(dims)}`);
  const w = r.warnings.find((x) => x.code === "ATTACHMENT_IMAGE_DOWNSCALED");
  assert.ok(w);
  assert.equal(w.details.via, "builtin");
  assert.equal(w.details.maxEdge, 1280);
  assert.equal(w.details.from.width, 2000);
  assert.ok(w.details.to.bytes <= png.byteLength);
});

test("#17: imagen bajo el tope no se toca (sin warnings)", async () => {
  const provider = visionProvider();
  const agent = createAgent({ provider, tools: [], limits: { attachmentImageMaxEdge: 1280 } });
  const png = makeTestPng(800);
  const r = await agent.createSession({ id: "s" }).send({
    messageId: "u1",
    text: "¿qué es esto?",
    attachments: [{ name: "foto.png", mimeType: "image/png", data: png }],
  });
  assert.equal(r.status, "completed");
  assert.ok(!r.warnings.some((w) => w.code.startsWith("ATTACHMENT_IMAGE")));
  const { dims } = sentImageDimensions(provider);
  assert.deepEqual(dims, { format: "png", width: 800, height: 2 });
});

test("#17: JPEG grande sin reescalador pasa tal cual con UNRESIZED (nunca se pierde el adjunto)", async () => {
  const provider = visionProvider();
  const agent = createAgent({ provider, tools: [], limits: { attachmentImageMaxEdge: 1280 } });
  const jpeg = makeFakeJpeg(1920, 1080);
  const r = await agent.createSession({ id: "s" }).send({
    messageId: "u1",
    text: "¿qué es esto?",
    attachments: [{ name: "foto.jpg", mimeType: "image/jpeg", data: jpeg }],
  });
  assert.equal(r.status, "completed");
  const w = r.warnings.find((x) => x.code === "ATTACHMENT_IMAGE_UNRESIZED");
  assert.ok(w);
  assert.equal(w.details.reason, "no_resizer");
  assert.equal(w.details.width, 1920);
  const { image } = sentImageDimensions(provider);
  assert.equal(image.dataBase64, Buffer.from(jpeg).toString("base64"), "la imagen se envía intacta");
});

test("#17: el hook attachmentImageResizer reduce lo que el núcleo no puede (JPEG)", async () => {
  const smallPng = makeTestPng(640);
  let receivedInfo = null;
  const provider = visionProvider();
  const agent = createAgent({
    provider,
    tools: [],
    limits: { attachmentImageMaxEdge: 1280 },
    attachmentImageResizer: async (bytes, info) => {
      receivedInfo = info;
      assert.ok(bytes instanceof Uint8Array);
      return smallPng;
    },
  });
  const r = await agent.createSession({ id: "s" }).send({
    messageId: "u1",
    text: "¿qué es esto?",
    attachments: [{ name: "foto.jpg", mimeType: "image/jpeg", data: makeFakeJpeg(1920, 1080) }],
  });
  const w = r.warnings.find((x) => x.code === "ATTACHMENT_IMAGE_DOWNSCALED");
  assert.ok(w);
  assert.equal(w.details.via, "host");
  assert.equal(receivedInfo.mimeType, "image/jpeg");
  assert.equal(receivedInfo.maxEdge, 1280);
  const { dims } = sentImageDimensions(provider);
  assert.deepEqual(dims, { format: "png", width: 640, height: 2 });
});

test("#17: un reescalador que no reduce se trata como fallo (UNRESIZED)", async () => {
  const provider = visionProvider();
  const agent = createAgent({
    provider,
    tools: [],
    limits: { attachmentImageMaxEdge: 1280 },
    attachmentImageResizer: async () => makeFakeJpeg(1920, 1080), // no reduce
  });
  const r = await agent.createSession({ id: "s" }).send({
    messageId: "u1",
    text: "¿qué es esto?",
    attachments: [{ name: "foto.jpg", mimeType: "image/jpeg", data: makeFakeJpeg(1920, 1080) }],
  });
  const w = r.warnings.find((x) => x.code === "ATTACHMENT_IMAGE_UNRESIZED");
  assert.ok(w);
  assert.equal(w.details.reason, "resizer_failed");
});

test("#17: attachmentImageResizer no función falla al construir", () => {
  const provider = visionProvider();
  assert.throws(
    () => createAgent({ provider, tools: [], attachmentImageResizer: "no-es-funcion" }).createSession({ id: "s" }),
    TypeError,
  );
});

test("#17: limits.attachmentImageMaxEdge valida (default 0, enteros ≥ 0)", () => {
  assert.equal(resolveLimits({}).attachmentImageMaxEdge, 0);
  assert.equal(resolveLimits({ attachmentImageMaxEdge: 1280 }).attachmentImageMaxEdge, 1280);
  assert.throws(() => resolveLimits({ attachmentImageMaxEdge: -1 }), TypeError);
  assert.throws(() => resolveLimits({ attachmentImageMaxEdge: 1.5 }), TypeError);
});

// ---------------------------------------------------------------------------
// #17 — PROVIDER_REPEAT_ABORT → statusReason "repeat_abort"
// ---------------------------------------------------------------------------

test("#17: el abort por bucle de tokens de Ollama llega como statusReason repeat_abort", async () => {
  let chatCalls = 0;
  const provider = createOllamaProvider({
    baseUrl: "http://fake",
    model: "m",
    fetchImpl: async (url) => {
      // La detección de capacidades (refreshCapabilities) también fetch-ea;
      // solo se cuentan las llamadas de chat.
      if (String(url).includes("/api/chat")) chatCalls += 1;
      return new Response(JSON.stringify({ error: "prediction aborted, token repeat limit reached" }), { status: 500 });
    },
  });
  const agent = createAgent({ provider, tools: [] });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "hola" });
  assert.equal(r.status, "failed");
  assert.equal(r.statusReason, "repeat_abort");
  assert.equal(r.error.code, "PROVIDER_REPEAT_ABORT");
  // No es reintentable a ciegas: el mismo prompt vuelve a abortar.
  assert.equal(chatCalls, 1, "sin reintentos del provider");
});

test("#17: un 500 genérico sigue siendo PROVIDER_UNAVAILABLE (no se reclasifica)", async () => {
  const provider = createOllamaProvider({
    baseUrl: "http://fake",
    model: "m",
    fetchImpl: async () => new Response(JSON.stringify({ error: "something else broke" }), { status: 500 }),
  });
  const agent = createAgent({ provider, tools: [], limits: { providerRetries: 0 } });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "hola" });
  assert.equal(r.status, "failed");
  assert.equal(r.statusReason, "provider_error");
  assert.equal(r.error.code, "PROVIDER_UNAVAILABLE");
});

// ---------------------------------------------------------------------------
// #17 — perfil tiny/small con visión en CPU
// ---------------------------------------------------------------------------

test("#17: el perfil tiny/small con visión en CPU deriva attachmentImageMaxEdge 1280", () => {
  const profile = resolveModelProfile({
    parameterSizeB: 1.7,
    capabilities: { vision: { value: "supported" } },
    host: { cpuOnly: true },
  });
  assert.equal(profile.name, "small"); // 1.7B ≤ 3B
  assert.equal(profile.limits.attachmentImageMaxEdge, 1280);
  assert.ok(profile.notes.some((n) => n.includes("1280")), "nota sobre el tope de imagen");
  // La temperatura NO se cambia (decisión del host): el perfil la documenta.
  assert.equal(profile.options.temperature, 0.5);
});

test("#17: sin visión (o host rápido) el perfil no deriva el tope", () => {
  const sinVision = resolveModelProfile({ parameterSizeB: 1.7, host: { cpuOnly: true } });
  assert.equal(sinVision.limits.attachmentImageMaxEdge, undefined);
  const conGpu = resolveModelProfile({
    parameterSizeB: 1.7,
    capabilities: { vision: { value: "supported" } },
    host: { cpuOnly: false },
  });
  assert.equal(conGpu.limits.attachmentImageMaxEdge, undefined);
  const grande = resolveModelProfile({
    parameterSizeB: 8,
    capabilities: { vision: { value: "supported" } },
    host: { cpuOnly: true },
  });
  assert.equal(grande.limits.attachmentImageMaxEdge, undefined);
});

test("#17: autoLimitsFromProvider propaga la visión detectada", () => {
  const provider = {
    id: "ollama",
    model: "lfm3-omni:2b",
    capabilities: () => ({
      vision: { value: "supported", source: "detected" },
      toolCalling: { value: "unknown", source: "none" },
      contextWindow: { value: 32768, source: "detected" },
    }),
    modelInfo: () => ({ parameterSize: "1.7B", parameterSizeB: 1.7, family: "lfm", contextLength: 32768 }),
    async chat() { return { text: "ok", toolCalls: [], usage: null }; },
  };
  const limits = autoLimitsFromProvider(provider);
  assert.equal(limits.attachmentImageMaxEdge, 1280);
});

// ---------------------------------------------------------------------------
// #18 — respuesta atrapada (RESPONSE_STUCK_REPEAT)
// ---------------------------------------------------------------------------

test("#18: respuesta verbatim idéntica a la anterior avisa RESPONSE_STUCK_REPEAT", async () => {
  const provider = createFakeProvider({ script: [{ text: "no puedo verificar eso" }, { text: "no puedo verificar eso" }] });
  const agent = createAgent({ provider, tools: [] });
  const session = agent.createSession({ id: "s" });
  const r1 = await session.send({ messageId: "u1", text: "¿puedes?" });
  assert.ok(!r1.warnings.some((w) => w.code === "RESPONSE_STUCK_REPEAT"), "primer turno: sin señal");
  const r2 = await session.send({ messageId: "u2", text: "¿y ahora?" });
  const w = r2.warnings.find((x) => x.code === "RESPONSE_STUCK_REPEAT");
  assert.ok(w, "segundo turno idéntico: debe avisar");
  assert.equal(w.details.previousMessageId, r1.messageId);
  assert.equal(r2.status, "completed", "la señal no cambia el estado del turno");
});

test("#18: la comparación normaliza espacios (no engaña un salto de línea)", async () => {
  const provider = createFakeProvider({ script: [{ text: "la misma respuesta" }, { text: "  la misma\nrespuesta  " }] });
  const agent = createAgent({ provider, tools: [] });
  const session = agent.createSession({ id: "s" });
  await session.send({ messageId: "u1", text: "¿puedes?" });
  const r2 = await session.send({ messageId: "u2", text: "¿y ahora?" });
  assert.ok(r2.warnings.some((w) => w.code === "RESPONSE_STUCK_REPEAT"));
});

test("#18: respuestas distintas no disparan la señal", async () => {
  const provider = createFakeProvider({ script: [{ text: "respuesta A" }, { text: "respuesta B" }] });
  const agent = createAgent({ provider, tools: [] });
  const session = agent.createSession({ id: "s" });
  await session.send({ messageId: "u1", text: "uno" });
  const r2 = await session.send({ messageId: "u2", text: "dos" });
  assert.ok(!r2.warnings.some((w) => w.code === "RESPONSE_STUCK_REPEAT"));
});

// ---------------------------------------------------------------------------
// #18 — histéresis de compactación + detalles de SUMMARY_DERIVED
// ---------------------------------------------------------------------------

test("#18: la compactación automática deja margen (histéresis) y no re-dispara por turno", async () => {
  const events = [];
  const provider = createFakeProvider({ script: [{ text: "ok" }] });
  const agent = createAgent({ provider, tools: [], limits: { compactAtMessages: 10 } });
  const session = agent.createSession({ id: "s", onEvent: (e) => events.push(e) });
  // 8 envíos = 16 entradas. Sin histéresis (objetivo exacto 10) la compactación
  // automática correría en los envíos 6 Y 7; con histéresis (objetivo 80% = 8)
  // solo en el 6 — el historial crece hasta 10 de nuevo antes del siguiente disparo.
  for (let i = 0; i < 8; i += 1) {
    await session.send({ messageId: `u-${i}`, text: `mensaje ${i}` });
  }
  const compactions = events.filter((e) => e.type === "compaction.finished");
  assert.equal(compactions.length, 1, `compactaciones: ${compactions.length}`);
  const state = session.exportState();
  // Cota viva: el trigger corre ANTES de cada envío, así que tras el último
  // commit el historial puede quedar en límite + un turno (10 + 2).
  assert.ok(state.session.history.length <= 12, `history=${state.session.history.length}`);
});

test("#18: SUMMARY_DERIVED lleva detalles de resumen vs historial real", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }] });
  const agent = createAgent({ provider, tools: [], limits: { compactAtMessages: 4 } });
  const session = agent.createSession({ id: "s" });
  for (let i = 0; i < 6; i += 1) {
    await session.send({ messageId: `u-${i}`, text: `mensaje ${i}` });
  }
  const last = await session.send({ messageId: "u-last", text: "una más" });
  const w = last.warnings.find((x) => x.code === "SUMMARY_DERIVED");
  assert.ok(w);
  assert.ok(w.details.summaryChars > 0, "summaryChars");
  assert.ok(w.details.compactedEntries > 0, "compactedEntries (summary.from)");
  assert.ok(w.details.activeEntries > 0, "activeEntries");
});