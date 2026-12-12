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

/**
 * Tools stay dependency-free EXCEPT for an explicit per-folder allowlist.
 * The core keeps its 1-dependency rule (ajv); an optional tool may carry its
 * own npm dependency only when the architecture test names it here AND the
 * dependency is declared in package.json (so published installs resolve it).
 */
const TOOL_NPM_ALLOWLIST = new Map([
  ["tools/mcp", ["@modelcontextprotocol/sdk"]], // official MCP client (bridge to remote/local MCP servers)
]);

test("architecture: tools only import the core (and node builtins), never each other", () => {
  const toolFiles = listFiles(path.join(ROOT, "tools"));
  assert.ok(toolFiles.length > 0, "tools/ must exist");
  const violations = [];
  for (const file of toolFiles) {
    const relative = path.relative(ROOT, file);
    const ownDir = path.dirname(relative); // e.g. tools/calculator
    const allowedNpm = TOOL_NPM_ALLOWLIST.get(ownDir) ?? [];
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
      // Non-relative, non-node, non-core import: only the folder's allowlisted
      // npm packages are accepted.
      if (allowedNpm.some((pkg) => target === pkg || target.startsWith(`${pkg}/`))) continue;
      const hint = allowedNpm.length > 0 ? "" : " (no npm dependency is allowlisted for this folder)";
      violations.push(`${relative} → ${target}${hint}`);
    }
  }
  assert.deepEqual(violations, []);
});

test("architecture: every allowlisted tool dependency is declared in package.json", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const declared = { ...pkg.dependencies, ...pkg.peerDependencies, ...pkg.optionalDependencies };
  const problems = [];
  for (const [folder, packages] of TOOL_NPM_ALLOWLIST) {
    for (const npmPackage of packages) {
      const inUse = listFiles(path.join(ROOT, folder)).some((file) =>
        importsOf(file).some((target) => target === npmPackage || target.startsWith(`${npmPackage}/`)),
      );
      if (inUse && !(npmPackage in declared)) {
        problems.push(`${folder} imports "${npmPackage}" but package.json does not declare it`);
      }
    }
  }
  assert.deepEqual(problems, []);
});
