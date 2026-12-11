import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { AgentKitError } from "../contracts/errors.js";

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
  // Última versión del fichero que ESTE store vio (por scope). Sirve para
  // detectar escrituras ajenas: dos procesos sobre el mismo directorio se
  // pisaban en silencio y el turno del otro desaparecía sin avisar.
  const seen = new Map(); // hash -> `${mtimeMs}:${size}`
  const SEEN_MAX = 10_000; // un bot con miles de scopes no debe acumularlos sin fin

  /** Anota la versión vista de un scope, con cota de tamaño (FIFO). */
  function rememberSeen(hash, key) {
    seen.delete(hash);
    seen.set(hash, key);
    while (seen.size > SEEN_MAX) seen.delete(seen.keys().next().value);
  }

  async function statKey(file) {
    try {
      const st = await fs.stat(file);
      return `${st.mtimeMs}:${st.size}`;
    } catch (error) {
      if (error && error.code === "ENOENT") return null;
      throw error;
    }
  }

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

  /**
   * Lock de fichero para el sidecar. `indexLock` serializa dentro del proceso,
   * pero dos procesos actualizaban el índice a la vez con read-modify-write y
   * una de las entradas se perdía (reproducido: `list()` anunciaba 2 de 3
   * scopes hasta llamar a `rebuildIndex()`). El lock es best-effort: si no se
   * consigue en ~1 s se sigue sin él, porque el índice es dato derivado y se
   * puede reconstruir; bloquear el turno por un sidecar sería peor.
   */
  async function withIndexLock(fn) {
    const lockPath = path.join(root, `${INDEX_FILE}.lock`);
    const deadline = Date.now() + 1000;
    let handle = null;
    while (!handle) {
      try {
        handle = await fs.open(lockPath, "wx");
        break;
      } catch (error) {
        if (error && error.code !== "EEXIST") throw error;
        // Lock huérfano (proceso muerto): se roba pasados 10 s.
        try {
          const st = await fs.stat(lockPath);
          if (Date.now() - st.mtimeMs > 10_000) {
            await fs.unlink(lockPath).catch(() => {});
            continue;
          }
        } catch { /* el lock desapareció: reintentar */ }
        if (Date.now() > deadline) return fn();
        await new Promise((resolve) => setTimeout(resolve, 5 + Math.random() * 10));
      }
    }
    try {
      return await fn();
    } finally {
      await handle.close().catch(() => {});
      await fs.unlink(lockPath).catch(() => {});
    }
  }

  /** Serializa las actualizaciones del sidecar para no perder entradas. */
  function updateIndex(mutate) {
    const run = indexLock.then(() => withIndexLock(async () => {
      let index = await readIndex();
      if (!index) index = await rebuildIndex();
      mutate(index);
      await atomicWrite(indexPath, JSON.stringify(index), mode, durableWrites);
    }));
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
        const parsed = JSON.parse(raw);
        rememberSeen(scopeHash(scopeId), await statKey(file));
        return parsed;
      } catch {
        seen.delete(scopeHash(scopeId)); // el fichero se aparta: no queda versión vista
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
      // Compare-and-set barato: si el fichero cambió desde que lo leímos (o
      // desde nuestro último guardado), otro escritor se nos adelantó y
      // escribir ahora borraría su turno. Antes esto no se detectaba: el
      // `last-write-wins` se comía conversaciones enteras en silencio.
      const before = await statKey(file);
      const known = seen.get(hash) ?? null;
      if (before !== known && !(known === null && before === null)) {
        throw new AgentKitError(
          "STATE_CONFLICT",
          `state for scope "${scopeId}" changed on disk since it was loaded (another writer?)`,
          { details: { scopeId } },
        );
      }
      await atomicWrite(file, data, mode, durableWrites);
      rememberSeen(hash, await statKey(file));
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
      seen.delete(hash);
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
