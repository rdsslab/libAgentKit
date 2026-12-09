import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";

function scopeFile(dir, scopeId) {
  const hash = crypto.createHash("sha256").update(String(scopeId)).digest("hex");
  return path.join(dir, `${hash}.json`);
}

async function atomicWrite(file, data, mode) {
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
  await fs.writeFile(tmp, data, { mode });
  await fs.rename(tmp, file);
  try { await fs.chmod(file, mode); } catch { /* best effort on platforms/filesystems that ignore mode */ }
}

export function createFileStore({ dir, mode = 0o600 } = {}) {
  if (typeof dir !== "string" || dir.length === 0) {
    throw new TypeError("createFileStore requires a dir");
  }
  const root = path.resolve(dir);

  async function ensureDir() {
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
  }

  return {
    async load(scopeId) {
      await ensureDir();
      const file = scopeFile(root, scopeId);
      try {
        const raw = await fs.readFile(file, "utf8");
        return JSON.parse(raw);
      } catch (err) {
        if (err && err.code === "ENOENT") return null;
        throw err;
      }
    },
    async save(scopeId, state) {
      await ensureDir();
      const file = scopeFile(root, scopeId);
      await atomicWrite(file, JSON.stringify(state), mode);
    },
    async delete(scopeId) {
      await ensureDir();
      const file = scopeFile(root, scopeId);
      try { await fs.unlink(file); } catch (err) { if (err?.code !== "ENOENT") throw err; }
    },
    async list() {
      await ensureDir();
      const names = await fs.readdir(root);
      const out = [];
      for (const name of names) {
        if (!name.endsWith(".json")) continue;
        const file = path.join(root, name);
        try {
          const st = await fs.stat(file);
          const raw = await fs.readFile(file, "utf8");
          const state = JSON.parse(raw);
          out.push({
            scopeId: state?.session?.conversationId ?? state?.session?.scopeId ?? null,
            updatedAt: state?.updatedAt ?? state?.exportedAt ?? null,
            bytes: st.size,
            file: name,
          });
        } catch {
          // ignore broken files
        }
      }
      return out;
    },
  };
}
