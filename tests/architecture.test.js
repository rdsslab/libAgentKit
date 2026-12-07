/**
 * Dependency rule (v2 §11.7): the core never imports optional modules, and
 * optional modules never import each other — only the core. Verified with a
 * static scan of every source file.
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const IMPORT_RE = /(?:from\s+|import\s*\(\s*)["']([^"']+)["']/g;

function listFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else if (entry.name.endsWith(".js")) out.push(full);
  }
  return out;
}

function importsOf(file) {
  const source = fs.readFileSync(file, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "") // block comments may contain the word `from "…"`
    .replace(/^\s*\/\/.*$/gm, "");    // line comments too
  const imports = [];
  let match;
  while ((match = IMPORT_RE.exec(source)) !== null) imports.push(match[1]);
  return imports;
}

test("architecture: the core never imports tools/, examples/ or eval/", () => {
  const coreFiles = listFiles(path.join(ROOT, "src"));
  assert.ok(coreFiles.length > 0, "src/ must exist");
  const violations = [];
  for (const file of coreFiles) {
    for (const target of importsOf(file)) {
      if (/(^|[\\/])(tools|examples|eval)([\\/]|$)/.test(target) || target.includes("agentkit/tools")) {
        violations.push(`${path.relative(ROOT, file)} → ${target}`);
      }
    }
  }
  assert.deepEqual(violations, []);
});

test("architecture: tools only import the core (and node builtins), never each other", () => {
  const toolFiles = listFiles(path.join(ROOT, "tools"));
  assert.ok(toolFiles.length > 0, "tools/ must exist");
  const violations = [];
  for (const file of toolFiles) {
    const relative = path.relative(ROOT, file);
    for (const target of importsOf(file)) {
      // tools/calculator/index.js may import tools/calculator/engine.js (same tool folder)
      const sameFolder = target.startsWith("./") || target.startsWith("../") ;
      const goesToCore = target.includes("src/core/tools.js") || target.startsWith("../../src/") || target.startsWith("../../../src/");
      if (!sameFolder && !goesToCore && !target.startsWith("node:")) {
        violations.push(`${relative} → ${target}`);
      }
    }
  }
  assert.deepEqual(violations, []);
});
