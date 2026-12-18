/**
 * Offline test helpers: a scripted fake provider implementing the provider
 * contract, and a tiny PNG generator (no dependencies). No network, no
 * models — per v2 §10 (integration offline level).
 */

import { mergeCapabilities } from "../src/providers/capabilities.js";

export function createFakeProvider({ script = [], capabilities = null, model = "fake-model" } = {}) {
  let step = 0;
  const calls = [];
  return {
    id: "fake",
    model,
    calls,
    capabilities() {
      // Host-style boolean declarations normalize like the real providers.
      return mergeCapabilities({ declared: null, detected: null, hostOverride: capabilities });
    },
    async chat({ messages, tools, signal, think }) {
      // think se registra (aditivo): los tests del router (#24) verifican que la
      // pasada de clasificación lo manda en false.
      calls.push({ messages: structuredClone(messages), tools: tools?.map((t) => t.name) ?? [], think });
      if (signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      const current = script[Math.min(step, script.length - 1)];
      step += 1;
      if (current instanceof Error) throw current;
      if (typeof current === "function") return current({ messages, tools });
      return {
        text: current.text ?? "",
        toolCalls: current.toolCalls ?? [],
        usage: current.usage ?? null,
      };
    },
  };
}

/** Minimal valid 1x1 PNG (deterministic bytes). */
export function tinyPng() {
  return Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489" +
      "0000000d4944415478da63fcffff3f030005fe02fea72d3f140000000049454e44ae426082",
    "hex",
  );
}

export function pngBytes(size = 64) {
  if (size <= tinyPng().byteLength) return tinyPng();
  const buffer = Buffer.alloc(size);
  tinyPng().copy(buffer, 0);
  return buffer;
}
