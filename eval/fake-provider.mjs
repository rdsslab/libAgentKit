/**
 * Offline provider for the evaluation runner: a scripted fake implementing
 * the provider contract (same pattern as tests/helpers.js, duplicated here so
 * eval/ does not depend on tests/ — v2 §11.7 module rule).
 */

export function createScriptedProvider({ script = [], model = "scripted", capabilities = null } = {}) {
  let step = 0;
  const calls = [];
  return {
    id: "scripted",
    model,
    calls,
    capabilities() {
      return (
        capabilities ?? {
          vision: { value: "unknown", source: "none" },
          toolCalling: { value: "unknown", source: "none" },
          contextWindow: { value: null, source: "none" },
        }
      );
    },
    async chat({ messages, tools, signal }) {
      calls.push({ messages: structuredClone(messages), tools: tools?.map((t) => t.name) ?? [] });
      if (signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      const current = script[Math.min(step, script.length - 1)];
      step += 1;
      if (current.delayMs) {
        const wake = new Promise((resolve) => setTimeout(resolve, current.delayMs));
        const abort = new Promise((_, reject) => signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true }));
        await Promise.race([wake, abort]);
      }
      return {
        text: current.text ?? "",
        toolCalls: current.toolCalls ?? [],
        usage: current.usage ?? null,
      };
    },
  };
}

/** Real tool factories available to the corpus (all optional, none privileged). */
export async function buildTools(names, { fakeSearch = null, realSearch = null } = {}) {
  const tools = [];
  for (const name of names) {
    if (name === "calculator") {
      const { createCalculatorTool } = await import("../tools/calculator/index.js");
      tools.push(createCalculatorTool());
    } else if (name === "web_search") {
      const { createWebSearchTool, searxngSearch } = await import("../tools/web-search/index.js");
      tools.push(createWebSearchTool({
        // Casos live con SearXNG disponible: búsqueda REAL (y el resultado es
        // dato no confiable igual). Sin SearXNG, el corpus declara `requires`.
        search: realSearch
          ? (input) => searxngSearch({ baseUrl: realSearch, ...input })
          : async () => ({ engine: fakeSearch?.engine ?? "fake", results: fakeSearch?.results ?? [] }),
      }));
    } else if (name === "fetch_page") {
      const { createFetchPageTool } = await import("../tools/web-fetch/index.js");
      tools.push(createFetchPageTool({}));
    } else if (name === "create_file") {
      const { createCreateFileTool } = await import("../tools/create-file/index.js");
      tools.push(createCreateFileTool());
    } else {
      throw new Error(`unknown eval tool "${name}"`);
    }
  }
  return tools;
}
