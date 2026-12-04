/**
 * OPTIONAL file-backed harness store.
 *
 * The kit itself is filesystem-free: `AgentSession({ harness })` receives plain
 * data and persists through `onHarnessStateChange`. This adapter is the
 * convenience layer for hosts that DO have a filesystem and want the classic
 * AGENTS.md / PROGRESS.md / feature_list.json / DECISIONS.md layout.
 *
 * It is exported from its own module so the core never imports `node:fs`:
 *
 *   import { createFileHarnessStore } from "@rdsslab/agentkit/src/harness-file.js";
 *
 *   const store = createFileHarnessStore({ root: process.cwd() });
 *   const session = new AgentSession({
 *     provider,
 *     harness: await store.load(),
 *     onHarnessStateChange: (state) => store.save(state),
 *   });
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export const DEFAULT_HARNESS_FILES = Object.freeze({
	instructions: "AGENTS.md",
	progress: "PROGRESS.md",
	features: "feature_list.json",
	decisions: "DECISIONS.md",
	makefile: "Makefile",
});

const readIfExists = async (file) => {
	try {
		return await readFile(file, "utf8");
	} catch (_error) {
		return null;
	}
};

const parseTests = (value) => {
	const text = String(value || "");
	const number = (pattern) => {
		const match = text.match(pattern);
		return match ? Number(match[1]) : null;
	};
	const pass = number(/(\d+)\s*(?:pass(?:ing|ed)?|ok|verdes?)/i);
	const fail = number(/(\d+)\s*(?:fail(?:ing|ed)?|rojos?)/i);
	const total = number(/(\d+)\s*(?:total|tests?)/i);
	const skipped = number(/(\d+)\s*(?:skipped|omitidos?)/i);
	if (pass == null && fail == null && total == null) return null;
	return { pass, fail, total, skipped };
};

const parseProgress = (markdown) => {
	const text = String(markdown || "");
	const stateMatch = text.match(/##\s+Current State([\s\S]*?)(?:\n##\s+|$)/i);
	const scope = stateMatch ? stateMatch[1] : text;
	const progress = { commit: null, tests: null, inProgress: null, next: [], blockers: [] };

	for (const rawLine of scope.split("\n")) {
		const match = rawLine.match(/^\s*[-*]\s*([^:]+):\s*(.+)$/);
		if (!match) continue;
		const key = match[1].trim().toLowerCase();
		const value = match[2].trim();
		if (!value) continue;
		if (key === "commit" || key === "last commit") progress.commit = value;
		else if (key === "tests" || key === "test status") progress.tests = parseTests(value);
		else if (key === "in progress" || key === "progress") progress.inProgress = value;
		else if (key === "next" || key === "next steps") {
			progress.next = value.split(/;|\|/).map((item) => item.trim()).filter(Boolean);
		} else if (key === "blockers" || key === "blocker") {
			progress.blockers = value.split(/;|\|/).map((item) => item.trim()).filter(Boolean);
		}
	}
	return progress;
};

const parseDecisions = (markdown) => {
	const decisions = [];
	for (const rawLine of String(markdown || "").split("\n")) {
		const match = rawLine.match(/^\s*(?:[-*]\s*)?([A-Za-z]\d+)[:.)]\s*(.+)$/);
		if (match) decisions.push({ id: match[1], text: match[2].trim() });
	}
	return decisions;
};

const parseFeatures = (raw) => {
	if (!raw) return [];
	try {
		const parsed = JSON.parse(raw);
		if (Array.isArray(parsed)) return parsed;
		if (Array.isArray(parsed?.features)) return parsed.features;
		return [];
	} catch (_error) {
		return [];
	}
};

const parseVerificationCommand = (makefile) => {
	if (!makefile) return [];
	if (/^check\s*:/m.test(makefile)) return ["make check"];
	if (/^test\s*:/m.test(makefile)) return ["make test"];
	return [];
};

const renderProgress = (progress = {}) => {
	const lines = ["# Progress", "", "## Current State", ""];
	lines.push(`- commit: ${progress.commit || "unknown"}`);
	if (progress.tests) {
		const t = progress.tests;
		const parts = [
			t.pass != null ? `${t.pass} pass` : null,
			t.fail != null ? `${t.fail} fail` : null,
			t.total != null ? `${t.total} total` : null,
			t.skipped != null ? `${t.skipped} skipped` : null,
		].filter(Boolean);
		lines.push(`- tests: ${parts.join(" / ") || "unknown"}`);
	} else {
		lines.push("- tests: unknown");
	}
	lines.push(`- in progress: ${progress.inProgress || "none"}`);
	lines.push(`- next: ${(progress.next || []).join("; ") || "none"}`);
	lines.push(`- blockers: ${(progress.blockers || []).join("; ") || "none"}`);
	lines.push("");
	lines.push("## In Progress", "", progress.inProgress || "None.", "");
	lines.push("## Next Steps", "", ...(progress.next?.length ? progress.next.map((item) => `- ${item}`) : ["None."]));
	lines.push("", "## Blockers", "", ...(progress.blockers?.length ? progress.blockers.map((item) => `- ${item}`) : ["None."]));
	lines.push("");
	return lines.join("\n");
};

const renderDecisions = (decisions = []) => [
	"# Decisions",
	"",
	...(decisions.length
		? decisions.map((decision) => `- ${decision.id || "D"}: ${decision.text || ""}`)
		: ["None."]),
	"",
].join("\n");

/**
 * @param {object} [options]
 * @param {string} [options.root=process.cwd()]
 * @param {object} [options.files] Override file names.
 * @param {Function} [options.verify] Verification callback to attach on load.
 * @param {boolean} [options.readMakefile=true] Detect `make check`/`make test`.
 * @returns {{load: Function, save: Function, files: object, root: string}}
 */
export const createFileHarnessStore = ({
	root = process.cwd(),
	files = {},
	verify,
	readMakefile = true,
} = {}) => {
	const names = { ...DEFAULT_HARNESS_FILES, ...(files || {}) };
	const resolve = (name) => path.resolve(root, name);

	const load = async () => {
		const [instructions, progressRaw, featuresRaw, decisionsRaw, makefile] = await Promise.all([
			readIfExists(resolve(names.instructions)),
			readIfExists(resolve(names.progress)),
			readIfExists(resolve(names.features)),
			readIfExists(resolve(names.decisions)),
			readMakefile ? readIfExists(resolve(names.makefile)) : Promise.resolve(null),
		]);
		return {
			instructions: instructions || "",
			verify,
			verification: { commands: parseVerificationCommand(makefile) },
			state: {
				progress: parseProgress(progressRaw),
				features: parseFeatures(featuresRaw),
				decisions: parseDecisions(decisionsRaw),
			},
		};
	};

	const save = async (state = {}) => {
		await mkdir(root, { recursive: true });
		const writes = [];
		if (typeof state.instructions === "string" && state.instructions.trim()) {
			writes.push(writeFile(resolve(names.instructions), `${state.instructions.trim()}\n`, "utf8"));
		}
		writes.push(writeFile(resolve(names.progress), renderProgress(state.state?.progress), "utf8"));
		writes.push(writeFile(
			resolve(names.features),
			`${JSON.stringify({ features: state.state?.features || [] }, null, 2)}\n`,
			"utf8",
		));
		writes.push(writeFile(resolve(names.decisions), renderDecisions(state.state?.decisions), "utf8"));
		await Promise.all(writes);
	};

	return { load, save, files: names, root };
};

export default createFileHarnessStore;
