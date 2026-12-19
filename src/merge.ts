export interface Stamp {
  lamport: number;
  device: string;
}

/**
 * The one conflict rule: last-writer-wins per field, ordered by
 * (lamport, device id). Returns true if `incoming` should replace `current`.
 *
 * It is commutative, associative and idempotent, so every replica that has seen
 * the same set of ops ends in the same state regardless of delivery order.
 *
 * ─── HARD PROBLEM (stub) ────────────────────────────────────────────────────
 * Convergence is the easy half. LWW converges by throwing away concurrent
 * intent: two agents who each sell 3 units offline both write "stock = 7" and
 * one sale vanishes. The harness measures this as "stock drift".
 *
 * A real solution needs:
 *  - per-field merge semantics: operation-based counters for quantities,
 *    add/remove sets for collections, registers only where overwrite really is
 *    the intent, and tombstones for deletes;
 *  - causal metadata (vector clocks or dotted version vectors) so a replica can
 *    tell "concurrent" from "later" and surface true conflicts instead of
 *    silently picking one;
 *  - invariants that survive partition (stock >= 0, credit limits). Merging
 *    alone cannot guarantee them; they need escrow/reservations handed to a
 *    device before it goes offline, or compensation after the fact;
 *  - all of that within a per-sync byte budget on 2G.
 * ────────────────────────────────────────────────────────────────────────────
 */
export function incomingWins(current: Stamp | undefined, incoming: Stamp): boolean {
  if (!current) return true;
  if (incoming.lamport !== current.lamport) return incoming.lamport > current.lamport;
  return incoming.device > current.device;
}
