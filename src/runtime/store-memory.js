/**
 * In-memory session store. Default store for the runtime: simple, no I/O,
 * lost on process exit. Useful for tests and short-lived bots.
 */
export function createMemoryStore() {
  const map = new Map();
  return {
    async load(scopeId) {
      return map.has(scopeId) ? structuredClone(map.get(scopeId)) : null;
    },
    async save(scopeId, state) {
      map.set(scopeId, structuredClone(state));
    },
    async delete(scopeId) {
      map.delete(scopeId);
    },
    async list() {
      return [...map.entries()].map(([scopeId, state]) => ({
        scopeId,
        updatedAt: state?.updatedAt ?? state?.exportedAt ?? null,
        bytes: 0,
      }));
    },
  };
}
