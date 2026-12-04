/**
 * In-memory harness context.
 *
 * The harness can run where there is no filesystem (workers, sandboxes), so the
 * process artefacts are DATA owned by the host, not files read by the library:
 *
 *   AGENTS.md        -> harness.instructions
 *   PROGRESS.md      -> harness.state.progress
 *   feature_list.json-> harness.state.features
 *   DECISIONS.md     -> harness.state.decisions
 *   make check       -> harness.verify  (the host runs it; the kit only calls it)
 *
 * `AgentSession` accepts this object, can render it into the system prompt,
 * mutate it through explicit methods, and emits snapshots through
 * `onHarnessStateChange`. Persistence (FS, DB, KV) is always the host's job.
 *
 * Nothing here imports `node:fs`: the file-backed adapter lives in
 * `harness-file.js` and is opt-in.
 */

const isPlainObject = (value) => value != null && typeof value === "object" && !Array.isArray(value);

const asText = (value) => (typeof value === "string" ? value.trim() : "");

const asTextList = (value) => {
	if (Array.isArray(value)) return value.map(asText).filter(Boolean);
	const text = asText(value);
	return text ? [text] : [];
};

const clampText = (value, max) => {
	const text = asText(value);
	return text.length > max ? `${text.slice(0, max)}…` : text;
};

/** Lifecycle states for a feature entry. */
export const HARNESS_FEATURE_STATUSES = Object.freeze([
	"not_started",
	"active",
	"passing",
	"blocked",
]);

const normalizeFeatureStatus = (value) => {
	const status = String(value || "").trim().toLowerCase();
	return HARNESS_FEATURE_STATUSES.includes(status) ? status : "not_started";
};

const normalizeTests = (value) => {
	if (!isPlainObject(value)) return null;
	const pick = (key) => {
		const n = Number(value[key]);
		return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
	};
	return {
		pass: pick("pass"),
		fail: pick("fail"),
		total: pick("total"),
		skipped: pick("skipped"),
	};
};

const normalizeProgress = (value) => {
	const source = isPlainObject(value) ? value : {};
	return {
		commit: asText(source.commit) || null,
		tests: normalizeTests(source.tests),
		inProgress: asText(source.inProgress) || null,
		next: asTextList(source.next),
		blockers: asTextList(source.blockers),
	};
};

const normalizeFeature = (value, index) => {
	const source = isPlainObject(value) ? value : {};
	return {
		id: asText(source.id) || `F${index + 1}`,
		title: asText(source.title) || asText(source.name) || null,
		status: normalizeFeatureStatus(source.status),
		evidence: asText(source.evidence) || null,
	};
};

const normalizeDecision = (value, index) => {
	const source = isPlainObject(value) ? value : { text: value };
	return {
		id: asText(source.id) || `D${index + 1}`,
		text: asText(source.text) || asText(source.decision) || "",
		at: asText(source.at) || null,
	};
};

const normalizeExample = (value, index) => {
	const source = isPlainObject(value) ? value : {};
	return {
		id: asText(source.id) || `E${index + 1}`,
		role: asText(source.role) || "user",
		content: asText(source.content),
	};
};

/**
 * @param {boolean|object|string[]} value Verification commands or a result.
 * @returns {{commands: string[], last: object|null}}
 */
const normalizeVerification = (value) => {
	const source = isPlainObject(value) ? value : {};
	const commands = asTextList(
		Array.isArray(value)
			? value
			: (source.commands ?? (typeof value === "string" ? value : [])),
	);
	return {
		commands,
		last: normalizeVerificationResult(source.last),
	};
};

/**
 * @param {boolean|object|null} result Raw verification result.
 * @returns {{ok: boolean, output: string, at: string}|null}
 */
export const normalizeVerificationResult = (result) => {
	if (result == null) return null;
	if (typeof result === "boolean") {
		return { ok: result, output: "", at: new Date().toISOString() };
	}
	if (!isPlainObject(result)) return null;
	return {
		ok: result.ok === true,
		output: clampText(result.output ?? result.stdout ?? result.message ?? "", 4000),
		at: asText(result.at) || new Date().toISOString(),
	};
};

/**
 * Builds a normalized, immutable-by-convention harness context.
 *
 * @param {object} [input]
 * @param {string} [input.instructions] Host instructions (AGENTS.md equivalent).
 * @param {string[]} [input.constraints]
 * @param {string[]} [input.definitionOfDone]
 * @param {object[]} [input.examples] Optional few-shot examples injected by the host.
 * @param {Function} [input.verify] `() => Promise<{ok, output}>` run by the host.
 * @param {string[]|object} [input.verification] Commands and/or last result.
 * @param {object} [input.state] `{ progress, features, decisions }`.
 * @returns {object}
 */
export const createHarnessContext = (input = {}) => {
	const source = isPlainObject(input) ? input : {};
	const state = isPlainObject(source.state) ? source.state : {};
	return {
		instructions: asText(source.instructions),
		constraints: asTextList(source.constraints),
		definitionOfDone: asTextList(source.definitionOfDone),
		examples: (Array.isArray(source.examples) ? source.examples : []).map(normalizeExample),
		verify: typeof source.verify === "function" ? source.verify : null,
		verification: normalizeVerification(source.verification),
		state: {
			progress: normalizeProgress(state.progress),
			features: (Array.isArray(state.features) ? state.features : []).map(normalizeFeature),
			decisions: (Array.isArray(state.decisions) ? state.decisions : []).map(normalizeDecision),
		},
	};
};

/**
 * Merges a patch into an existing context. `verify` is preserved unless the
 * patch supplies a new function. `features`/`decisions` replace when present.
 *
 * @param {object} current
 * @param {object} [patch]
 * @returns {object}
 */
export const mergeHarnessContext = (current, patch = {}) => {
	const base = current || createHarnessContext();
	const next = isPlainObject(patch) ? patch : {};
	const nextState = isPlainObject(next.state) ? next.state : {};
	const nextVerification = isPlainObject(next.verification) ? next.verification : {};
	const progressPatch = isPlainObject(nextState.progress) ? nextState.progress : {};

	return createHarnessContext({
		instructions: next.instructions ?? base.instructions,
		constraints: next.constraints ?? base.constraints,
		definitionOfDone: next.definitionOfDone ?? base.definitionOfDone,
		examples: next.examples ?? base.examples,
		verify: typeof next.verify === "function" ? next.verify : base.verify,
		verification: {
			commands: nextVerification.commands
				?? (Array.isArray(next.verification) || typeof next.verification === "string" ? next.verification : base.verification.commands),
			last: nextVerification.last ?? base.verification.last,
		},
		state: {
			progress: {
				...base.state.progress,
				...progressPatch,
				tests: progressPatch.tests ?? base.state.progress.tests,
				next: progressPatch.next ?? base.state.progress.next,
				blockers: progressPatch.blockers ?? base.state.progress.blockers,
			},
			features: nextState.features ?? base.state.features,
			decisions: nextState.decisions ?? base.state.decisions,
		},
	});
};

/**
 * JSON-serializable snapshot (no functions), safe for a host to persist.
 *
 * @param {object} harness
 * @returns {object}
 */
export const harnessSnapshot = (harness) => {
	const ctx = harness || createHarnessContext();
	const progress = ctx.state.progress;
	return {
		instructions: ctx.instructions,
		constraints: [...ctx.constraints],
		definitionOfDone: [...ctx.definitionOfDone],
		examples: ctx.examples.map((example) => ({ ...example })),
		verification: {
			commands: [...ctx.verification.commands],
			last: ctx.verification.last ? { ...ctx.verification.last } : null,
		},
		state: {
			progress: {
				commit: progress.commit,
				tests: progress.tests ? { ...progress.tests } : null,
				inProgress: progress.inProgress,
				next: [...progress.next],
				blockers: [...progress.blockers],
			},
			features: ctx.state.features.map((feature) => ({ ...feature })),
			decisions: ctx.state.decisions.map((decision) => ({ ...decision })),
		},
	};
};

/**
 * Rebuilds a context from a snapshot, optionally re-attaching the `verify`
 * function (functions do not survive JSON).
 *
 * @param {object} snapshot
 * @param {{verify?: Function}} [options]
 * @returns {object}
 */
export const restoreHarnessContext = (snapshot, { verify } = {}) => createHarnessContext({
	...(isPlainObject(snapshot) ? snapshot : {}),
	verify: typeof verify === "function" ? verify : snapshot?.verify,
});

const bulletList = (title, items) => (
	items.length ? [`### ${title}`, ...items.map((item) => `- ${item}`)] : []
);

/**
 * Renders the harness context as a compact system-prompt block. Empty sections
 * are omitted so small local models do not pay tokens for boilerplate.
 *
 * @param {object} harness
 * @param {{includeVerification?: boolean}} [options]
 * @returns {string} Empty string when the context carries no information.
 */
export const renderHarnessPrompt = (harness, { includeVerification = true } = {}) => {
	const ctx = harness || createHarnessContext();
	const lines = [];

	if (ctx.instructions) {
		lines.push("## Harness instructions", ctx.instructions);
	}

	const constraints = [...ctx.constraints];
	lines.push(...bulletList("Constraints", constraints));

	const done = [...ctx.definitionOfDone];
	lines.push(...bulletList("Definition of done", done));

	const progress = ctx.state.progress;
	const progressLines = [];
	if (progress.commit) progressLines.push(`commit: ${progress.commit}`);
	if (progress.tests) {
		const t = progress.tests;
		const parts = [
			t.pass != null ? `${t.pass} pass` : null,
			t.fail != null ? `${t.fail} fail` : null,
			t.total != null ? `${t.total} total` : null,
			t.skipped != null ? `${t.skipped} skipped` : null,
		].filter(Boolean);
		if (parts.length) progressLines.push(`tests: ${parts.join(" / ")}`);
	}
	if (progress.inProgress) progressLines.push(`in progress: ${progress.inProgress}`);
	if (progress.next.length) progressLines.push(`next: ${progress.next.join("; ")}`);
	if (progress.blockers.length) progressLines.push(`blockers: ${progress.blockers.join("; ")}`);
	lines.push(...bulletList("Current state", progressLines));

	if (includeVerification) {
		const verificationLines = [];
		if (ctx.verification.commands.length) {
			verificationLines.push(`commands: ${ctx.verification.commands.join(" && ")}`);
		}
		const last = ctx.verification.last;
		if (last) {
			verificationLines.push(`last: ${last.ok ? "passing" : "failing"} (${last.at})`);
			if (last.output) verificationLines.push(`output:\n${last.output}`);
		}
		lines.push(...bulletList("Verification", verificationLines));
	}

	if (ctx.state.features.length) {
		const features = ctx.state.features.map((feature) => {
			const title = feature.title ? ` ${feature.title}` : "";
			const evidence = feature.evidence ? ` — evidence: ${feature.evidence}` : "";
			return `${feature.id} [${feature.status}]${title}${evidence}`;
		});
		lines.push(...bulletList("Features", features));
	}

	if (ctx.state.decisions.length) {
		const decisions = ctx.state.decisions
			.filter((decision) => decision.text)
			.map((decision) => `${decision.id}: ${decision.text}`);
		lines.push(...bulletList("Decisions", decisions));
	}

	return lines.length ? lines.join("\n") : "";
};

export default {
	HARNESS_FEATURE_STATUSES,
	createHarnessContext,
	mergeHarnessContext,
	harnessSnapshot,
	restoreHarnessContext,
	normalizeVerificationResult,
	renderHarnessPrompt,
};
