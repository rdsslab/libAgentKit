#!/usr/bin/env node
/**
 * Model profiler CLI.
 *
 * Example:
 *   node tools/profile-model.mjs --model=lfm3-omni:2b --provider=ollama-native \
 *     --output=tests/e2e/resultados_por_modelo/perfiles/lfm3.json
 *
 * This command makes bounded provider calls on purpose. It never runs as part
 * of `npm test` or the default harness path.
 */

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { profileModel, DEFAULT_MODEL_PROBES } from "../src/utils/model-profiler.js";

const args = process.argv.slice(2);
const has = (name) => args.includes(`--${name}`);
const get = (name, fallback = null) => {
	const prefix = `--${name}=`;
	const value = args.find((arg) => arg.startsWith(prefix));
	return value ? value.slice(prefix.length) : fallback;
};

const slug = (value) => String(value || "model")
	.replace(/[^a-zA-Z0-9._-]+/g, "_")
	.replace(/^_+|_+$/g, "");

const parseProbes = (value) => {
	if (!value) return DEFAULT_MODEL_PROBES;
	const requested = value.split(",").map((item) => item.trim()).filter(Boolean);
	const unknown = requested.filter((item) => !DEFAULT_MODEL_PROBES.includes(item));
	if (unknown.length) {
		throw new Error(`Unknown probe(s): ${unknown.join(", ")}. Available: ${DEFAULT_MODEL_PROBES.join(", ")}`);
	}
	return requested;
};

const main = async () => {
	const model = get("model");
	if (!model) {
		throw new Error("--model is required. Example: --model=lfm3-omni:2b");
	}
	const provider = {
		provider: get("provider", "ollama-native"),
		model,
		baseUrl: get("base-url", "http://127.0.0.1:11434"),
	};
	const apiKey = process.env.AGENTKIT_API_KEY ?? get("api-key");
	if (apiKey) provider.apiKey = apiKey;
	if (get("timeout")) provider.timeout = Number(get("timeout"));
	if (get("response-timeout")) provider.responseTimeout = Number(get("response-timeout"));

	const output = get("output", path.join("tests", "e2e", "resultados_por_modelo", "perfiles", `${slug(model)}.json`));
	const profile = await profileModel({
		provider,
		probes: parseProbes(get("probes")),
		defaultMaxTokens: Math.max(1, Number(get("max-tokens", 512)) || 512),
		onProgress: ({ id, measurement }) => {
			const state = measurement.ok ? "ok" : `error: ${measurement.error}`;
			console.log(`  ${id}: ${state}`);
		},
	});

	await mkdir(path.dirname(output), { recursive: true });
	await writeFile(output, `${JSON.stringify(profile, null, 2)}\n`, "utf8");
	console.log(`\nPerfil escrito en ${output}`);
	console.log(`hiddenReasoning=${profile.hiddenReasoning} · guías=${profile.guidance.system.length} · confianza=${profile.confidence.overall}`);
};

main().catch((error) => {
	console.error(`ERROR: ${error.message}`);
	process.exitCode = 1;
});
