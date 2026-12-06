/**
 * Opaque identifiers (paso 2, §2/§5): generated with a prefix + UUID, or
 * validated when host-supplied. IDs carry no authorization semantics — the
 * host owns user mapping and permissions (§11.1).
 */

import { randomUUID } from "node:crypto";

export function generateId(prefix = "id") {
  return `${prefix}-${randomUUID()}`;
}

/**
 * Validate a host-supplied opaque id: non-empty string, printable, bounded.
 * Throws INPUT_INVALID-shaped TypeError; callers wrap as needed.
 */
export function assertValidId(id, label = "id") {
  if (typeof id !== "string" || id.length === 0 || id.length > 256) {
    throw new TypeError(`${label} must be a non-empty string of at most 256 chars`);
  }
  if (/[\x00-\x1f\x7f]/.test(id)) {
    throw new TypeError(`${label} must not contain control characters`);
  }
  return id;
}

export const isValidId = (id) => {
  try {
    assertValidId(id);
    return true;
  } catch {
    return false;
  }
};
