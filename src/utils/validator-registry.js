/**
 * Pluggable output validators.
 *
 * The hard-coded HTML/CSS/JS checks remain available, but the harness can now
 * register its own validator by name and select a preset (`webTriad`) instead
 * of depending on a particular page template. Validators are plain functions
 * `(text, context) => { valido, puntuacion, problemas }`.
 */

import {
	validarHTMLSalida,
	validarCSSSalida,
	validarJSSalida,
	validarCodigoSalida,
} from "./output-validator.js";
import { validateSelfContainedWeb } from "./web-self-contained.js";

const registry = new Map(Object.entries({
	html: validarHTMLSalida,
	css: validarCSSSalida,
	js: validarJSSalida,
	javascript: validarJSSalida,
	code: validarCodigoSalida,
	webselfcontained: validateSelfContainedWeb,
}));

/** Named groups of validators. Keys are task/file types, values are plugin names. */
export const VALIDATOR_PRESETS = Object.freeze({
	webTriad: Object.freeze({ html: "html", css: "css", js: "js" }),
	webSelfContained: Object.freeze({ web: "webselfcontained" }),
	code: Object.freeze({ code: "code", js: "js", javascript: "js" }),
});

/**
 * @param {string} name
 * @param {Function} validator
 * @returns {Function} The registered validator.
 */
export const registerValidator = (name, validator) => {
	if (typeof validator !== "function") throw new TypeError(`Validator "${name}" must be a function.`);
	registry.set(String(name).toLowerCase(), validator);
	return validator;
};

export const listValidators = () => [...registry.keys()];
export const getValidator = (name) => registry.get(String(name || "").toLowerCase()) || null;

/**
 * Resolves a preset plus per-call overrides into `{taskType: validator}`.
 * Values may be functions or registered plugin names; `false` disables a key.
 *
 * @param {object} [options]
 * @param {string} [options.preset]
 * @param {object} [options.validators]
 * @param {string} [options.taskType]
 * @returns {Record<string, Function>}
 */
export const resolveValidators = ({ preset, validators = {}, taskType } = {}) => {
	const selected = { ...(preset ? (VALIDATOR_PRESETS[preset] || {}) : {}) };
	if (validators && typeof validators === "object") Object.assign(selected, validators);
	// Without a preset the task type itself names the validator. This replaces
	// the hard-coded fallback that lived in enhancedAskAgent().
	if (taskType && selected[taskType] === undefined) selected[taskType] = taskType;

	const resolved = {};
	for (const [key, value] of Object.entries(selected)) {
		if (value === false || value == null) continue;
		let validator = typeof value === "string" ? getValidator(value) : value;
		if (typeof validator !== "function" && taskType && key === taskType) {
			validator = getValidator(taskType);
		}
		if (typeof validator === "function") resolved[key] = validator;
	}
	return resolved;
};

export default { VALIDATOR_PRESETS, registerValidator, listValidators, getValidator, resolveValidators };
