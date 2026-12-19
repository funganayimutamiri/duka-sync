export type Value = string | number | boolean | null;

/**
 * One field-level edit. `(device, seq)` identifies it globally and `seq` is
 * contiguous per device; `lamport` gives a total order used by the merge rule.
 */
export interface Op {
  device: string;
  seq: number;
  lamport: number;
  record: string;
  field: string;
  value: Value;
}

/** Highest contiguous `seq` this replica holds from each device. */
export type VersionVector = Record<string, number>;

/** Materialised view: record id -> field -> value. */
export type RecordState = Record<string, Record<string, Value>>;
