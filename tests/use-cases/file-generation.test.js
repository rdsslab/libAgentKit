/**
 * Caso de uso: generación de archivos cuando el usuario los pide.
 *
 * Offline: el tool `create_file` construye el artefacto real (txt, código,
 * json) y el flujo completo de askAgent ejecuta la tool que el modelo pide
 * vía el runtime real (registry, dedupe, capabilities).
 */

import { test } from "node:test";
import { askAgent } from "../../src/agent.js";
import { createFileTool, buildArtifact } from "../../src/artifacts.js";
import { assert, registerScriptedAdapter } from "./helpers.js";

test("offline: buildArtifact produce un .txt con el contenido pedido", async () => {
	const artifact = await buildArtifact({ format: "text", filename: "notas", content: "Linea 1\nLinea 2" });
	assert.equal(artifact.error, undefined);
	assert.equal(artifact.filename, "notas.txt");
	assert.equal(artifact.mime, "text/plain");
	assert.equal(artifact.buffer.toString("utf8"), "Linea 1\nLinea 2");
});

test("offline: buildArtifact entrega código en un archivo sin alterarlo", async () => {
	const code = "function suma(a, b) {\n  return a + b;\n}";
	const artifact = await buildArtifact({ format: "text", filename: "suma.js", content: code });
	assert.equal(artifact.filename, "suma.js.txt"); // format manda sobre la extensión
	assert.equal(artifact.buffer.toString("utf8"), code);
});

test("offline: create_file vía el runtime real devuelve ok y el buffer", async () => {
	const log = [];
	const provider = registerScriptedAdapter("mock-create-file", [{
		toolCalls: [{
			name: "create_file",
			arguments: { format: "text", filename: "informe", content: "Contenido del informe" },
		}],
		finalText: "Listo: creé informe.txt con el contenido solicitado.",
	}], log);
	const createFile = createFileTool();
	const result = await askAgent({
		provider: { provider },
		messages: [{ role: "user", content: "Guarda esto en un txt: Contenido del informe" }],
		tools: { create_file: createFile },
		includeDiagnostics: true,
	});
	const execution = result.toolExecutions.find((item) => item.tool === "create_file");
	assert.ok(execution, `toolExecutions=${JSON.stringify(result.toolExecutions)}`);
	assert.equal(execution.ok, true);
	// El handler devuelve el artefacto para que el host lo entregue como quiera.
	const raw = log.find((entry) => entry.toolExecutions)?.toolExecutions?.[0]?.raw;
	assert.equal(raw?.file, "informe.txt");
	assert.equal(raw?.artifact.buffer.toString("utf8"), "Contenido del informe");
});

test("offline: json inválido se envuelve en vez de romper el turno", async () => {
	const artifact = await buildArtifact({ format: "json", content: "esto no es json" });
	const parsed = JSON.parse(artifact.buffer.toString("utf8"));
	assert.equal(parsed.content, "esto no es json");
});

test("offline: nombre de archivo peligroso se sanitiza (sin separadores de ruta)", async () => {
	const artifact = await buildArtifact({ format: "text", filename: "../../etc/passwd", content: "x" });
	// Los separadores desaparecen, así que no hay traversal posible; los ".."
	// residuales son cosméticos y se documentan como endurecimiento menor (H13).
	assert.ok(!artifact.filename.includes("/"));
	assert.ok(artifact.filename.endsWith(".txt"));
});

test("offline: un modelo que pide una tool inexistente recibe la lista disponible", async () => {
	const log = [];
	const provider = registerScriptedAdapter("mock-unknown-tool", [{
		toolCalls: [{ name: "exportar_pdf", arguments: {} }],
		finalText: "Aviso al usuario.",
	}], log);
	const result = await askAgent({
		provider: { provider },
		messages: [{ role: "user", content: "exporta a pdf" }],
		tools: { create_file: createFileTool() },
		includeDiagnostics: true,
	});
	const execution = result.toolExecutions.find((item) => item.tool === "exportar_pdf");
	assert.ok(execution);
	assert.equal(execution.ok, false);
	const raw = log.find((entry) => entry.toolExecutions)?.toolExecutions?.[0];
	assert.equal(raw?.raw?.error, "UNKNOWN_TOOL");
	assert.ok(Array.isArray(raw?.raw?.availableTools) && raw.raw.availableTools.includes("create_file"));
});
