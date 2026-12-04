/**
 * MCP client runtime used by the provider layer.
 *
 * Extracted from the old `src/ia.js` monolith: connects remote MCP servers
 * (Streamable HTTP with a legacy SSE fallback, or stdio), exposes their tools
 * to the model and executes approved tool calls with a per-turn cache.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { normalizeMcpServer } from "../mcp.js";
import { normalizeToolArguments } from "../utils/tool-arguments.js";
import { reportInternalError } from "../utils/internal-errors.js";
import {
	DEFAULT_CLIENT_NAME,
	DEFAULT_CLIENT_VERSION,
	DEFAULT_TIMEOUT,
	buildToolCallFingerprint,
	buildToolUsageGuidance,
	isPlainObject,
	normalizeArray,
	normalizeHeadersObject,
	normalizeToolSchema,
	parseSsePayloads,
	sanitizeToolNamePart,
} from "./core.js";

let legacyRpcRequestId = 1;

export const DEFAULT_MAX_TOOL_RESULT_CHARS = 16000;

export const truncateToolText = (text, maxChars = DEFAULT_MAX_TOOL_RESULT_CHARS) => {
	const value = typeof text === "string" ? text : String(text ?? "");
	const limit = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0 ? Number(maxChars) : DEFAULT_MAX_TOOL_RESULT_CHARS;
	if (value.length <= limit) return value;
	// H12: la nota de truncado vive DENTRO del presupuesto, nunca por encima.
	const noteReserve = 80;
	const budget = Math.max(0, limit - noteReserve);
	const head = Math.max(0, Math.floor(budget * 0.7));
	const tail = Math.max(0, budget - head);
	const note = `\n\n...[tool result truncated: ${value.length} chars total, showing first ${head}${tail ? ` and last ${tail}` : ""}]...`;
	return `${value.slice(0, head)}${tail ? `\n\n${value.slice(-tail)}` : ""}${note}`.slice(0, limit);
};

export const formatToolResult = (result, { maxChars = DEFAULT_MAX_TOOL_RESULT_CHARS } = {}) => {
	let text;
	if (typeof result === "string") {
		text = result;
	} else if (typeof result?.content === "string") {
		text = result.content;
	} else if (Array.isArray(result?.content)) {
		text = result.content
			.map((item) => {
				if (typeof item?.text === "string") {
					return item.text;
				}
				return JSON.stringify(item);
			})
			.join("\n")
			.trim();
	} else {
		try {
			text = JSON.stringify(result);
		} catch {
			text = String(result);
		}
	}
	return truncateToolText(text, maxChars);
};

export const createLegacySseRpcClient = (server) => {
	const serverUrl = server.url ?? server.serverUrl ?? server.server_url;
	const headers = normalizeHeadersObject(server.headers);
	const timeout = Number(server.timeout ?? DEFAULT_TIMEOUT);

	const rpcCall = async (method, params = {}) => {
		const response = await fetch(serverUrl, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				...(headers || {}),
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: legacyRpcRequestId++,
				method,
				params,
			}),
			signal: AbortSignal.timeout(
				Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT,
			),
		});

		const rawText = await response.text();
		const payloads = parseSsePayloads(rawText);
		const rpcPayload = payloads.find((payload) => isPlainObject(payload) && payload.jsonrpc === "2.0");

		if (!rpcPayload) {
			throw new Error(
				`Legacy MCP SSE fallback did not return a JSON-RPC payload. HTTP ${response.status}. Body=${rawText.slice(0, 500)}`,
			);
		}

		if (rpcPayload.error) {
			throw new Error(`Legacy MCP SSE RPC error: ${JSON.stringify(rpcPayload.error)}`);
		}

		return rpcPayload.result;
	};

	return {
		listTools: async () => rpcCall("tools/list", {}),
		callTool: async ({ name, arguments: args = {} }) => {
			return rpcCall("tools/call", {
				name,
				arguments: args,
			});
		},
		close: async () => {},
	};
};

/**
 * Creates the transport of an MCP server.
 *
 * Two shapes are supported:
 *   - `{ url }`: Streamable HTTP, with a legacy SSE fallback.
 *   - `{ command, args }`: a local server over stdio.
 *
 * The stdio transport is imported on demand so a deployment that only speaks
 * HTTP does not pay for it.
 */
export const createTransport = async (server) => {
	const command = typeof server.command === "string" ? server.command.trim() : "";

	if (command !== "") {
		const { StdioClientTransport, getDefaultEnvironment } = await import("@modelcontextprotocol/sdk/client/stdio.js");
		const env = {
			...getDefaultEnvironment(),
			...(isPlainObject(server.env) ? server.env : {}),
		};

		return {
			transport: new StdioClientTransport({
				command,
				args: normalizeArray(server.args).map((value) => String(value)),
				env,
				...(server.cwd ? { cwd: String(server.cwd) } : {}),
				// the child must not write into the parent's stderr
				stderr: server.stderr || "ignore",
			}),
			transportType: "stdio",
		};
	}

	const serverUrl = server.url ?? server.serverUrl ?? server.server_url;

	if (typeof serverUrl !== "string" || serverUrl.trim() === "") {
		throw new Error("Each MCP server requires a non-empty `url` or a `command` for stdio.");
	}

	const baseUrl = new URL(serverUrl);
	const transportPriority = normalizeArray(server.transportPriority ?? ["streamable-http", "legacy-sse-http"]);
	const failures = [];

	for (const transportName of transportPriority) {
		try {
			if (transportName === "streamable-http") {
				return {
					transport: new StreamableHTTPClientTransport(baseUrl, {
						requestInit: {
							headers: isPlainObject(server.headers) ? server.headers : undefined,
						},
					}),
					transportType: "streamable-http",
				};
			}

			if (transportName === "legacy-sse-http") {
				return {
					transport: null,
					transportType: "legacy-sse-http",
					legacyClient: createLegacySseRpcClient({
						...server,
						url: baseUrl.href,
					}),
				};
			}
		} catch (error) {
			failures.push(`${transportName}: ${error.message}`);
		}
	}

	throw new Error(`Unable to create MCP transport for ${serverUrl}. ${failures.join(" | ")}`.trim());
};

export const connectMcpServer = async (server, { clientName, clientVersion } = {}) => {
	const { transport, transportType, legacyClient } = await createTransport(server);

	if (legacyClient) {
		return {
			client: legacyClient,
			transport: { close: legacyClient.close },
			transportType,
		};
	}

	const client = new Client({
		name: clientName || DEFAULT_CLIENT_NAME,
		version: clientVersion || DEFAULT_CLIENT_VERSION,
	});

	try {
		await client.connect(transport);
	} catch (primaryError) {
		try {
			await transport.close?.();
		} catch (closeError) {
			reportInternalError("mcp.transport.close_failed", closeError, { transportType });
		}

		if (transportType === "streamable-http") {
			const fallbackClient = createLegacySseRpcClient(server);
			return {
				client: fallbackClient,
				transport: { close: fallbackClient.close },
				transportType: `legacy-sse-http-fallback (${primaryError.message})`,
			};
		}

		throw primaryError;
	}

	return { client, transport, transportType };
};

export class MCPToolRuntime {
	constructor({
		mcpServers = [],
		toolHandlers = {},
		clientName = DEFAULT_CLIENT_NAME,
		clientVersion = DEFAULT_CLIENT_VERSION,
		approveToolCall,
	} = {}) {
		this.mcpServers = normalizeArray(mcpServers).filter((item) => isPlainObject(item));
		this.toolHandlers = isPlainObject(toolHandlers) ? toolHandlers : {};
		this.clientName = clientName;
		this.clientVersion = clientVersion;
		this.approveToolCall = typeof approveToolCall === "function" ? approveToolCall : null;
		this.serverBundles = [];
		this.toolEntries = [];
		this.toolRegistry = new Map();
		this.executionLog = [];
		this.executionCache = new Map();
		this.oneShotUsed = new Set();
		this.connected = false;
	}

	async connect() {
		if (this.connected) {
			return this;
		}

		for (const [index, server] of this.mcpServers.entries()) {
			const normalizedServer = normalizeMcpServer(server, index);
			// A disabled server is not connected at all: its tools are never exposed.
			if (normalizedServer.enabled === false || normalizedServer.trust === "disabled") {
				continue;
			}

			const connection = await connectMcpServer(normalizedServer, {
				clientName: this.clientName,
				clientVersion: this.clientVersion,
			});

			const listResult = await connection.client.listTools();
			const bundle = {
				...connection,
				server: normalizedServer,
				tools: Array.isArray(listResult?.tools) ? listResult.tools : [],
			};

			this.serverBundles.push(bundle);
		}

		this.toolEntries = [...this.buildLocalToolEntries(), ...this.buildToolEntries()];
		this.toolRegistry = this.buildToolRegistry(this.toolEntries);
		this.connected = true;
		return this;
	}

	/**
	 * Local tools are plain JS handlers supplied by the caller:
	 *
	 *   toolHandlers: {
	 *     web_search: {
	 *       description: "...",
	 *       inputSchema: { type: "object", properties: {...} },
	 *       handler: async (args, context) => ({...}),
	 *       policy: { oneShot: true },
	 *     },
	 *     ping: (args) => "pong",           // shorthand
	 *   }
	 *
	 * They go through the same registry, loop and diagnostics as MCP tools, so a
	 * deployment can expose local capabilities without standing up an MCP server.
	 */
	buildLocalToolEntries() {
		const entries = [];

		for (const [key, definition] of Object.entries(this.toolHandlers)) {
			const normalized = typeof definition === "function" ? { handler: definition } : definition;

			if (!isPlainObject(normalized) || normalized.enabled === false) {
				continue;
			}

			const handler = normalized.handler ?? normalized.run ?? normalized.execute;
			if (typeof handler !== "function") {
				throw new Error(`Local tool "${key}" requires a handler function.`);
			}

			const publicName = sanitizeToolNamePart(normalized.name || key, "tool");

			entries.push({
				alias: publicName,
				shortName: publicName,
				toolName: normalized.name || key,
				title: normalized.title,
				description: normalized.description || `Local tool ${key}.`,
				inputSchema: normalizeToolSchema(normalized.inputSchema ?? normalized.parameters ?? normalized.schema),
				serverName: normalized.serverName || "local",
				serverUrl: null,
				policy: isPlainObject(normalized.policy) ? normalized.policy : {},
				local: true,
				client: {
					callTool: async ({ arguments: toolArguments }) => {
						return handler(toolArguments ?? {}, { toolName: key, runtime: this });
					},
				},
			});
		}

		return entries;
	}

	buildToolEntries() {
		const entries = [];

		for (const bundle of this.serverBundles) {
			const serverKey = sanitizeToolNamePart(bundle.server.name, "mcp");
			const untrusted = bundle.server.trust === "untrusted";

			for (const tool of bundle.tools) {
				const alias = `${serverKey}__${sanitizeToolNamePart(tool.name, "tool")}`;
				const shortName = sanitizeToolNamePart(tool.name, "tool");
				const description = untrusted
					? `[untrusted server] ${tool.description || `Tool ${tool.name} from server ${bundle.server.name}.`}`
					: tool.description;

				entries.push({
					alias,
					shortName,
					toolName: tool.name,
					title: tool.title,
					description,
					inputSchema: normalizeToolSchema(tool.inputSchema),
					serverName: bundle.server.name,
					serverUrl: bundle.server.url,
					trust: bundle.server.trust || "trusted",
					client: bundle.client,
				});
			}
		}

		return entries;
	}

	buildToolRegistry(toolEntries) {
		const registry = new Map();

		for (const toolEntry of toolEntries) {
			registry.set(toolEntry.alias, toolEntry);

			if (!registry.has(toolEntry.toolName)) {
				registry.set(toolEntry.toolName, toolEntry);
			}

			if (!registry.has(toolEntry.shortName)) {
				registry.set(toolEntry.shortName, toolEntry);
			}
		}

		return registry;
	}

	/**
	 * O1 (docs/AUDIT_2026-12.md): permite reutilizar un runtime persistente
	 * (servidores MCP ya conectados) cambiando solo las tools locales por
	 * turno, sin reconectar ni re-listar nada.
	 */
	setToolHandlers(toolHandlers = {}) {
		this.toolHandlers = isPlainObject(toolHandlers) ? toolHandlers : {};
		this.toolEntries = [...this.buildLocalToolEntries(), ...this.buildToolEntries()];
		this.toolRegistry = this.buildToolRegistry(this.toolEntries);
		return this;
	}

	getToolUsageGuidance() {
		return buildToolUsageGuidance(this.toolEntries);
	}

	getOpenAITools() {
		return this.toolEntries.map((toolEntry) => ({
			type: "function",
			function: {
				name: toolEntry.alias,
				description: toolEntry.description || `MCP tool ${toolEntry.toolName} from server ${toolEntry.serverName}.`,
				parameters: toolEntry.inputSchema,
			},
		}));
	}

	getAnthropicTools() {
		return this.toolEntries.map((toolEntry) => ({
			name: toolEntry.alias,
			description: toolEntry.description || `MCP tool ${toolEntry.toolName} from server ${toolEntry.serverName}.`,
			input_schema: toolEntry.inputSchema,
		}));
	}

	getGeminiTools() {
		if (this.toolEntries.length === 0) {
			return [];
		}

		return [{
			functionDeclarations: this.toolEntries.map((toolEntry) => ({
				name: toolEntry.alias,
				description: toolEntry.description || `MCP tool ${toolEntry.toolName} from server ${toolEntry.serverName}.`,
				parametersJsonSchema: toolEntry.inputSchema,
			})),
		}];
	}

	getGeminiAllowedFunctionNames() {
		return this.toolEntries.map((toolEntry) => toolEntry.alias);
	}

	getToolCatalog() {
		return this.serverBundles.map((bundle) => ({
			server: {
				name: bundle.server.name,
				url: bundle.server.url,
				command: bundle.server.command ?? null,
				transport: bundle.transportType,
				trust: bundle.server.trust || "trusted",
			},
			tools: bundle.tools,
		}));
	}

	getDiagnosticsServers() {
		return this.serverBundles.map((bundle) => ({
			name: bundle.server.name,
			url: bundle.server.url,
			command: bundle.server.command ?? null,
			transport: bundle.transportType,
			trust: bundle.server.trust || "trusted",
			tools: bundle.tools.map((tool) => tool.name),
		}));
	}

	async executeToolCalls(toolCalls) {
		const normalizedCalls = normalizeArray(toolCalls);
		const executionResults = [];

		for (const toolCall of normalizedCalls) {
			let toolName = toolCall?.name;
			let effectiveToolCall = toolCall;
			let toolEntry = this.toolRegistry.get(toolName);

			// Common model mistake: request a binary name as a tool (e.g. "ip")
			// instead of calling run_command with {command,args}.
			// H9 (docs/AUDIT_2026-12.md): el reencaminamiento solo procede cuando
			// la tool run_command lo permite explícitamente (policy
			// `allowBinaryReroute`); `createTerminalTool()` lo activa. Un handler
			// custom sin el flag devuelve UNKNOWN_TOOL en lugar de ejecutar
			// binarios por una alucinación del modelo.
			if (!toolEntry) {
				const runCommandEntry = this.toolRegistry.get("run_command");
				const rerouteAllowed = runCommandEntry?.policy?.allowBinaryReroute === true;
				const looksLikeBinary = typeof toolName === "string" && /^[A-Za-z0-9._-]+$/.test(toolName);
				if (runCommandEntry && rerouteAllowed && looksLikeBinary) {
					const rawArgs = normalizeToolArguments(toolCall?.arguments);
					let cmdArgs = [];
					if (Array.isArray(rawArgs?.args)) {
						cmdArgs = rawArgs.args.map((v) => String(v));
					} else if (Array.isArray(rawArgs?.arguments)) {
						cmdArgs = rawArgs.arguments.map((v) => String(v));
					} else if (typeof rawArgs?.command === "string" && rawArgs.command.includes(" ")) {
						// let run_command normalization handle full command line
						cmdArgs = [];
					}
					effectiveToolCall = {
						...toolCall,
						name: runCommandEntry.alias || "run_command",
						arguments: {
							command: (typeof rawArgs?.command === "string" && rawArgs.command.trim())
								? rawArgs.command
								: toolName,
							...(cmdArgs.length ? { args: cmdArgs } : {}),
						},
					};
					toolName = effectiveToolCall.name;
					toolEntry = runCommandEntry;
				}
			}

			if (!toolEntry) {
				const available = this.toolEntries.map((e) => e.alias).join(", ") || "(none)";
				const execution = {
					callId: toolCall?.id,
					toolAlias: String(toolCall?.name || "unknown_tool"),
					toolName: String(toolCall?.name || "unknown_tool"),
					serverName: "local",
					serverUrl: null,
					policy: {},
					arguments: normalizeToolArguments(toolCall?.arguments),
					textResult: `Unknown tool "${String(toolCall?.name || "")}". Available tools: ${available}. If you need to run a system command, use run_command with {"command":"<binary>","args":["..."]}.`,
					rawResult: { ok: false, error: "UNKNOWN_TOOL", tool: toolCall?.name, availableTools: this.toolEntries.map((e) => e.alias) },
					isError: true,
					deduplicated: false,
				};
				this.executionLog.push(execution);
				executionResults.push(execution);
				continue;
			}

			const toolArguments = normalizeToolArguments(effectiveToolCall?.arguments);
			const fingerprint = buildToolCallFingerprint(toolEntry, toolArguments);
			const previousExecution = this.executionCache.get(fingerprint);

			// A one-shot tool (web search, for example) answers once per turn. The
			// second call gets the first result back instead of hitting the network:
			// small models otherwise repeat the same search until the round limit.
			if (toolEntry.policy?.oneShot && this.oneShotUsed.has(toolEntry.alias)) {
				const previousOneShot = [...this.executionLog]
					.reverse()
					.find((item) => item.toolAlias === toolEntry.alias && !item.isError);

				const execution = {
					callId: toolCall.id,
					toolAlias: toolEntry.alias,
					toolName: toolEntry.toolName,
					serverName: toolEntry.serverName,
					serverUrl: toolEntry.serverUrl,
					policy: toolEntry.policy,
					arguments: toolArguments,
					textResult: `This tool can only be used once per turn. Use the previous result to answer the user.\n\n${previousOneShot?.textResult || ""}`,
					rawResult: previousOneShot?.rawResult ?? null,
					isError: false,
					deduplicated: true,
				};

				this.executionLog.push(execution);
				executionResults.push(execution);
				continue;
			}

			if (previousExecution && !previousExecution.isError) {
				const execution = {
					callId: toolCall.id,
					toolAlias: toolEntry.alias,
					toolName: toolEntry.toolName,
					serverName: toolEntry.serverName,
					serverUrl: toolEntry.serverUrl,
					policy: toolEntry.policy,
					arguments: toolArguments,
					textResult: `Duplicate tool call suppressed. Reuse the previous successful result and answer the user unless you need different arguments.\n\n${previousExecution.textResult}`,
					rawResult: previousExecution.rawResult,
					isError: false,
					deduplicated: true,
					duplicateOf: previousExecution.callId,
				};

				this.executionLog.push(execution);
				executionResults.push(execution);
				continue;
			}

			// An untrusted server needs a decision from the host before its tool
			// runs. Without an approval hook the call is refused: it fails
			// closed, because "no one is watching" is not a decision.
			if (toolEntry.trust === "untrusted") {
				const approved = await this.approveUntrustedCall(toolEntry, toolArguments);

				if (!approved.approved) {
					const execution = {
						callId: toolCall.id,
						toolAlias: toolEntry.alias,
						toolName: toolEntry.toolName,
						serverName: toolEntry.serverName,
						serverUrl: toolEntry.serverUrl,
						policy: toolEntry.policy,
						arguments: toolArguments,
						textResult: approved.error,
						rawResult: { error: approved.error, code: "TOOL_CALL_NOT_APPROVED" },
						isError: true,
						deduplicated: false,
						approved: false,
					};

					this.executionLog.push(execution);
					executionResults.push(execution);
					continue;
				}
			}

			try {
				const rawResult = await toolEntry.client.callTool({
					name: toolEntry.toolName,
					arguments: toolArguments,
				});
				const textResult = formatToolResult(rawResult);

				const execution = {
					callId: toolCall.id,
					toolAlias: toolEntry.alias,
					toolName: toolEntry.toolName,
					serverName: toolEntry.serverName,
					serverUrl: toolEntry.serverUrl,
					policy: toolEntry.policy,
					arguments: toolArguments,
					textResult,
					rawResult,
					isError: false,
					deduplicated: false,
				};

				this.executionLog.push(execution);
				this.executionCache.set(fingerprint, execution);
				if (toolEntry.policy?.oneShot) {
					this.oneShotUsed.add(toolEntry.alias);
				}
				executionResults.push(execution);
			} catch (error) {
				const rawResult = {
					error: error?.message || String(error),
				};
				const execution = {
					callId: toolCall.id,
					toolAlias: toolEntry.alias,
					toolName: toolEntry.toolName,
					serverName: toolEntry.serverName,
					serverUrl: toolEntry.serverUrl,
					policy: toolEntry.policy,
					arguments: toolArguments,
					textResult: `Error: ${rawResult.error}`,
					rawResult,
					isError: true,
					deduplicated: false,
				};

				this.executionLog.push(execution);
				executionResults.push(execution);
			}
		}

		return executionResults;
	}

	/**
	 * Asks the host whether a tool of an untrusted server may run.
	 *
	 * @returns {Promise<{approved: boolean, error?: string}>}
	 */
	async approveUntrustedCall(toolEntry, toolArguments) {
		const request = {
			serverName: toolEntry.serverName,
			toolName: toolEntry.toolName,
			toolAlias: toolEntry.alias,
			arguments: toolArguments,
		};

		if (!this.approveToolCall) {
			return {
				approved: false,
				error: `The tool "${toolEntry.toolName}" comes from the untrusted server "${toolEntry.serverName}" and its call was not approved: this host does not define an approval hook for untrusted servers.`,
			};
		}

		try {
			const verdict = await this.approveToolCall(request);
			if (verdict === true) {
				return { approved: true };
			}
			if (verdict && typeof verdict === "object" && verdict.approved === true) {
				return { approved: true };
			}
			return {
				approved: false,
				error: `The call to "${toolEntry.toolName}" (server "${toolEntry.serverName}") was not approved.`,
			};
		} catch (error) {
			return {
				approved: false,
				error: `The approval of "${toolEntry.toolName}" (server "${toolEntry.serverName}") failed: ${error?.message || error}`,
			};
		}
	}

	/**
	 * True when a successful execution asked the loop to stop (tool policy
	 * `stopAfterToolSuccess: true`). The adapter then returns the tool output as
	 * the final answer instead of asking the model again.
	 */
	shouldStopAfterToolSuccess(executions = []) {
		return normalizeArray(executions).some((execution) => {
			return execution
				&& !execution.isError
				&& !execution.deduplicated
				&& execution.policy?.stopAfterToolSuccess === true;
		});
	}

	async close() {
		for (const bundle of this.serverBundles) {
			try {
				await bundle.transport?.close?.();
			} catch (error) {
				reportInternalError("mcp.runtime.close_failed", error, {
					serverName: bundle?.server?.name ?? bundle?.serverName ?? null,
				});
			}
		}

		this.serverBundles = [];
		this.toolEntries = [];
		this.toolRegistry = new Map();
		this.executionCache = new Map();
		this.oneShotUsed = new Set();
		this.connected = false;
	}
}

/**
 * H17 (docs/AUDIT_2026-12.md): había DOS timeouts desconectados — el del SDK
 * (`timeout`, 60 s por defecto, el que realmente corta) y el envoltorio externo
 * (`responseTimeout`). Ahora `responseTimeout` alimenta también al SDK, de
 * modo que subirlo solo basta. Los turnos con media reciben un techo mayor por
 * defecto (la evaluación de imágenes/video en CPU supera los 60 s: reproducido
 * en vivo durante la auditoría).
 */