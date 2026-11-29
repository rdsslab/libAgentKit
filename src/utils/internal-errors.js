/**
 * Best-effort telemetry for errors that must not change the turn's result.
 *
 * MCP transport shutdown used to swallow exceptions in empty catch blocks, so
 * a leak or a broken server was invisible to the host. These helpers keep a
 * bounded, in-process record and notify an optional host hook.
 */

const MAX_RECORDS = 100;
const records = [];
let hook = null;

/** @param {(event: object) => void} [listener] `null` removes it. */
export const onInternalError = (listener) => {
	hook = typeof listener === "function" ? listener : null;
};

/**
 * @param {string} code Stable, machine-readable identifier.
 * @param {unknown} error Original error.
 * @param {object} [context] Optional details (server name, transport, ...).
 * @returns {object} The stored record.
 */
export const reportInternalError = (code, error, context = {}) => {
	const record = {
		code: String(code || "internal_error"),
		message: error?.message ? String(error.message) : String(error ?? ""),
		...(context && typeof context === "object" ? context : {}),
		at: new Date().toISOString(),
	};
	records.push(record);
	if (records.length > MAX_RECORDS) records.splice(0, records.length - MAX_RECORDS);
	if (hook) {
		try {
			hook(record);
		} catch {}
	}
	return record;
};

/** @returns {object[]} Copy of the recorded events. */
export const getInternalErrors = () => [...records];

export const clearInternalErrors = () => {
	records.length = 0;
};

export default { onInternalError, reportInternalError, getInternalErrors, clearInternalErrors };
