import crypto from "node:crypto";
import { createAgent, resolveProviderInstance } from "../core/session.js";
import { AgentKitError } from "../contracts/errors.js";
import { EVENT_TYPES } from "../contracts/events.js";
import { createEnvelope, addWarning, STATUS } from "../contracts/envelope.js";
import { generateId } from "../core/ids.js";
import { createMemoryStore } from "./store-memory.js";
import { resolveLimits, mergeLimits } from "../core/limits.js";

// `onBusy` se eliminó en 1.0.5: estaba declarada aquí y no se leía en ningún sitio,
// así que configurarla no cambiaba nada (el runtime siempre encola y lanza
// SESSION_BUSY al pasar `maxDepthPerScope`). Exportado para el test de arquitectura
// que detecta opciones muertas.
export const DEFAULT_QUEUE = Object.freeze({ maxConcurrent: 1, maxDepthPerScope: 8 });
const DEFAULT_LIFECYCLE = Object.freeze({
  idleTtlMs: 30 * 60_000,
  maxSessions: 200,
  sweep: "lazy",
  // "timer": barrido periódico cada ~minuto (fsync + evicción TTL/LRU).
  // "keep": la evicción (TTL/LRU) libera solo memoria y conserva el estado.
  // "none": además borra el estado persistido del store.
  retention: "keep",
});
const RECENT_IDS_MAX = 256; // default de limits.recentMessageIdsMax (ver src/core/limits.js)
const RECENT_ENVELOPES_MAX = 8;
const PROMPT_VERSION = "v1";
// Por defecto solo entra lo ESTRUCTURAL (prompt version, provider, modelo y
// nombres de tools). El `system` y los `limits` son política del host y no
// deben resetear conversaciones al cambiar la fecha o un umbral.
const DEFAULT_FINGERPRINT = Object.freeze({ includeSystem: false, includeLimits: false, includeTools: true });

function assertScopeId(scopeId) {
  if (typeof scopeId !== "string" || scopeId.length === 0 || scopeId.length > 256 || /[\x00-\x1f\x7f]/.test(scopeId)) {
    throw new AgentKitError("INPUT_INVALID", "scopeId must be a non-empty string <= 256 chars without control characters");
  }
  return scopeId;
}

function normalizeMessageId(messageId) {
  if (messageId == null) return null;
  if (typeof messageId !== "string" || messageId.length === 0 || messageId.length > 256) {
    throw new AgentKitError("INPUT_INVALID", "messageId must be a non-empty string <= 256 chars");
  }
  return messageId;
}

function pushBounded(list, value, max) {
  if (!list.includes(value)) list.push(value);
  while (list.length > max) list.shift();
  return list;
}

function hash(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function computePolicyFingerprint({ provider, tools, limits, system }, fp = DEFAULT_FINGERPRINT) {
  const toolNames = (tools ?? []).map((t) => t?.name ?? t?.spec?.name).filter(Boolean).slice().sort();
  const payload = JSON.stringify({
    promptVersion: PROMPT_VERSION,
    providerId: provider?.id ?? null,
    model: provider?.model ?? null,
    // includeTools: false (opt-in del host) permite RECORTAR el juego de tools
    // sin SESSION_RESET — con modelos pequeños el número de tools decide si
    // llaman o evaden (H8 del bot: 6 tools + ask_user rompía a lfm3-omni:2b).
    // El modelo y el promptVersion siguen contando: eso sí es otro contrato.
    ...(fp.includeTools !== false ? { toolNames } : {}),
    ...(fp.includeLimits ? { limits: limits ?? null } : {}),
    ...(fp.includeSystem ? { system: typeof system === "string" ? system : null } : {}),
  });
  return hash(payload);
}

export function createRuntime({
  provider,
  tools = [],
  limits = {},
  store = createMemoryStore(),
  queue = {},
  lifecycle = {},
  hooks = {},
  fingerprint = {},
  createAgentFor = null,
  // Issue #15 K-D: fábrica de providers por modelo para runtime.switchModel.
  // `createProvider({ model, scopeId })` debe devolver una instancia de
  // provider (chat + capabilities + model). Sin ella, switchModel exige un
  // `provider` explícito en sus opciones.
  createProvider = null,
  ...agentOptions
} = {}) {
  if (!provider) throw new AgentKitError("INPUT_INVALID", "createRuntime requires a provider");
  const q = { ...DEFAULT_QUEUE, ...(queue ?? {}) };
  // `maxConcurrent` es el único ajuste que puede COLGAR el servicio en vez de
  // dar un error: con 0 o negativo, `active < maxConcurrent` nunca se cumple y
  // todo `send()` espera un slot que nadie va a soltar — sin timeout, sin log y
  // sin excepción, el proceso entero se queda mudo (reproducido: el turno nunca
  // resuelve). Un valor mal calculado por el host (p. ej. `cpus().length - 4`
  // en una máquina de 2 núcleos) es una errata, no una intención: se rechaza al
  // construir en lugar de descubrirlo en producción.
  const concurrency = q.maxConcurrent;
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new AgentKitError("INPUT_INVALID", `queue.maxConcurrent must be an integer >= 1 (got ${String(concurrency)})`);
  }
  const depth = q.maxDepthPerScope;
  if (!Number.isInteger(depth) || depth < 1) {
    throw new AgentKitError("INPUT_INVALID", `queue.maxDepthPerScope must be an integer >= 1 (got ${String(depth)})`);
  }
  const life = { ...DEFAULT_LIFECYCLE, ...(lifecycle ?? {}) };
  const fp = { ...DEFAULT_FINGERPRINT, ...(fingerprint ?? {}) };

  // Estado de ESTE runtime. No puede vivir a nivel de módulo: dos runtimes en el
  // mismo proceso (tests, recarga de config, un bot con varios tenants) quedarían
  // acoplados — `close()` de uno cerraría el otro y se pisarían el timer de sweep.
  let sweepTimer = undefined;
  let closed = false;

  // Per-scope agents (R-18 via "1 agente por conversación"): with a factory,
  // each scope gets its OWN agent (and therefore its own tool instances and
  // tool caches). Without a `createAgentFor` factory, the host still creates
  // one agent per scope via `createAgent(opts)`; the difference is that
  // `createAgentFor` lets the host customize tools per scope (e.g. per-scope
  // caches), while without it the default `createAgent` creates a plain agent
  // whose tool instances are shared across scopes because they are not
  // scoped-specific.
  function buildAgentFor(scopeId) {
    let custom = null;
    if (typeof createAgentFor === "function") {
      custom = createAgentFor(scopeId);
      if (custom != null && typeof custom !== "object") {
        throw new AgentKitError("INPUT_INVALID", "createAgentFor must return an options object (or null)");
      }
    }
    // `hooks.onEvent` se reenvía a la sesión: antes el runtime emitía SOLO sus
    // propios eventos (queued/evicted/reset) y ni un `tool.started`,
    // `model.request` o `turn.completed` llegaba al host — un bot que usa
    // `createRuntime` no podía mostrar "consultando internet…" porque nunca se
    // enteraba de la tool. Un `onEvent` explícito del host manda sobre el hook.
    const sessionOnEvent = agentOptions.onEvent ?? hooks.onEvent ?? null;
    // Issue #15 K-D: override de provider por scope (runtime.switchModel). El
    // orden de prevalencia es: factory por-scope del host > switchModel >
    // agentOptions > provider base. Así un switch sobrevive a eviction+recarga
    // (el fingerprint recalculado con el override coincide con el persistido).
    const scopeProvider = scopeProviders.get(scopeId) ?? null;
    // Issue #22: mismos criterios de prevalencia que scopeProvider — el
    // re-ajuste de switchModel manda sobre el default del runtime y sobre
    // agentOptions; la factory por-scope del host (custom) sigue ganando.
    const scopeLimitOverrides = scopeLimits.get(scopeId) ?? null;
    const opts = {
      provider,
      tools,
      limits,
      ...(sessionOnEvent ? { onEvent: sessionOnEvent } : {}),
      ...agentOptions,
      ...(scopeProvider ? { provider: scopeProvider } : {}),
      ...(scopeLimitOverrides ? { limits: scopeLimitOverrides } : {}),
      ...(custom ?? {}),
    };
    const agent = createAgent(opts);
    const fingerprintInputs = { provider: opts.provider, tools: opts.tools, limits: opts.limits, system: opts.system ?? null };
    const fingerprint = computePolicyFingerprint(fingerprintInputs, fp);
    // K-D: recalcular el fingerprint con un provider distinto sin reconstruir
    // el agent (la factory `createAgentFor` puede ser stateful: no debe
    // llamarse dos veces por scope).
    const refingerprint = (prov) => computePolicyFingerprint({ ...fingerprintInputs, provider: prov }, fp);
    // El tamaño del anillo de dedupe sale de `limits.recentMessageIdsMax`; antes se
    // ignoraba y el runtime usaba una constante, así que subirlo no tenía efecto.
    const recentIdsMax = resolveLimits(opts.limits ?? {}).recentMessageIdsMax;
    return { agent, fingerprint, recentIdsMax, system: typeof opts.system === "string" ? opts.system : null, refingerprint };
  }

  const scopes = new Map(); // scopeId -> entry
  // Issue #15 K-D: provider efectivo por scope tras switchModel(). Sobrevive a
  // deleteScope (el switch es la intención del host para ESE scope; si el host
  // quiere volver al default, hace otro switchModel con el provider original).
  const scopeProviders = new Map(); // scopeId -> provider
  // Issue #22: límites efectivos por scope tras switchModel({ limits }). Mismo
  // criterio que scopeProviders: el presupuesto lo marca el modelo del scope y
  // tiene que sobrevivir a eviction+recarga (el agent se reconstruye con estos
  // overrides). includeLimits: false sigue fuera del fingerprint: cambiar
  // límites no resetea conversaciones (política B4).
  const scopeLimits = new Map(); // scopeId -> limits overrides
  const pendingLoads = new Map();
  let active = 0;
  const waiters = [];

  function emit(type, data) {
    const fn = hooks.onEvent;
    if (typeof fn !== "function") return;
    try { fn({ type, at: new Date().toISOString(), ...data }); } catch { /* host listener errors ignored */ }
  }

  // Invariante: `active` = turnos ejecutándose + slots ya transferidos a un
  // waiter despertado. `releaseGlobal` NO decrementa cuando hay waiter: le
  // transfiere el slot, así nadie puede colarse en el hueco entre despertar e
  // incrementar (antes se admitía maxConcurrent + 1).
  async function acquireGlobal() {
    if (active < q.maxConcurrent) {
      active += 1;
      return;
    }
    await new Promise((resolve) => waiters.push(resolve));
  }

  function releaseGlobal() {
    const next = waiters.shift();
    if (next) { next(); return; } // el waiter hereda el slot
    active = Math.max(0, active - 1);
  }

  function makeEntry(scopeId, loaded, { reset = false, spec = null } = {}) {
    const built = spec ?? buildAgentFor(scopeId); // never build twice: factories may be stateful
    const { agent, fingerprint, recentIdsMax = RECENT_IDS_MAX, system } = built;
    const sessionOpts = { scopeId, ...(system != null ? { system } : {}) };
    let session;
    if (!reset && loaded) {
      try {
        session = agent.createSession({ ...sessionOpts, state: loaded });
      } catch (error) {
        if (error instanceof AgentKitError && error.code === "STATE_INCOMPATIBLE") {
          // v4: incompatible state is discarded (not fatal): warning + clean start.
          emit("warning", { code: "STATE_INCOMPATIBLE", scopeId, message: error.message });
          emit(EVENT_TYPES.SESSION_RESET, { scopeId, reason: "stateVersion" });
          session = agent.createSession(sessionOpts);
          reset = true;
        } else {
          throw error;
        }
      }
    } else {
      session = agent.createSession(sessionOpts);
    }
    return {
      session,
      // K-D: el spec construido (con `refingerprint`) viaja en la entrada para
      // que switchModel pueda actualizar el fingerprint sin reconstruir agent.
      built,
      tail: Promise.resolve(),
      depth: 0,
      recentIds: (!reset && Array.isArray(loaded?.session?.recentMessageIds)) ? loaded.session.recentMessageIds.slice(-recentIdsMax) : [],
      recentIdsMax,
      recentEnvelopes: new Map(),
      updatedAt: Date.now(),
      fingerprint,
    };
  }

  async function getEntry(scopeId) {
    const existing = scopes.get(scopeId);
    if (existing) return existing;
    if (pendingLoads.has(scopeId)) return pendingLoads.get(scopeId);
    const loadPromise = (async () => {
      const loaded = await store.load(scopeId);
      const spec = buildAgentFor(scopeId);
      let reset = false;
      const storedFp = loaded?.session?.policyFingerprint ?? null;
      if (loaded && storedFp && storedFp !== spec.fingerprint) {
        reset = true;
        emit(EVENT_TYPES.SESSION_RESET, { scopeId, reason: "policyFingerprint" });
      }
      const entry = makeEntry(scopeId, loaded, { reset, spec });
      scopes.set(scopeId, entry);
      if (reset) {
        // persist clean state so incompatible old state is not reused
        await persist(scopeId, entry);
      }
      return entry;
    })().finally(() => {
      // Éxito o fallo: la próxima llamada debe volver a intentar la carga.
      pendingLoads.delete(scopeId);
    });
    pendingLoads.set(scopeId, loadPromise);
    return loadPromise;
  }

  async function persist(scopeId, entry, { envelope = null } = {}) {
    // Un turno en vuelo puede terminar después de deleteScope(): la entrada está
    // capturada en su closure. Sin este guard el estado borrado reaparecía en el
    // store al terminar el turno ("bórrame los datos" durante una generación).
    if (entry.deleted) return;
    const state = entry.session.exportState();
    state.session.policyFingerprint = entry.fingerprint;
    state.session.recentMessageIds = entry.recentIds.slice(-entry.recentIdsMax);
    state.updatedAt = new Date().toISOString();
    try {
      await store.save(scopeId, state);
    } catch (error) {
      // STATE_CONFLICT: otro escritor guardó este scope mientras el turno corría.
      // El turno SÍ se completó (la respuesta es buena); lo que no se puede es
      // escribir encima del otro sin avisar. Se marca en el envelope y se emite
      // el evento: el host decide (recargar el scope, reintentar o aislar).
      if (error instanceof AgentKitError && error.code === "STATE_CONFLICT") {
        if (envelope) {
          // El scopeId viaja en details: un bot multi-conversación recibe el
          // warning del envelope y necesita saber a qué chat afecta sin
          // mantener mapas paralelos (informe del bot ollama-bot, punto 2).
          addWarning(envelope, "STATE_CONFLICT",
            "another writer saved this scope while the turn was running: this turn's state was NOT persisted",
            { scopeId });
        }
        emit("warning", { code: "STATE_CONFLICT", scopeId, message: error.message });
        entry.updatedAt = Date.now();
        return;
      }
      throw error;
    }
    entry.updatedAt = Date.now();
  }

  async function evict(scopeId, reason) {
    const entry = scopes.get(scopeId);
    if (!entry) return;
    if (entry.depth > 0) return; // never evict active scope
    scopes.delete(scopeId);
    let state = null;
    try { state = entry.session.exportState(); } catch { /* ignore */ }
    if (typeof hooks.onEvict === "function") {
      try { await hooks.onEvict({ scopeId, state, reason }); } catch { /* hook errors ignored */ }
    }
    emit(EVENT_TYPES.SESSION_EVICTED, { scopeId, reason });
    if (life.retention === "none") {
      try { await store.delete(scopeId); } catch { /* ignore */ }
    }
  }

  /**
   * Barrido de TTL + LRU. En modo `"lazy"` corre al inicio de cada turno; en modo
   * `"timer"` además se reprograma cada minuto. La evicción es la misma en ambos
   * casos, así que se escribe una sola vez.
   */
  async function sweep() {
    const mode = life.sweep;
    if (mode !== "lazy" && mode !== "timer") return; // modo desconocido: no se barre

    const now = Date.now();
    if (Number.isFinite(life.idleTtlMs) && life.idleTtlMs > 0) {
      for (const [scopeId, entry] of scopes) {
        if (entry.depth > 0) continue;
        if (now - entry.updatedAt > life.idleTtlMs) {
          await evict(scopeId, "ttl");
        }
      }
    }
    if (Number.isFinite(life.maxSessions) && life.maxSessions > 0) {
      while (scopes.size > life.maxSessions) {
        let oldestId = null;
        let oldestAt = Infinity;
        for (const [scopeId, entry] of scopes) {
          if (entry.depth > 0) continue;
          if (entry.updatedAt < oldestAt) { oldestAt = entry.updatedAt; oldestId = scopeId; }
        }
        if (!oldestId) break;
        await evict(oldestId, "lru");
      }
    }

    if (mode === "timer" && !sweepTimer) {
      // `unref()`: el intervalo no debe mantener vivo el proceso por sí solo.
      // Solo se crea si no existe: `sweep()` corre al inicio de cada turno y antes
      // se recreaba el intervalo en cada mensaje (clearInterval + setInterval por
      // mensaje, y el barrido periódico nunca llegaba a dispararse solo).
      sweepTimer = setInterval(sweep, 60_000 /* 1 min */).unref();
    }
  }

  function rememberEnvelope(entry, messageId, envelope) {
    if (!messageId) return;
    pushBounded(entry.recentIds, messageId, entry.recentIdsMax);
    entry.recentEnvelopes.set(messageId, envelope);
    while (entry.recentEnvelopes.size > RECENT_ENVELOPES_MAX) {
      const oldest = entry.recentEnvelopes.keys().next().value;
      entry.recentEnvelopes.delete(oldest);
    }
  }

  function duplicateResult(entry, scopeId, messageId) {
    const cached = entry.recentEnvelopes.get(messageId);
    if (cached) return { envelope: cached, deduped: true, replayable: true, scopeId };

    // Sin envelope guardado (reinicio, o id más antiguo que el ring de 8):
    // NO es un fallo. Es "no hay nada nuevo que entregar"; el adaptador no-op.
    const envelope = createEnvelope({
      status: STATUS.CANCELLED, // "no se ejecutó trabajo; no hay respuesta nueva"
      scopeId,
      messageId: generateId("assistant"),
      inReplyTo: messageId,
    });
    addWarning(envelope, "DUPLICATE_SUPPRESSED",
      "messageId was already processed; no new work was performed");
    return { envelope, deduped: true, replayable: false, scopeId };
  }

  async function runSend(scopeId, input) {
    if (closed) throw new AgentKitError("INPUT_INVALID", "runtime is closed");
    await sweep();
    const entry = await getEntry(scopeId);
    entry.updatedAt = Date.now();
    const messageId = normalizeMessageId(input.messageId ?? null);

    if (messageId && entry.recentIds.includes(messageId)) {
      return duplicateResult(entry, scopeId, messageId);
    }

    await acquireGlobal();
    let envelope;
    try {
      // Dentro del try a propósito: al cerrar, el slot heredado se libera en el
      // `finally` y despierta al siguiente waiter. Antes se lanzaba fuera y el
      // slot se perdía: los demás `send()` en cola quedaban colgados para siempre.
      if (closed) throw new AgentKitError("INPUT_INVALID", "runtime is closed");
      // Re-check dedupe after waiting in queue/semaphore.
      if (messageId && entry.recentIds.includes(messageId)) {
        return duplicateResult(entry, scopeId, messageId);
      }
      envelope = await entry.session.send({
        messageId: messageId ?? undefined,
        text: input.text,
        attachments: input.attachments,
        quoted: input.quoted,
        signal: input.signal,
        // Sin esto la sesión no puede reanudar una pregunta de `ask_user`: el
        // campo se quedaba en el camino y toda respuesta acababa en
        // QUESTION_EXPIRED, con el clarificador inutilizable desde el runtime.
        replyToMessageId: input.replyToMessageId ?? undefined,
        // H1 del bot: obligar una tool (p. ej. web_search) en las primeras
        // rondas del turno; la sesión valida el nombre contra el registro.
        // Issue #25: requireTools (array) exige varias tools EN SECUENCIA.
        requireTool: input.requireTool ?? undefined,
        requireTools: input.requireTools ?? undefined,
        requireToolRounds: input.requireToolRounds ?? undefined,
        // D-15/D-16: andamiaje efímero del host y validación pre-commit.
        hostPrefix: input.hostPrefix ?? undefined,
        confirm: input.confirm ?? undefined,
        // Issue #14: presupuesto por turno.
        timeoutMs: input.timeoutMs ?? undefined,
        // Issue #11: detección opt-in de intención de búsqueda.
        searchIntent: input.searchIntent ?? undefined,
        searchIntentTool: input.searchIntentTool ?? undefined,
        // Issue #13: subset de tools por turno.
        tools: input.tools ?? undefined,
        // Issue #19: knob de idioma por turno.
        language: input.language ?? undefined,
        // Issue #27: nota de aislamiento de adjuntos por turno (opt-in).
        attachmentIsolation: input.attachmentIsolation ?? undefined,
        // Issue #30: hilo opaco (base compartida + overlay por hilo).
        threadId: input.threadId ?? undefined,
        // Issue #23: intenciones genéricas → tool (opt-in).
        intents: input.intents ?? undefined,
        // Issue #31: respuestas estructuradas a un formulario pendiente.
        answers: input.answers ?? undefined,
      });
      rememberEnvelope(entry, messageId, envelope);
    } finally {
      releaseGlobal();
    }
    // El persist ocurre FUERA del slot global: el I/O lento no bloquea la
    // generación de otros scopes. El tail de este scope sí sigue esperando.
    await persist(scopeId, entry, { envelope });
    return { envelope, deduped: false, replayable: true, scopeId };
  }

  // K3/K7: límites efectivos del runtime (read-only) para preflight del host.
  const runtimeLimits = resolveLimits(limits ?? {});

  return {
    limits() {
      return { ...runtimeLimits, artifacts: { ...runtimeLimits.artifacts } };
    },

    async send(input = {}) {
      const scopeId = assertScopeId(input.scopeId);
      // Fallo rápido: un runtime cerrado no debe encolar nada (antes un send()
      // posterior al close() esperaba al semáforo y quedaba colgado).
      if (closed) throw new AgentKitError("INPUT_INVALID", "runtime is closed");
      const entry = await getEntry(scopeId);
      const messageId = normalizeMessageId(input.messageId ?? null);

      // Fast-path dedupe before queueing.
      if (messageId && entry.recentIds.includes(messageId)) {
        return duplicateResult(entry, scopeId, messageId);
      }

      if (entry.depth >= q.maxDepthPerScope) {
        throw new AgentKitError("SESSION_BUSY", `scope "${scopeId}" queue is full (${q.maxDepthPerScope})`, {
          details: { scopeId, maxDepthPerScope: q.maxDepthPerScope, retryAfterMs: 1000 },
        });
      }

      // 1.23.1 (R3): el contador se incrementa ANTES del await de onTurnStart.
      // Antes el check de profundidad y el incremento estaban separados por el
      // await del hook: dos envíos concurrentes pasaban ambos el check (depth
      // aún sin incrementar) y excedían maxDepthPerScope. Si el hook rechaza
      // (o lanza), el incremento se revierte.
      const queueDepth = entry.depth;
      entry.depth += 1;
      try {
        // onTurnStart puede rechazar el turno antes de encolarlo (rate limit por
        // actor). Se llama exactamente una vez por mensaje y solo aquí.
        if (typeof hooks.onTurnStart === "function") {
          const decision = await Promise.resolve()
            .then(() => hooks.onTurnStart({ scopeId, actorId: input.actorId ?? null, messageId, queueDepth }))
            .catch(() => undefined);
          if (decision === false) {
            throw new AgentKitError("RATE_LIMITED", `turn rejected by onTurnStart for scope "${scopeId}"`, {
              details: { scopeId },
            });
          }
        }
      } catch (error) {
        entry.depth = Math.max(0, entry.depth - 1);
        throw error;
      }

      const queued = entry.depth > 1;
      if (queued) emit(EVENT_TYPES.SESSION_QUEUED, { scopeId, messageId, queueDepth: entry.depth - 1 });
      const job = entry.tail.then(
        () => runSend(scopeId, input),
        () => runSend(scopeId, input),
      );
      entry.tail = job.catch(() => {});
      try {
        return await job;
      } finally {
        entry.depth = Math.max(0, entry.depth - 1);
      }
    },

    async getSession(scopeId) {
      assertScopeId(scopeId);
      const entry = await getEntry(scopeId);
      return entry.session;
    },

    /**
     * Issue #30: cierra un hilo del scope — pliega su resumen en el de la base
     * y descarta sus mensajes crudos (reclaim). El threadId es opaco (lo mapea
     * el host: message_thread_id ?? raíz-de-la-cadena ?? principal). Lanza
     * INPUT_INVALID si el hilo no existe en la sesión del scope.
     */
    async threadClose(scopeId, threadId) {
      assertScopeId(scopeId);
      const entry = await getEntry(scopeId);
      const result = entry.session.threadClose(threadId);
      // Como switchModel: el cambio (hilo plegado en la base + crudos liberados)
      // se persiste en el acto, no en el próximo send — un close seguido de
      // eviction debe dejar el state ya reclaimado en el store.
      await persist(scopeId, entry);
      return result;
    },

    async deleteScope(scopeId) {
      assertScopeId(scopeId);
      const entry = scopes.get(scopeId);
      // Marca la entrada: si hay un turno en vuelo, su persist() posterior se salta.
      if (entry) entry.deleted = true;
      scopes.delete(scopeId);
      pendingLoads.delete(scopeId);
      if (entry && typeof hooks.onEvict === "function") {
        let state = null;
        try { state = entry.session.exportState(); } catch {}
        try { await hooks.onEvict({ scopeId, state, reason: "delete" }); } catch {}
      }
      await store.delete(scopeId);
    },

    /**
     * Issue #15 K-D: cambio de modelo por scope. El provider lleva el modelo y
     * su capacidad de visión, así que cambiarlo exige una instancia nueva: el
     * host la aporta (`provider` en las opciones, instancia o config) o la
     * fábrica `createProvider({ model })` de createRuntime se la construye.
     *
     * - `keepHistory: true` (default): la conversación sigue viva. El provider
     *   se intercambia en la sesión (D-05: re-detección de capacidades y
     *   compactación si el contexto nuevo encoge), el scope queda con override
     *   de provider —sobrevive a eviction+recarga— y se persiste el fingerprint
     *   nuevo para que la recarga no dispare SESSION_RESET.
     * - `keepHistory: false`: el scope se borra (memoria + store) y la próxima
     *   sesión de ese scope arranca limpia con el provider nuevo.
     * - `limits` (issue #22): re-ajusta el presupuesto del scope en el mismo
     *   paso —el timeout/maxToolRounds del modelo viejo no le sirven al nuevo.
     *   Se valida antes de cualquier efecto y se FUSIONA sobre los vigentes
     *   (las claves no pasadas conservan su valor); un `timeoutMs` solo arrastra
     *   `providerTimeoutMs` (regla de `suggestLimits`). El override sobrevive a
     *   eviction+recarga igual que el provider. Sin `limits`, la sesión conserva
     *   el presupuesto con el que se creó (decisión explícita del host: ver
     *   docs/ADAPTADORES.md «Cambio de modelo y límites del scope»).
     *
     * Lanza PROVIDER_BUSY si hay un turno en vuelo y CONTEXT_OVERFLOW si el
     * historial no cabe en la ventana del provider nuevo ni tras compactar.
     */
    async switchModel(scopeId, { model = undefined, keepHistory = true, provider = undefined, limits = undefined } = {}) {
      assertScopeId(scopeId);
      if (closed) throw new AgentKitError("INPUT_INVALID", "runtime is closed");
      if (typeof keepHistory !== "boolean") {
        throw new AgentKitError("INPUT_INVALID", "keepHistory must be a boolean");
      }
      if (model !== undefined && (typeof model !== "string" || model.length === 0)) {
        throw new AgentKitError("INPUT_INVALID", "model must be a non-empty string when provided");
      }
      // Issue #22: validar los límites ANTES de cualquier efecto (resolveLimits
      // lanza TypeError en valores inválidos). Se guardan crudos: el merge con
      // los vigentes lo hace session.setLimits — resolverlos aquí rellenaría
      // las claves no pasadas con los defaults y pisaría el presupuesto actual.
      let limitsOverrides = null;
      if (limits !== undefined && limits !== null) {
        resolveLimits(limits);
        limitsOverrides = limits;
      }
      // Resolver el provider nuevo: instancia/config explícita > fábrica.
      let next = null;
      if (provider !== undefined && provider !== null) {
        try {
          next = resolveProviderInstance(provider);
        } catch (error) {
          throw new AgentKitError("INPUT_INVALID", `switchModel: ${error.message}`);
        }
      } else if (typeof createProvider === "function") {
        if (model === undefined) {
          throw new AgentKitError("INPUT_INVALID", "switchModel requires `model` (the createProvider factory builds the provider from it)");
        }
        next = await createProvider({ model, scopeId });
        if (!next || typeof next.chat !== "function" || typeof next.capabilities !== "function") {
          throw new AgentKitError("INPUT_INVALID", "createProvider must return a provider instance (chat + capabilities)");
        }
      } else {
        throw new AgentKitError("INPUT_INVALID", "switchModel needs a provider: pass { provider } (instance or config) or configure createProvider at createRuntime");
      }
      if (typeof next.model !== "string" || next.model.length === 0) {
        throw new AgentKitError("INPUT_INVALID", "provider must declare a model");
      }
      if (model !== undefined && next.model !== model) {
        throw new AgentKitError("INPUT_INVALID", `provider resolved to model "${next.model}", expected "${model}"`);
      }

      if (!keepHistory) {
        // Si hay una carga en curso, esperar a que termine antes de borrar:
        // si no, su `scopes.set` posterior resucitaría la entrada vieja.
        const pending = pendingLoads.get(scopeId);
        if (pending) { try { await pending; } catch { /* el propio flujo la gestiona */ } }
        const entry = scopes.get(scopeId);
        if (entry) {
          entry.deleted = true; // si hay turno en vuelo, su persist() se salta
          scopes.delete(scopeId);
          if (typeof hooks.onEvict === "function") {
            try { await hooks.onEvict({ scopeId, state: null, reason: "switchModel" }); } catch { /* hook errors ignored */ }
          }
        }
        try { await store.delete(scopeId); } catch { /* ignore */ }
        scopeProviders.set(scopeId, next);
        // Issue #22: la próxima sesión de este scope nace con el presupuesto
        // fusión (base del runtime + overrides), no con los crudos. OJO: la
        // base es `runtimeLimits`, no el parámetro `limits` —dentro de
        // switchModel ese nombre lo sombra la opción del mismo nombre.
        if (limitsOverrides) scopeLimits.set(scopeId, mergeLimits(runtimeLimits, limitsOverrides));
        emit(EVENT_TYPES.SESSION_RESET, { scopeId, reason: "switchModel" });
        return { scopeId, model: next.model, keepHistory: false };
      }

      // keepHistory: cargar con el provider ACTUAL (el fingerprint guardado
      // debe coincidir para no perder el estado) e intercambiar in situ.
      const entry = scopes.get(scopeId) ?? await getEntry(scopeId);
      await entry.session.setProvider(next); // PROVIDER_BUSY / CONTEXT_OVERFLOW se propagan
      // Issue #22: el presupuesto del scope pasa al modelo nuevo en el mismo
      // paso (sin esto, la sesión conserva el timeout del modelo anterior —
      // TURN_TIMEOUT a los 360 s con 900 s previstos en la evidencia del issue).
      if (limitsOverrides) {
        entry.session.setLimits(limitsOverrides);
        // Se persisten los límites EFECTIVOS (fusionados y resueltos), no los
        // overrides crudos: una recarga posterior reconstruye el agent con
        // estos y reproduce exactamente el presupuesto vivo (las claves no
        // pasadas no vuelven a los defaults).
        scopeLimits.set(scopeId, entry.session.limits);
      }
      scopeProviders.set(scopeId, next);
      entry.fingerprint = entry.built.refingerprint(next);
      await persist(scopeId, entry);
      let capabilities = null;
      try { capabilities = next.capabilities(); } catch { /* best effort */ }
      return { scopeId, model: next.model, keepHistory: true, capabilities };
    },

    async sweepNow() {
      await sweep();
    },

    async close({ timeoutMs = 5_000 } = {}) {
    // T12: si hay un intervalo de sweep activo, detenerlo. `setInterval().unref()`
    // devuelve un objeto Timeout, no un número: el guard `typeof === "number"`
    // nunca se cumplía y el intervalo sobrevivía al close().
    if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = undefined; }
    closed = true;
    // Despierta a todo el que espera el semáforo: cada uno verá `closed`, lanzará
    // INPUT_INVALID y devolverá el slot al siguiente, así la cola se drena entera.
    while (waiters.length > 0) waiters.shift()();
    const tails = [...scopes.values()].map((e) => e.tail.catch(() => {}));
    await Promise.race([Promise.all(tails), new Promise((r) => setTimeout(r, timeoutMs))]);
    if (life.retention !== "none") {
      for (const [scopeId, entry] of scopes) { try { await persist(scopeId, entry); } catch {} }
    }
    scopes.clear();
  },

    async stats() {
      return {
        scopes: scopes.size,
        active,
        waiting: waiters.length,
      };
    },

    __debug: {
      scopes: () => scopes,
      pendingLoads: () => pendingLoads,
    },
  };
}
