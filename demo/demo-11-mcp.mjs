/**
 * demo-11-mcp.mjs — Tools MCP (locales y remotas) en el bucle del agente.
 *
 * Muestra las dos fuentes de servidores MCP que soporta el puente:
 *   1. REMOTO  — DeepWiki (https://mcp.deepwiki.com/mcp): solo lectura,
 *      sin autenticación, documentación de repos de GitHub.
 *   2. LOCAL   — OpenFusionAPI (http://127.0.0.1:3000): el proyecto hermano
 *      expone sus endpoints como tools MCP vía su gateway por app
 *      (/api/demo/mcp/server/dev en esta máquina).
 *
 * Uso:
 *   node demo/demo-11-mcp.mjs            # ambos servidores
 *   node demo/demo-11-mcp.mjs remote     # solo DeepWiki
 *   node demo/demo-11-mcp.mjs local      # solo OpenFusionAPI
 *
 * El provider es OPCIONAL para este demo: sin Ollama corriendo se listan las
 * tools MCP descubiertas y se llama una directamente; con Ollama se hace un
 * turno completo del agente usando la tool.
 */

import { createMcpTools } from "../tools/mcp/index.js";

const mode = process.argv[2] ?? "all";

const SERVERS = {
  remote: {
    server: "deepwiki",
    url: "https://mcp.deepwiki.com/mcp",
    timeoutMs: 20_000,
    probe: { tool: "deepwiki__read_wiki_structure", args: { repoName: "modelcontextprotocol/servers" } },
    task: "Usa la tool de deepwiki para listar la estructura de documentación del repo modelcontextprotocol/servers y resume en 2 líneas qué contiene.",
  },
  local: {
    server: "ofapi",
    url: "http://127.0.0.1:3000/api/demo/mcp/server/dev",
    timeoutMs: 15_000,
    probe: { tool: "ofapi__add_two_numbers", args: { a: 20, b: 22 } },
    task: "Usa la tool del servidor local para sumar 20 y 22 e informa el resultado.",
  },
};

const targets = mode === "all" ? Object.entries(SERVERS) : [[mode, SERVERS[mode]]];

for (const [name, config] of targets) {
  console.log(`\n════ Servidor MCP ${name}: ${config.url}`);
  try {
    const { tools, warnings, serverInfo, close } = await createMcpTools(config);
    try {
      console.log(`server: ${serverInfo?.name ?? "?"} ${serverInfo?.version ?? ""}`);
      console.log(`tools (${tools.length}): ${tools.map((t) => t.name).join(", ")}`);
      if (warnings.length > 0) console.log("warnings:", warnings);

      // Llamada directa a la tool (sin modelo): el modelo no es necesario para
      // usar una tool — el bucle solo es una capa encima.
      const probe = tools.find((t) => t.name === config.probe.tool);
      if (probe) {
        const result = await probe.handler(config.probe.args, {});
        const text = typeof result === "string" ? result : JSON.stringify(result);
        console.log(`\nllamada directa ${probe.name} →`, text.slice(0, 220).replace(/\n+/g, " | "));
      }

      // Turno completo (opcional): requiere Ollama con la herramienta de tools.
      // maxTools acota cuántas tools MCP llegan al modelo: cada schema ocupa
      // ventana de contexto y un modelo pequeño agradece un menú corto.
      if (process.env.MCP_DEMO_WITH_MODEL === "1") {
        const { createAgent, createOllamaProvider } = await import("../src/index.js");
        const modelTools = process.env.MCP_DEMO_MAXTOOLS
          ? tools.slice(0, Number(process.env.MCP_DEMO_MAXTOOLS))
          : tools;
        const agent = createAgent({
          provider: createOllamaProvider({ baseUrl: "http://127.0.0.1:11434", model: process.env.MCP_DEMO_MODEL ?? "qwen3.5:4b", options: { num_ctx: 4096 } }),
          tools: modelTools,
          limits: { maxToolRounds: 3, timeoutMs: 180_000 },
          clarification: false,
        });
        const session = agent.createSession({ id: `demo-mcp-${name}`, scopeId: `demo-mcp-${name}`, system: "Eres un asistente útil. Usa las tools MCP cuando la pregunta lo pida." });
        const result = await session.send({ messageId: `m-${Date.now()}`, text: config.task });
        console.log(`\nagente (${result.status}):`, result.content.map((b) => b.text ?? JSON.stringify(b.value)).join(" ").slice(0, 300));
        if (result.warnings?.length > 0) console.log("warnings:", result.warnings.map((w) => w.code ?? w).join(", "));
        if (result.error) console.log("error:", result.error.code ?? result.error);
      } else {
        console.log("(exporta MCP_DEMO_WITH_MODEL=1 con Ollama corriendo para un turno completo del agente)");
      }
    } finally {
      await close();
    }
  } catch (error) {
    console.error(`✗ ${name}: ${error.message}`);
  }
}
