import { DatabaseSync } from 'node:sqlite';
import { incomingWins } from './merge.ts';
import type { Op, RecordState, Value, VersionVector } from './types.ts';

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS ops (
    device  TEXT    NOT NULL,
    seq     INTEGER NOT NULL,
    lamport INTEGER NOT NULL,
    record  TEXT    NOT NULL,
    field   TEXT    NOT NULL,
    value   TEXT    NOT NULL,
    PRIMARY KEY (device, seq)
  );
  CREATE TABLE IF NOT EXISTS state (
    record  TEXT    NOT NULL,
    field   TEXT    NOT NULL,
    value   TEXT    NOT NULL,
    lamport INTEGER NOT NULL,
    device  TEXT    NOT NULL,
    PRIMARY KEY (record, field)
  );
  CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value INTEGER NOT NULL
  );
  INSERT OR IGNORE INTO meta (key, value) VALUES ('seq', 0), ('lamport', 0);
`;

interface OpRow {
  device: string;
  seq: number;
  lamport: number;
  record: string;
  field: string;
  value: string;
}

/**
 * One simulated phone: its own SQLite database holding an append-only change
 * log (`ops`) and the materialised record state derived from it.
 */
export class Device {
  readonly id: string;
  readonly #db: DatabaseSync;

  constructor(id: string, path = ':memory:') {
    this.id = id;
    this.#db = new DatabaseSync(path);
    this.#db.exec(SCHEMA);
  }

  /** Local edit while offline or online: appends to this device's log and applies it. */
  write(record: string, field: string, value: Value): Op {
    return this.#tx(() => {
      const op: Op = {
        device: this.id,
        seq: this.#meta('seq') + 1,
        lamport: this.#meta('lamport') + 1,
        record,
        field,
        value,
      };
      this.#insertOp(op);
      this.#applyToState(op);
      this.#setMeta('seq', op.seq);
      this.#setMeta('lamport', op.lamport);
      return op;
    });
  }

  read(record: string, field: string): Value | undefined {
    const row = this.#db
      .prepare('SELECT value FROM state WHERE record = ? AND field = ?')
      .get(record, field) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as Value) : undefined;
  }

  versionVector(): VersionVector {
    const rows = this.#db
      .prepare('SELECT device, MAX(seq) AS seq FROM ops GROUP BY device')
      .all() as { device: string; seq: number }[];
    return Object.fromEntries(rows.map((r) => [r.device, r.seq]));
  }

  /** Every op this device holds that a peer with version vector `vv` lacks. */
  opsSince(vv: VersionVector): Op[] {
    const stmt = this.#db.prepare(
      'SELECT device, seq, lamport, record, field, value FROM ops WHERE device = ? AND seq > ? ORDER BY seq',
    );
    const out: Op[] = [];
    for (const device of Object.keys(this.versionVector()).sort()) {
      for (const row of stmt.all(device, vv[device] ?? 0) as unknown as OpRow[]) {
        out.push({ ...row, value: JSON.parse(row.value) as Value });
      }
    }
    return out;
  }

  /**
   * Apply ops received from a peer, atomically. Ops already held are skipped,
   * so a batch that is re-delivered after a dropped exchange is harmless.
   * Returns how many ops were new.
   */
  applyRemote(ops: readonly Op[]): number {
    const sorted = [...ops].sort((a, b) => (a.device === b.device ? a.seq - b.seq : a.device < b.device ? -1 : 1));
    return this.#tx(() => {
      const vv = this.versionVector();
      let lamport = this.#meta('lamport');
      let applied = 0;
      for (const op of sorted) {
        const have = vv[op.device] ?? 0;
        if (op.seq <= have) continue;
        if (op.seq !== have + 1) {
          throw new Error(`gap in log from ${op.device}: have ${have}, got ${op.seq}`);
        }
        this.#insertOp(op);
        this.#applyToState(op);
        vv[op.device] = op.seq;
        lamport = Math.max(lamport, op.lamport);
        applied++;
      }
      this.#setMeta('lamport', lamport);
      return applied;
    });
  }

  snapshot(): RecordState {
    const rows = this.#db
      .prepare('SELECT record, field, value FROM state ORDER BY record, field')
      .all() as { record: string; field: string; value: string }[];
    const out: RecordState = {};
    for (const r of rows) (out[r.record] ??= {})[r.field] = JSON.parse(r.value) as Value;
    return out;
  }

  /** Size of the change log. It only grows; nothing compacts it yet. */
  logLength(): number {
    return (this.#db.prepare('SELECT COUNT(*) AS n FROM ops').get() as { n: number }).n;
  }

  close(): void {
    this.#db.close();
  }

  #insertOp(op: Op): void {
    this.#db
      .prepare('INSERT INTO ops (device, seq, lamport, record, field, value) VALUES (?, ?, ?, ?, ?, ?)')
      .run(op.device, op.seq, op.lamport, op.record, op.field, JSON.stringify(op.value));
  }

  #applyToState(op: Op): void {
    const current = this.#db
      .prepare('SELECT lamport, device FROM state WHERE record = ? AND field = ?')
      .get(op.record, op.field) as { lamport: number; device: string } | undefined;
    if (!incomingWins(current, op)) return;
    this.#db
      .prepare(
        `INSERT INTO state (record, field, value, lamport, device) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (record, field) DO UPDATE SET value = excluded.value, lamport = excluded.lamport, device = excluded.device`,
      )
      .run(op.record, op.field, JSON.stringify(op.value), op.lamport, op.device);
  }

  #meta(key: string): number {
    return (this.#db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: number }).value;
  }

  #setMeta(key: string, value: number): void {
    this.#db.prepare('UPDATE meta SET value = ? WHERE key = ?').run(value, key);
  }

  #tx<T>(fn: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.#db.exec('COMMIT');
      return result;
    } catch (err) {
      this.#db.exec('ROLLBACK');
      throw err;
    }
  }
}
