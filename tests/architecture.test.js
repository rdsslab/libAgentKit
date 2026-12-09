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

test("architecture: src/runtime only imports node builtins and src/core|contracts", () => {
  const runtimeDir = path.join(ROOT, "src", "runtime");
  if (!fs.existsSync(runtimeDir)) return; // not present yet in some branches
  const files = listFiles(runtimeDir);
  assert.ok(files.length > 0, "src/runtime/ must exist");
  const violations = [];
  for (const file of files) {
    for (const target of importsOf(file)) {
      if (target.startsWith("node:")) continue;
      const allowed = target.includes("src/core/") || target.includes("src/contracts/") || target.includes("../core/") || target.includes("../contracts/") || target.startsWith("./");
      if (allowed) continue;
      violations.push(`${path.relative(ROOT, file)} → ${target}`);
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
    const ownDir = path.dirname(relative); // e.g. tools/calculator
    for (const target of importsOf(file)) {
      if (target.startsWith("node:")) continue;
      const goesToCore = target.includes("src/core/") || target.includes("src/contracts/");
      if (goesToCore) continue;
      if (target.startsWith(".")) {
        // Resolve relative to the file: must stay inside the same tool folder,
        // or inside tools/shared (shared utilities, not a tool).
        const resolved = path.normalize(path.join(path.dirname(relative), target));
        if (resolved === ownDir || resolved.startsWith(ownDir + path.sep)) continue;
        const sharedDir = path.join("tools", "shared");
        if (resolved === sharedDir || resolved.startsWith(sharedDir + path.sep)) continue;
        violations.push(`${relative} → ${target} (cross-tool)`);
        continue;
      }
      // Non-relative, non-node, non-core import (e.g. an npm pkg) — forbidden in tools.
      violations.push(`${relative} → ${target}`);
    }
  }
  assert.deepEqual(violations, []);
});
