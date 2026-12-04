// Tests for the v0.8.1 P1–P3 work: SSRF guard, multi-root terminal policy,
// policyConfig propagation, and the filesystem-free harness context.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
	AgentSession,
	MemoryStore,
	HARNESS_FEATURE_STATUSES,
	createHarnessContext,
	cleanWebQuery,
	createTerminalTool,
	enrichWebResults,
	harnessSnapshot,
	isPrivateHost,
	isPublicHttpUrl,
	looksLikeWebQuery,
	mergeHarnessContext,
	normalizeVerificationResult,
	renderHarnessPrompt,
	restoreHarnessContext,
	shouldRunPreSearch,
	verifyUnverifiedCitations,
} from "../src/index.js";
import { createFileHarnessStore } from "../src/harness-file.js";

const provider = (extra = {}) => ({ provider: "fake-harness", model: "fake-1", contextLength: 100000, ...extra });

const makeSession = (options = {}) => {
	const events = [];
	const calls = [];
	const session = new AgentSession({
		provider: provider(),
		system: "Eres un asistente de prueba.",
		config: {},
		memory: { mode: "lexical" },
		onEvent: (event) => events.push(event),
		askAgentFn: async (request) => {
			calls.push(request);
			return { text: "ok" };
		},
		...options,
	});
	return { session, events, calls };
};

// ---------------------------------------------------------------------------
// SSRF guard
// ---------------------------------------------------------------------------

test("network: detecta loopback, rangos privados, metadata y sufijos internos", () => {
	for (const host of [
		"127.0.0.1",
		"10.1.2.3",
		"172.16.0.10",
		"192.168.1.5",
		"169.254.169.254",
		"100.64.0.1",
		"0.0.0.0",
		"224.0.0.1",
		"2130706433", // 127.0.0.1 as a single integer
		"0x7f000001", // 127.0.0.1 in hex
		"localhost",
		"api.internal",
		"printer.local",
		"metadata.google.internal",
		"::1",
		"fc00::1",
		"fe80::1",
		"::ffff:127.0.0.1",
	]) {
		assert.equal(isPrivateHost(host), true, `${host} debería ser privada`);
	}

	for (const host of ["example.com", "8.8.8.8", "1.1.1.1", "2001:4860:4860::8888"]) {
		assert.equal(isPrivateHost(host), false, `${host} debería ser pública`);
	}
});

test("network: isPublicHttpUrl solo acepta http(s) públicos", () => {
	assert.equal(isPublicHttpUrl("https://example.com/docs"), true);
	assert.equal(isPublicHttpUrl("http://example.com"), true);
	assert.equal(isPublicHttpUrl("http://127.0.0.1:8080/admin"), false);
	assert.equal(isPublicHttpUrl("http://169.254.169.254/latest/meta-data"), false);
	assert.equal(isPublicHttpUrl("file:///etc/passwd"), false);
	assert.equal(isPublicHttpUrl("javascript:alert(1)"), false);
	assert.equal(isPublicHttpUrl("no es una url"), false);
	assert.equal(isPublicHttpUrl(""), false);
});

test("verifyUnverifiedCitations: no hace fetch de URLs privadas (SSRF)", async () => {
	let fetches = 0;
	const result = await verifyUnverifiedCitations({
		sourceCheck: { invalid: ["http://127.0.0.1:11434/api", "http://169.254.169.254/latest"] },
		grounding: { unsupported: ["Quito"] },
		fetchImpl: async () => {
			fetches += 1;
			return { ok: true, headers: { get: () => "text/html" }, text: async () => "Quito ".repeat(30) };
		},
	});

	assert.equal(fetches, 0);
	assert.equal(result.ok, false);
	assert.equal(result.verified.length, 0);
	assert.equal(result.failed.length, 2);
	assert.match(result.failed[0].reason, /SSRF/);
});

test("verifyUnverifiedCitations: allowPrivateNetwork deja pasar un host interno explícito", async () => {
	let fetches = 0;
	const result = await verifyUnverifiedCitations({
		sourceCheck: { invalid: ["http://127.0.0.1:8080/docs"] },
		grounding: { unsupported: ["Quito"] },
		allowPrivateNetwork: true,
		fetchImpl: async () => {
			fetches += 1;
			return { ok: true, headers: { get: () => "text/html" }, text: async () => "Quito es la capital. ".repeat(10) };
		},
	});

	assert.equal(fetches, 1);
	assert.equal(result.ok, true);
	assert.deepEqual(result.verified, ["http://127.0.0.1:8080/docs"]);
});

test("enrichWebResults: omite resultados que apuntan a la red privada", async () => {
	const fetched = [];
	const results = await enrichWebResults([
		{ title: "interno", url: "http://192.168.0.10/panel" },
		{ title: "público", url: "https://example.com/doc" },
	], {
		fetchImpl: async (url) => {
			fetched.push(url);
			return {
				ok: true,
				headers: { get: () => "text/html" },
				text: async () => `<p>${"Contenido útil de la página. ".repeat(10)}</p>`,
			};
		},
	});

	assert.deepEqual(fetched, ["https://example.com/doc"]);
	assert.equal(results[0].text, undefined);
	assert.match(results[1].text || "", /Contenido útil/);
});

// ---------------------------------------------------------------------------
// policyConfig propagation
// ---------------------------------------------------------------------------

test("policies: namedSites inyectado por el host habilita la búsqueda web", () => {
	const text = "abre github y mira el repositorio";
	assert.equal(looksLikeWebQuery(text), false, "sin configuración no hay conocimiento de dominios");
	assert.equal(looksLikeWebQuery(text, { policyConfig: { namedSites: ["github"] } }), true);
	assert.equal(
		shouldRunPreSearch({ preSearch: "auto", lastUserText: text, policyConfig: { namedSites: ["github"] } }),
		true,
	);
	assert.equal(shouldRunPreSearch({ preSearch: "auto", lastUserText: text }), false);
});

test("policies: webIntentTerms del host cambian la query limpia", () => {
	const prompt = "dame la altitud del Chimborazo";
	const config = { webIntentTerms: ["altitud"] };
	assert.equal(cleanWebQuery(prompt, {}), "Chimborazo");
	assert.equal(cleanWebQuery(prompt, { policyConfig: config }), "Chimborazo altitud");
});

// ---------------------------------------------------------------------------
// Terminal allowedRoots: "inside at least one", empty = unrestricted
// ---------------------------------------------------------------------------

test("terminal: allowedRoots vacío no restringe el cwd", async () => {
	const tool = createTerminalTool({ allowedBinaries: [process.execPath], cwd: os.tmpdir() });
	const result = await tool.handler({ command: process.execPath, args: ["-e", "process.exit(0)"] });
	assert.equal(result.ok, true);
});

test("terminal: con varios roots basta con que el cwd esté dentro de uno", async () => {
	const base = await mkdtemp(path.join(os.tmpdir(), "agentkit-roots-"));
	try {
		const rootA = path.join(base, "a");
		const rootB = path.join(base, "b");
		await mkdir(rootA, { recursive: true });
		await mkdir(rootB, { recursive: true });

		const inside = createTerminalTool({
			allowedBinaries: [process.execPath],
			cwd: rootB,
			allowedRoots: [rootA, rootB],
		});
		const insideResult = await inside.handler({ command: process.execPath, args: ["-e", "process.exit(0)"] });
		assert.equal(insideResult.ok, true);

		const outside = createTerminalTool({
			allowedBinaries: [process.execPath],
			cwd: base,
			allowedRoots: [rootA, rootB],
		});
		const outsideResult = await outside.handler({ command: process.execPath, args: ["-e", "process.exit(0)"] });
		assert.equal(outsideResult.ok, false);
		assert.equal(outsideResult.code, "CWD_NOT_ALLOWED");
	} finally {
		await rm(base, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------------------
// Harness context
// ---------------------------------------------------------------------------

test("harness: crea un contexto normalizado y vacío por defecto", () => {
	const ctx = createHarnessContext();
	assert.equal(ctx.instructions, "");
	assert.deepEqual(ctx.constraints, []);
	assert.deepEqual(ctx.definitionOfDone, []);
	assert.equal(ctx.verify, null);
	assert.deepEqual(ctx.state.progress.next, []);
	assert.deepEqual(ctx.state.features, []);
	assert.equal(renderHarnessPrompt(ctx), "");
});

test("harness: renderHarnessPrompt incluye solo las secciones con datos", () => {
	const ctx = createHarnessContext({
		instructions: "Trabaja en pasos pequeños.",
		constraints: ["No toques producción"],
		definitionOfDone: ["make check en verde"],
		state: {
			progress: { commit: "abc1234", tests: { pass: 288, fail: 0, total: 297 }, inProgress: "split de ia.js", next: ["tests de red"], blockers: ["sudo"] },
			features: [{ id: "F1", title: "SSRF", status: "passing", evidence: "tests" }],
			decisions: [{ id: "D1", text: "lists vacías, host inyecta" }],
		},
	});

	const text = renderHarnessPrompt(ctx);
	assert.match(text, /## Harness instructions/);
	assert.match(text, /Trabaja en pasos pequeños/);
	assert.match(text, /### Constraints[\s\S]*No toques producción/);
	assert.match(text, /### Definition of done[\s\S]*make check en verde/);
	assert.match(text, /### Current state[\s\S]*commit: abc1234/);
	assert.match(text, /288 pass \/ 0 fail \/ 297 total/);
	assert.match(text, /### Features[\s\S]*F1 \[passing\] SSRF/);
	assert.match(text, /### Decisions[\s\S]*D1: lists vacías/);

	const withoutVerification = renderHarnessPrompt(ctx, { includeVerification: false });
	assert.doesNotMatch(withoutVerification, /### Verification/);
});

test("harness: estados de feature y resultado de verificación se normalizan", () => {
	assert.deepEqual(HARNESS_FEATURE_STATUSES, ["not_started", "active", "passing", "blocked"]);
	const ctx = createHarnessContext({
		state: { features: [{ id: "F1", status: "desconocido" }, { id: "F2", status: "PASSING" }] },
	});
	assert.equal(ctx.state.features[0].status, "not_started");
	assert.equal(ctx.state.features[1].status, "passing");

	const normalized = normalizeVerificationResult({ ok: true, output: "todo verde" });
	assert.equal(normalized.ok, true);
	assert.equal(normalized.output, "todo verde");
	assert.equal(typeof normalized.at, "string");
	assert.equal(normalizeVerificationResult(null), null);
});

test("harness: merge conserva verify y reemplaza listas cuando se pasan", () => {
	const verify = async () => ({ ok: true });
	const base = createHarnessContext({
		instructions: "base",
		verify,
		constraints: ["a"],
		state: { features: [{ id: "F1", status: "active" }], decisions: [{ id: "D1", text: "x" }] },
	});
	const merged = mergeHarnessContext(base, {
		instructions: "nuevo",
		constraints: ["b", "c"],
		state: { progress: { inProgress: "siguiente" } },
	});

	assert.equal(merged.instructions, "nuevo");
	assert.deepEqual(merged.constraints, ["b", "c"]);
	assert.equal(merged.verify, verify);
	assert.equal(merged.state.progress.inProgress, "siguiente");
	// Lists not present in the patch survive.
	assert.equal(merged.state.features[0].id, "F1");
	assert.equal(merged.state.decisions[0].id, "D1");
});

test("harness: snapshot/restore es JSON-safe y conserva el estado", () => {
	const verify = async () => ({ ok: true });
	const ctx = createHarnessContext({
		instructions: "hola",
		verify,
		verification: ["make check"],
		state: { progress: { tests: { pass: 1, fail: 0, total: 1 } } },
	});
	const snapshot = harnessSnapshot(ctx);
	const roundTrip = JSON.parse(JSON.stringify(snapshot));
	assert.equal("verify" in roundTrip, false);
	assert.deepEqual(roundTrip.verification.commands, ["make check"]);

	const restored = restoreHarnessContext(roundTrip, { verify });
	assert.equal(restored.verify, verify);
	assert.equal(restored.instructions, "hola");
	assert.equal(restored.state.progress.tests.pass, 1);
});

test("AgentSession: inyecta el harness en el system prompt de cada turno", async () => {
	const { session, calls } = makeSession({
		harness: { instructions: "REGLA DE HARNESS", constraints: ["sin red"] },
	});
	await session.ask("hola");
	assert.match(calls[0].system, /REGLA DE HARNESS/);
	assert.match(calls[0].system, /sin red/);
});

test("AgentSession: updateHarness y setVerification notifican al host", async () => {
	const snapshots = [];
	const { session, events } = makeSession({
		harness: { state: { progress: { inProgress: "inicio" } } },
		onHarnessStateChange: (snapshot) => snapshots.push(snapshot),
	});

	const updated = session.updateHarness({
		state: { progress: { tests: { pass: 10, fail: 0, total: 10 }, next: ["seguir"] } },
	});
	assert.equal(updated.state.progress.tests.pass, 10);
	assert.equal(snapshots.length, 1);
	assert.equal(events.some((event) => event.type === "harness_state"), true);

	const verified = session.setVerification({ ok: false, output: "1 fallo" });
	assert.equal(verified.verification.last.ok, false);
	assert.equal(snapshots.length, 2);
	assert.equal(events.some((event) => event.type === "verification"), true);

	const rendered = session.renderHarnessPrompt();
	assert.match(rendered, /last: failing/);
	assert.match(rendered, /1 fallo/);
});

test("AgentSession: runVerification usa el verify del host y nunca lanza", async () => {
	const okSession = makeSession({
		harness: { verify: async () => ({ ok: true, output: "verde" }) },
	}).session;
	const okResult = await okSession.runVerification();
	assert.equal(okResult.skipped, false);
	assert.equal(okResult.ok, true);
	assert.equal(okSession.harnessState().verification.last.ok, true);

	const failing = makeSession({
		harness: { verify: async () => { throw new Error("boom"); } },
	}).session;
	const failedResult = await failing.runVerification();
	assert.equal(failedResult.skipped, false);
	assert.equal(failedResult.ok, false);
	assert.match(failing.harnessState().verification.last.output, /boom/);

	const missing = await makeSession().session.runVerification();
	assert.equal(missing.skipped, true);
});

test("AgentSession: toJSON/restore conserva historial, memoria y harness", async () => {
	const first = makeSession({ harness: { instructions: "persisteme" } }).session;
	await first.ask("hola");
	await first.ask("¿qué tal?");

	const snapshot = JSON.parse(JSON.stringify(first.toJSON()));
	const restored = AgentSession.restore(snapshot, {
		provider: provider(),
		config: {},
		memory: { mode: "lexical" },
		askAgentFn: async () => ({ text: "ok" }),
	});

	assert.equal(restored.history.length, 4);
	assert.equal(restored.turn, 2);
	assert.equal(restored.memory.size, 2);
	assert.equal(restored.harnessState().instructions, "persisteme");
});

test("MemoryStore: toJSON/restore reproducen episodios y vectores", async () => {
	const store = new MemoryStore({ mode: "lexical", config: {} });
	await store.addTurn("hola", "respuesta", {});
	const snapshot = JSON.parse(JSON.stringify(store.toJSON()));

	const copy = new MemoryStore({ mode: "lexical", config: {} });
	copy.restore(snapshot);
	assert.equal(copy.size, store.size);
	assert.deepEqual(copy.toJSON().episodes, store.toJSON().episodes);
});

// ---------------------------------------------------------------------------
// Optional file-backed harness store
// ---------------------------------------------------------------------------

test("harness-file: load/save conserva AGENTS.md, PROGRESS.md, features y decisiones", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "agentkit-harness-"));
	try {
		await writeFile(path.join(root, "AGENTS.md"), "Reglas del repo.\n", "utf8");
		await writeFile(path.join(root, "Makefile"), "check:\n\tnpm test\n", "utf8");
		await writeFile(path.join(root, "PROGRESS.md"), [
			"# Progress",
			"",
			"## Current State",
			"",
			"- commit: deadbee",
			"- tests: 288 pass / 0 fail / 297 total",
			"- in progress: split de ia.js",
			"- next: tests de red; docs",
			"- blockers: none",
			"",
		].join("\n"), "utf8");
		await writeFile(path.join(root, "feature_list.json"), JSON.stringify({
			features: [{ id: "F1", title: "SSRF", status: "passing", evidence: "tests" }],
		}), "utf8");
		await writeFile(path.join(root, "DECISIONS.md"), "- D1: listas vacías, host inyecta\n", "utf8");

		const store = createFileHarnessStore({ root });
		const loaded = await store.load();
		assert.equal(loaded.instructions.trim(), "Reglas del repo.");
		assert.deepEqual(loaded.verification.commands, ["make check"]);
		assert.equal(loaded.state.progress.commit, "deadbee");
		assert.equal(loaded.state.progress.tests.pass, 288);
		assert.deepEqual(loaded.state.progress.next, ["tests de red", "docs"]);
		assert.equal(loaded.state.features[0].id, "F1");
		assert.deepEqual(loaded.state.decisions, [{ id: "D1", text: "listas vacías, host inyecta" }]);

		const ctx = createHarnessContext(loaded);
		await store.save(harnessSnapshot(ctx));

		const progressRaw = await readFile(path.join(root, "PROGRESS.md"), "utf8");
		assert.match(progressRaw, /commit: deadbee/);
		assert.match(progressRaw, /tests: 288 pass \/ 0 fail \/ 297 total/);
		assert.match(progressRaw, /in progress: split de ia\.js/);

		const features = JSON.parse(await readFile(path.join(root, "feature_list.json"), "utf8"));
		assert.equal(features.features[0].id, "F1");
		assert.equal(features.features[0].status, "passing");

		const decisionsRaw = await readFile(path.join(root, "DECISIONS.md"), "utf8");
		assert.match(decisionsRaw, /D1: listas vacías, host inyecta/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("harness-file: un root vacío produce un contexto vacío sin archivos", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "agentkit-harness-empty-"));
	try {
		const loaded = await createFileHarnessStore({ root }).load();
		assert.equal(loaded.instructions, "");
		assert.deepEqual(loaded.verification.commands, []);
		assert.deepEqual(loaded.state.features, []);
		assert.equal(renderHarnessPrompt(createHarnessContext(loaded)), "");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
