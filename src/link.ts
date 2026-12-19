import type { Rng } from './rng.ts';

/** Thrown when the link dies part-way through a message. */
export class LinkDropped extends Error {
  readonly bytesSent: number;

  constructor(bytesSent: number) {
    super(`link dropped after ${bytesSent} bytes`);
    this.bytesSent = bytesSent;
  }
}

/**
 * A simulated radio link. Each message either arrives whole or is cut at a
 * random byte offset, in which case the receiver gets nothing usable and the
 * bytes already sent are wasted. With no rng (or dropChance 0) it never drops.
 */
export class Link {
  readonly #rng: Rng | undefined;
  readonly #dropChance: number;

  constructor(rng?: Rng, dropChance = 0) {
    this.#rng = rng;
    this.#dropChance = dropChance;
  }

  transmit(bytes: Uint8Array): Uint8Array {
    if (this.#rng && this.#rng.chance(this.#dropChance)) {
      throw new LinkDropped(this.#rng.int(0, Math.max(0, bytes.length - 1)));
    }
    return bytes;
  }
}
