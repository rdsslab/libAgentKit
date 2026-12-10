import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";

const INDEX_FILE = "_index.json";

function scopeHash(scopeId) {
  return crypto.createHash("sha256").update(String(scopeId)).digest("hex");
}

function scopeFile(dir, scopeId) {
  return path.join(dir, `${scopeHash(scopeId)}.json`);
}

/**
 * Escritura atómica tmp+rename. Con durableWrites hace fsync del archivo
 * antes del rename y fsync del directorio después, para sobrevivir a un
 * corte de energía. Por defecto (rápido) no hay fsync: atómico ante
 * crashes del proceso, no ante pérdida de energía.
 */
async function atomicWrite(file, data, mode, durableWrites = false) {
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
  if (durableWrites) {
    const fh = await fs.open(tmp, "w", mode);
    try {
      await fh.writeFile(data);
      await fh.sync();
    } finally {
      await fh.close();
    }
  } else {
    await fs.writeFile(tmp, data, { mode });
  }
  await fs.rename(tmp, file);
  try { await fs.chmod(file, mode); } catch { /* best effort on platforms/filesystems that ignore mode */ }
  if (durableWrites) {
    try {
      const dh = await fs.open(path.dirname(file), "r");
      try { await dh.sync(); } finally { await dh.close(); }
    } catch { /* some filesystems/platforms do not allow directory fsync */ }
  }
}

export function createFileStore({ dir, mode = 0o600, durableWrites = false } = {}) {
  if (typeof dir !== "string" || dir.length === 0) {
    throw new TypeError("createFileStore requires a dir");
  }
  const root = path.resolve(dir);
  const indexPath = path.join(root, INDEX_FILE);
  let indexLock = Promise.resolve();

  async function ensureDir() {
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
  }

  async function readIndex() {
    try {
      const raw = await fs.readFile(indexPath, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch { /* missing or corrupt: rebuilt below */ }
    return null;
  }

  /** Reconstruye el índice recorriendo los archivos una sola vez. */
  async function rebuildIndex() {
    const index = {};
    let names = [];
    try { names = await fs.readdir(root); } catch { return index; }
    for (const name of names) {
      if (!name.endsWith(".json") || name === INDEX_FILE) continue;
      const file = path.join(root, name);
      try {
        const st = await fs.stat(file);
        const state = JSON.parse(await fs.readFile(file, "utf8"));
        index[name.slice(0, -".json".length)] = {
          scopeId: state?.session?.scopeId ?? state?.session?.id ?? null,
          updatedAt: state?.updatedAt ?? state?.exportedAt ?? null,
          bytes: st.size,
        };
      } catch {
        // ignore broken files
      }
    }
    return index;
  }

  /** Serializa las actualizaciones del sidecar para no perder entradas. */
  function updateIndex(mutate) {
    const run = indexLock.then(async () => {
      let index = await readIndex();
      if (!index) index = await rebuildIndex();
      mutate(index);
      await atomicWrite(indexPath, JSON.stringify(index), mode, durableWrites);
    });
    indexLock = run.catch(() => {});
    return run;
  }

  return {
    /**
     * Carga el estado de un scope.
     *
     * Un JSON corrupto (corte a mitad de escritura, disco lleno, edición a
     * mano) lanzaba el `SyntaxError` crudo de `JSON.parse`, sin `code`, y
     * atravesaba el runtime entero: el scope quedaba inutilizable para
     * siempre y cada reintento fallaba igual, aunque el índice sí toleraba la
     * corrupción (readIndex/rebuildIndex la ignoran). Ahora el fichero roto se
     * aparta a `<hash>.json.corrupt-<ts>` (se conserva como evidencia, no se
     * borra), se quita del índice y el scope arranca de cero.
     */
    async load(scopeId) {
      await ensureDir();
      const file = scopeFile(root, scopeId);
      let raw;
      try {
        raw = await fs.readFile(file, "utf8");
      } catch (err) {
        if (err && err.code === "ENOENT") return null;
        throw err;
      }
      try {
        return JSON.parse(raw);
      } catch {
        const quarantine = `${file}.corrupt-${Date.now()}`;
        try { await fs.rename(file, quarantine); } catch { /* si no se puede apartar, igualmente no rompemos el turno */ }
        const hash = scopeHash(scopeId);
        try { await updateIndex((index) => { delete index[hash]; }); } catch { /* el índice se reconstruye solo */ }
        return null;
      }
    },
    async save(scopeId, state) {
      await ensureDir();
      const hash = scopeHash(scopeId);
      const file = path.join(root, `${hash}.json`);
      const data = JSON.stringify(state);
      await atomicWrite(file, data, mode, durableWrites);
      await updateIndex((index) => {
        index[hash] = {
          scopeId,
          updatedAt: state?.updatedAt ?? state?.exportedAt ?? null,
          bytes: Buffer.byteLength(data, "utf8"),
        };
      });
    },
    async delete(scopeId) {
      await ensureDir();
      const hash = scopeHash(scopeId);
      const file = path.join(root, `${hash}.json`);
      try { await fs.unlink(file); } catch (err) { if (err?.code !== "ENOENT") throw err; }
      await updateIndex((index) => { delete index[hash]; });
    },
    async list() {
      await ensureDir();
      // Ruta rápida: un solo readFile del sidecar. Si falta o está corrupto,
      // se reconstruye recorriendo los archivos una vez.
      let index = await readIndex();
      if (!index) {
        index = await rebuildIndex();
        try { await atomicWrite(indexPath, JSON.stringify(index), mode, durableWrites); } catch { /* best effort */ }
      }
      return Object.entries(index).map(([hash, entry]) => ({
        scopeId: entry?.scopeId ?? null,
        updatedAt: entry?.updatedAt ?? null,
        bytes: entry?.bytes ?? 0,
        file: `${hash}.json`,
      }));
    },

    /** Reconstruye el índice desde el directorio y lo PERSISTE (útil tras restaurar un backup). */
    async rebuildIndex() {
      await ensureDir();
      const fresh = await rebuildIndex();
      await atomicWrite(indexPath, JSON.stringify(fresh), mode, durableWrites);
      return fresh;
    },
  };
}
