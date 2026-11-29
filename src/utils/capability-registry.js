/**
 * Adapter capability registry (not a model-name table).
 *
 * The only capability that can be inferred safely without probing a provider
 * is which media kinds its transport can serialise. Everything else (tools,
 * filesystem, terminal) belongs to `capabilities.js` and is explicitly
 * configured by the host. A host can override the registry per provider with
 * `media.supportedMedia` / `capabilities.media.supportedMedia`.
 */

const isPlainObject = (value) => value != null && typeof value === "object" && !Array.isArray(value);
const normalizeKey = (value) => String(value || "")
	.trim()
	.toLowerCase()
	.replace(/[^a-z0-9]+/g, "-")
	.replace(/^-+|-+$/g, "");

/** @type {Readonly<Record<string, readonly string[]>>} */
export const ADAPTER_MEDIA_CAPABILITIES = Object.freeze({
	google: Object.freeze(["image", "audio", "video"]),
	"google-gemini": Object.freeze(["image", "audio", "video"]),
	gemini: Object.freeze(["image", "audio", "video"]),
	openai: Object.freeze(["image", "audio"]),
	"openai-compatible": Object.freeze(["image", "audio"]),
	azure: Object.freeze(["image", "audio"]),
	"azure-openai": Object.freeze(["image", "audio"]),
	openrouter: Object.freeze(["image", "audio"]),
	deepseek: Object.freeze(["image", "audio"]),
	groq: Object.freeze(["image", "audio"]),
	mistral: Object.freeze(["image", "audio"]),
	xai: Object.freeze(["image", "audio"]),
	anthropic: Object.freeze(["image", "document"]),
	claude: Object.freeze(["image", "document"]),
	ollama: Object.freeze(["image"]),
	"ollama-native": Object.freeze(["image"]),
});

export const DEFAULT_ADAPTER_MEDIA = Object.freeze(["image"]);

/**
 * Resolves the capabilities of the adapter a provider uses.
 *
 * @param {object|string} provider Provider config or adapter name.
 * @returns {{adapter: string|null, media: string[], source: string}}
 */
export const resolveAdapterCapabilities = (provider) => {
	const config = typeof provider === "string" ? { provider } : (isPlainObject(provider) ? provider : {});
	const explicitAdapter = config.media?.adapter ?? config.capabilities?.media?.adapter;
	const adapter = normalizeKey(
		explicitAdapter ?? config.providerKey ?? config.modelProvider ?? config.provider ?? config.name ?? config.vendor,
	) || null;
	const declared = config.media?.supportedMedia ?? config.capabilities?.media?.supportedMedia;
	const media = Array.isArray(declared)
		? declared.map((kind) => String(kind).toLowerCase())
		: [...(adapter ? (ADAPTER_MEDIA_CAPABILITIES[adapter] ?? DEFAULT_ADAPTER_MEDIA) : DEFAULT_ADAPTER_MEDIA)];
	return {
		adapter,
		media,
		source: Array.isArray(declared) ? "provider" : (adapter && ADAPTER_MEDIA_CAPABILITIES[adapter] ? "registry" : "default"),
	};
};

/**
 * @param {object|string} provider
 * @param {string} kind `image`, `audio`, `video`, `document`.
 * @returns {boolean}
 */
export const adapterSupportsMedia = (provider, kind) => resolveAdapterCapabilities(provider).media.includes(String(kind).toLowerCase());

export default { ADAPTER_MEDIA_CAPABILITIES, DEFAULT_ADAPTER_MEDIA, resolveAdapterCapabilities, adapterSupportsMedia };
