# M1 Typed Merge Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace last-writer-wins with op-based CRDTs (counter, multi-value register, add-wins set), surface conflicts, and pass the five-check bar in [the M1 spec](../specs/2026-12-30-m1-typed-merge-design.md) at 20 devices, 50,000 edits and 30% drops in under 60 s.

**Architecture:** Pure merge modules in `src/crdt/` with no I/O. `Device` persists ops and canonical per-field state in SQLite and checks every remote batch for gaps, schema and causality. An independent oracle in the harness recomputes expected state from full version vectors and is compared field by field after heal.

**Tech Stack:** Node 22.14, TypeScript via `--experimental-strip-types`, `node:sqlite`, `node:test`. No runtime dependencies.

**How to read this plan.** It fixes task order, files, interfaces, test cases, commands and expected results. Code is given where the exact shape matters: types, comparators, SQL and the oracle's rule. Function bodies are written during the M1 session. Every task ends with a commit, and commit messages carry no attribution trailers. Task 1 ends with `npm test` green. Tasks 2 to 6 change types that the harness still uses, so they run only the test files they touch (exact commands are given). `npm test` is green again from Task 7 onwards.

---

## File map

| File | Status | Responsibility |
| --- | --- | --- |
| `src/types.ts` | modify | `Value`, `Dot`, `Op` union, `VersionVector`, `FieldState`, `RawState` |
| `src/errors.ts` | create | `SchemaError`, `ProtocolError` |
| `src/schema.ts` | create | `FieldType`, `Schema`, `SHOP_SCHEMA`, `collectionOf`, `fieldType`, `validateOp` |
| `src/crdt/dot.ts` | create | `covers`, `compareDots`, `sameDot`, `sortDots` |
| `src/crdt/counter.ts` | create | counter state, apply, read |
| `src/crdt/mvreg.ts` | create | multi-value register state, apply, read, live dots |
| `src/crdt/orset.ts` | create | add-wins set state, apply add/remove, read, element dots |
| `src/device.ts` | rewrite | storage, typed API, `applyRemote` with checks, conflicts |
| `src/sync.ts` | modify | catch `ProtocolError`, report `rejected` |
| `src/merge.ts` | delete | LWW is gone |
| `src/oracle.ts` | create | expected state from the write log, comparison |
| `src/harness.ts` | modify | intent workload, write log, `targetEdits`, new summary |
| `src/bar.ts` | create | runs the bar, prints PASS/FAIL, sets exit code |
| `src/cli.ts` | modify | `--edits` flag |
| `package.json` | modify | `bar` script |
| `test/crdt/*.test.ts`, `test/device.test.ts`, `test/causality.test.ts`, `test/oracle.test.ts`, `test/properties.test.ts` | create | see tasks |
| `test/sync.test.ts`, `test/harness.test.ts`, `test/cli.test.ts` | modify | typed API, new summary, `--edits` |
| `test/merge.test.ts` | delete | |

---

### Task 1: Make today's engine fast enough before changing semantics

Separating speed from semantics means any later slowdown is caused by M1's metadata, not by today's hot spots. This is a behaviour-preserving refactor: the seed-42 summary must not change by a single byte.

**Files:**
- Modify: `src/device.ts`

- [ ] **Step 1: Record the baseline output**

```bash
S=$TMPDIR/duka-m1 && mkdir -p $S
npm run sim --silent > $S/before.txt
```

- [ ] **Step 2: Add a `vv` table, maintained in the same transaction as every op insert**

```sql
CREATE TABLE IF NOT EXISTS vv (
  device TEXT    PRIMARY KEY,
  seq    INTEGER NOT NULL
);
```

On insert: `INSERT INTO vv (device, seq) VALUES (?, ?) ON CONFLICT (device) DO UPDATE SET seq = excluded.seq`. `versionVector()` becomes `SELECT device, seq FROM vv`. `opsSince` iterates the `vv` rows instead of calling `versionVector()` a second time.

- [ ] **Step 3: Prepare every statement once**

Add private fields such as `#stmtInsertOp`, `#stmtUpsertVv`, `#stmtReadState`, `#stmtUpsertState`, `#stmtOpsFrom`, `#stmtGetMeta` and `#stmtSetMeta`. Prepare them in the constructor after `exec(SCHEMA)`. No `this.#db.prepare(` call may remain outside the constructor.

```bash
grep -n "prepare(" src/device.ts    # every hit is inside the constructor
```

- [ ] **Step 4: Check that behaviour is unchanged**

```bash
npm test                                         # 16 pass, 0 fail
npm run sim --silent > $S/after.txt && diff $S/before.txt $S/after.txt && echo IDENTICAL
```

Expected: `IDENTICAL`.

- [ ] **Step 5: Measure at bar scale**

```bash
/usr/bin/time -p npm run sim --silent -- --devices 20 --steps 71500 --drop 0.3 | tail -3
```

Expected: `real` well under 60 s (baseline 245 s), and the same `lost under LWW 4,988 units on 20/20 items` line as before. Write the time in the commit message. If it is still over 30 s, profile again before moving on:

```bash
node --experimental-strip-types --disable-warning=ExperimentalWarning --cpu-prof --cpu-prof-dir=$S/prof src/cli.ts --devices 20 --steps 20000 --drop 0.3 > /dev/null
```

- [ ] **Step 6: Commit**

```bash
git add src/device.ts
git commit -m "Keep version vectors in a table and prepare statements once

Bar-scale run (20 devices, ~50k edits, 30% drops) goes from 245 s to <N> s
with byte-identical output at seed 42."
```

---

### Task 2: Types, errors and schema

**Files:**
- Modify: `src/types.ts`
- Create: `src/errors.ts`, `src/schema.ts`
- Test: `test/schema.test.ts`

- [ ] **Step 1: Write the types**

`src/types.ts` keeps `Value` and `VersionVector` and adds:

```ts
export interface Dot {
  device: string;
  seq: number;
}

interface OpBase {
  device: string;
  seq: number;
  lamport: number;
  record: string;
  field: string;
}

export type Op =
  | (OpBase & { kind: 'adjust'; delta: number })
  | (OpBase & { kind: 'set'; value: Value; replaces: Dot[] })
  | (OpBase & { kind: 'add'; elem: string })
  | (OpBase & { kind: 'remove'; elem: string; removes: Dot[] });

export interface CounterState { value: number }
export interface RegisterEntry { dot: Dot; lamport: number; value: Value }
export interface RegisterState { live: RegisterEntry[] }
export interface SetState { elems: Record<string, Dot[]> }
export type FieldState = CounterState | RegisterState | SetState;

/** record -> field -> canonical CRDT state. */
export type RawState = Record<string, Record<string, FieldState>>;
```

Remove the old `Op` and `RecordState`. Leave the rest of the code broken for now: Task 4 fixes `device.ts`. Until then, `npm run typecheck` is expected to fail only in `device.ts`, `harness.ts`, `sync.ts`, `merge.ts` and their tests.

- [ ] **Step 2: Write the errors**

`src/errors.ts`:

```ts
export class SchemaError extends Error {
  override name = 'SchemaError';
}

export type ProtocolReason = 'gap' | 'schema' | 'causal gap' | 'malformed';

export class ProtocolError extends Error {
  override name = 'ProtocolError';
  readonly reason: ProtocolReason;

  constructor(reason: ProtocolReason, detail: string) {
    super(`${reason}: ${detail}`);
    this.reason = reason;
  }
}
```

- [ ] **Step 3: Write the failing schema tests**

`test/schema.test.ts` cases:
1. `collectionOf('item:007')` is `'item'`; `collectionOf('item-007')` throws `SchemaError` (no colon).
2. `fieldType(SHOP_SCHEMA, 'item:1', 'stock')` is `'counter'`; `'price'` is `'register'`; `'tags'` is `'set'`.
3. An unknown collection (`'shelf:1'`) or field (`'colour'`) throws `SchemaError`.
4. `validateOp(SHOP_SCHEMA, op)` returns `null` for a valid op of each kind, and a reason string for: `adjust` on `price`; `set` on `stock`; `delta: 0`; `delta: 1.5`; `delta: 2 ** 53`; `add` with `elem: ''`; `set` with a `replaces` entry missing `seq`.

Run: `node --experimental-strip-types --disable-warning=ExperimentalWarning --test test/schema.test.ts`. Expected: FAIL, cannot find module `../src/schema.ts`.

- [ ] **Step 4: Implement `src/schema.ts`**

```ts
export type FieldType = 'counter' | 'register' | 'set';
export type Schema = Record<string, Record<string, FieldType>>;

export const SHOP_SCHEMA: Schema = {
  item: { name: 'register', price: 'register', stock: 'counter', tags: 'set', archived: 'register' },
};

export function collectionOf(record: string): string;
export function fieldType(schema: Schema, record: string, field: string): FieldType;   // throws SchemaError
/** null when valid, otherwise a short reason. Never throws, so remote input can be checked safely. */
export function validateOp(schema: Schema, op: Op): string | null;
```

`validateOp` must accept untrusted input. Check field types at runtime (`typeof`, `Number.isSafeInteger`, `Array.isArray`), not just through TypeScript.

- [ ] **Step 5: Run the schema tests, then commit**

Expected: all schema tests pass. Typecheck fails only in the files listed in Step 1.

```bash
git add src/types.ts src/errors.ts src/schema.ts test/schema.test.ts
git commit -m "Add typed ops, schema and error types"
```

---

### Task 3: Pure CRDT modules

**Files:**
- Create: `src/crdt/dot.ts`, `src/crdt/counter.ts`, `src/crdt/mvreg.ts`, `src/crdt/orset.ts`
- Test: `test/crdt/dot.test.ts`, `test/crdt/counter.test.ts`, `test/crdt/mvreg.test.ts`, `test/crdt/orset.test.ts`

All functions are pure. They return new state objects and never mutate their input. States are canonical:

| Type | Canonical order |
| --- | --- |
| register `live` | lamport descending, then `dot.device` descending |
| any `Dot[]` | `device` ascending, then `seq` ascending |
| set `elems` keys | ascending (rebuild the object in sorted key order) |

- [ ] **Step 1: Interfaces**

```ts
// dot.ts
export function covers(vv: VersionVector, dot: Dot): boolean;           // dot.seq <= (vv[dot.device] ?? 0)
export function compareDots(a: Dot, b: Dot): number;
export function sameDot(a: Dot, b: Dot): boolean;
export function sortDots(dots: readonly Dot[]): Dot[];

// counter.ts
export function emptyCounter(): CounterState;                            // { value: 0 }
export function applyAdjust(s: CounterState, delta: number): CounterState;
export function readCounter(s: CounterState): number;

// mvreg.ts
export function emptyRegister(): RegisterState;
export function applySet(s: RegisterState, entry: RegisterEntry, replaces: readonly Dot[]): RegisterState;
export function readRegister(s: RegisterState): { value: Value; conflict: Value[] | null } | undefined;
export function liveDots(s: RegisterState): Dot[];

// orset.ts
export function emptySet(): SetState;
export function applyAdd(s: SetState, elem: string, dot: Dot): SetState;
export function applyRemove(s: SetState, elem: string, removes: readonly Dot[]): SetState;
export function readSet(s: SetState): string[];
export function elemDots(s: SetState, elem: string): Dot[];
```

- [ ] **Step 2: Write the failing tests**

`mvreg.test.ts` (the most important, written out in full):

```ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applySet, emptyRegister, liveDots, readRegister } from '../../src/crdt/mvreg.ts';

const e = (device: string, seq: number, lamport: number, value: number) => ({ dot: { device, seq }, lamport, value });

test('a write that replaces the live value leaves one value and no conflict', () => {
  let s = applySet(emptyRegister(), e('a', 1, 1, 100), []);
  s = applySet(s, e('b', 1, 2, 120), [{ device: 'a', seq: 1 }]);
  assert.deepEqual(readRegister(s), { value: 120, conflict: null });
});

test('concurrent writes both stay live, with a deterministic display value', () => {
  const base = applySet(emptyRegister(), e('a', 1, 1, 100), []);
  const x = e('a', 2, 2, 110);
  const y = e('b', 1, 2, 130);
  const s1 = applySet(applySet(base, x, [{ device: 'a', seq: 1 }]), y, [{ device: 'a', seq: 1 }]);
  const s2 = applySet(applySet(base, y, [{ device: 'a', seq: 1 }]), x, [{ device: 'a', seq: 1 }]);
  assert.deepEqual(s1, s2, 'order of application does not matter');
  assert.deepEqual(readRegister(s1), { value: 130, conflict: [130, 110] }); // equal lamport: device 'b' > 'a'
});

test('a write that replaces both concurrent values resolves the conflict', () => {
  let s = applySet(emptyRegister(), e('a', 1, 2, 110), []);
  s = applySet(s, e('b', 1, 2, 130), []);
  s = applySet(s, e('c', 1, 3, 125), liveDots(s));
  assert.deepEqual(readRegister(s), { value: 125, conflict: null });
});

test('replacing a dot that is not live is harmless', () => {
  const s = applySet(emptyRegister(), e('a', 1, 1, 100), [{ device: 'z', seq: 9 }]);
  assert.deepEqual(liveDots(s), [{ device: 'a', seq: 1 }]);
});

test('an empty register reads as undefined', () => {
  assert.equal(readRegister(emptyRegister()), undefined);
});
```

`counter.test.ts`: the sum of `[+5, -3, +10, -2]` applied in all 24 orders is always `10`; `readCounter(emptyCounter())` is `0`; the input state is not mutated.

`orset.test.ts`:
1. add then read gives `['promo']`;
2. a remove listing the add's dot gives `[]`;
3. **add wins:** add `(a,1)`; a remove that lists only `(a,1)`, applied together with a concurrent add `(b,1)` in both orders, leaves `['promo']` with dots `[(b,1)]`;
4. a remove of an absent element is a no-op;
5. keys come out sorted whatever the insertion order (`JSON.stringify` of two states built in different orders is equal).

`dot.test.ts`: `covers({a:3},{device:'a',seq:3})` is true, `seq:4` is false, an unknown device is false; `sortDots` orders by device then seq.

Run: `node --experimental-strip-types --disable-warning=ExperimentalWarning --test "test/crdt/*.test.ts"`. Expected: FAIL, modules not found.

- [ ] **Step 3: Implement the four modules to the interfaces above**

- [ ] **Step 4: Run the CRDT tests**

Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add src/crdt test/crdt
git commit -m "Add counter, multi-value register and add-wins set as pure modules"
```

---

### Task 4: Rewrite `Device` on typed ops

**Files:**
- Rewrite: `src/device.ts`
- Delete: `src/merge.ts`, `test/merge.test.ts`
- Create: `test/device.test.ts`
- Modify: `test/sync.test.ts`

- [ ] **Step 1: Storage**

```sql
CREATE TABLE IF NOT EXISTS ops (
  device  TEXT    NOT NULL,
  seq     INTEGER NOT NULL,
  lamport INTEGER NOT NULL,
  record  TEXT    NOT NULL,
  field   TEXT    NOT NULL,
  kind    TEXT    NOT NULL,
  payload TEXT    NOT NULL,      -- JSON: {delta} | {value, replaces} | {elem} | {elem, removes}
  PRIMARY KEY (device, seq)
);
CREATE TABLE IF NOT EXISTS state (
  record TEXT NOT NULL,
  field  TEXT NOT NULL,
  type   TEXT NOT NULL,
  state  TEXT NOT NULL,          -- canonical JSON of the CRDT state
  PRIMARY KEY (record, field)
);
-- vv and meta as in Task 1
```

Keep Task 1's prepared-once statements.

- [ ] **Step 2: Write the failing device tests**

`test/device.test.ts` cases:
1. `adjust('item:1','stock',5)` then `adjust(...,-2)` reads `3`. The returned ops have `kind: 'adjust'`, `seq` 1 and 2, `lamport` 1 and 2.
2. `set('item:1','price',100)` returns an op with `replaces: []`. A second `set` returns `replaces: [{device:'a',seq:1}]` and reads `{ value: 120, conflict: null }`.
3. `add('item:1','tags','promo')` reads `['promo']`. `remove` returns an op with `removes: [the add's dot]` and reads `[]`. A second `remove` returns `null` and writes nothing (`logLength` unchanged).
4. `adjust` on `price`, `set` on `stock`, `adjust(…, 0)`, an unknown field and record `'item-1'` each throw `SchemaError`, and `logLength()` stays the same.
5. Conflicts: fresh devices `a` and `b` set price offline, `a` to 110 and `b` to 130. Both ops have lamport 1, so `b` sorts first. They exchange ops in both directions. Both report `conflicts()` as `[{ record: 'item:1', field: 'price', values: [130, 110] }]`. `resolve('item:1','price',125)` on one device clears it there, and after another exchange `conflicts()` is `[]` on both.
6. Persistence: with a file database in `$TMPDIR`, write ops, `close()`, reopen with the same id and schema. `versionVector()`, `snapshot()` and the next op's `seq` and `lamport` continue correctly.
7. `snapshot()` of two devices holding the same ops, applied in different batch splits, gives equal `JSON.stringify` output.

- [ ] **Step 3: Implement**

Public API exactly as in the spec's "Device" section. Implementation notes:
- `read` dispatches on `fieldType`: counter gives `number`, register gives `{value, conflict} | undefined`, set gives `string[]` (`[]` when the field has never been written).
- `set` builds `replaces` from `liveDots` of the current state. `remove` builds `removes` from `elemDots`.
- `conflicts()` scans `state` rows where `type = 'register'` and the live list has more than one entry. Order by record, then field.
- `applyRemote` in this task: sort, skip duplicates, gap check, apply. Task 5 adds the schema and causality checks.

Delete `src/merge.ts` and `test/merge.test.ts`.

- [ ] **Step 4: Move `test/sync.test.ts` to the typed API**

Replace `write(r,f,v)` with `set('item:1', 'price', v)` or `adjust`, as each case needs. Invert the last test:

```ts
test('concurrent offline sales are both kept', () => {
  const a = new Device('a', SHOP_SCHEMA);
  const b = new Device('b', SHOP_SCHEMA);
  a.adjust('item:1', 'stock', 10);
  sync(b, a);
  a.adjust('item:1', 'stock', -3);
  b.adjust('item:1', 'stock', -3);
  sync(a, b);
  assert.equal(a.read('item:1', 'stock'), 4);
  assert.equal(b.read('item:1', 'stock'), 4);
});
```

The harness still references removed APIs, so in this task run only the files you touched:

```bash
node --experimental-strip-types --disable-warning=ExperimentalWarning --test test/device.test.ts test/sync.test.ts "test/crdt/*.test.ts" test/schema.test.ts
```

Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add -A src test
git commit -m "Rewrite Device on typed ops and remove last-writer-wins"
```

---

### Task 5: Schema and causality checks on every remote batch

**Files:**
- Modify: `src/device.ts` (`applyRemote`), `src/sync.ts`
- Create: `test/causality.test.ts`

- [ ] **Step 1: Write the failing tests**

`test/causality.test.ts` cases:
1. **Unseen dot.** `a` sets price (dot a1). `b` receives a1 and sets price, which produces op b1 with `replaces: [a1]`. Delivering `[b1]` alone to a fresh `c` throws `ProtocolError` with `reason === 'causal gap'`.
2. **Rollback is total.** Deliver to `c` a batch `[x, b1]`, where `x` is a valid op from a third device `d`. It throws, and `c.logLength()`, `c.versionVector()` and `c.snapshot()` all equal their values before the call.
3. **Same-batch reference is fine.** Delivering `[b1, a1]` in that order is accepted, because the batch is sorted by lamport before applying, so a1 goes first.
4. **Schema violation.** A hand-built op `{kind:'adjust', field:'price', ...}` throws with `reason === 'schema'`.
5. **Malformed.** An op with `kind: 'explode'` or `delta: '3'` throws with `reason === 'schema'` or `'malformed'` (pick one and assert it).
6. **Gap.** Keep the existing gap case, now asserting `reason === 'gap'`.
7. **`sync` reports instead of throwing.** Use a stub responder whose `opsSince` returns a batch with an unseen dot. `sync(...)` returns `completed: false` and `rejected` containing `'causal gap'`.

Expected: cases 1, 2, 4, 5 and 7 fail.

- [ ] **Step 2: Implement**

The `applyRemote` loop, in order: sort by `(lamport, device, seq)`, then for each op:
1. skip a duplicate;
2. gap check;
3. `validateOp`, throwing `ProtocolError('schema', reason)`;
4. check every dot in `replaces`/`removes` with `covers(vvInProgress, dot)`, throwing `ProtocolError('causal gap', ...)`;
5. insert, bump `vv`, apply, advance lamport.

Everything runs inside `#tx`, so any throw rolls back.

Sort comparator:

```ts
const causalOrder = (x: Op, y: Op) =>
  x.lamport - y.lamport || (x.device < y.device ? -1 : x.device > y.device ? 1 : 0) || x.seq - y.seq;
```

In `sync.ts`, add `rejected?: string` to `SyncResult`. Catch `ProtocolError` next to `LinkDropped`: set `result.rejected = err.message` and return `result`.

- [ ] **Step 3: Run the touched tests, then commit**

```bash
node --experimental-strip-types --disable-warning=ExperimentalWarning --test test/causality.test.ts test/device.test.ts test/sync.test.ts
git add src/device.ts src/sync.ts test/causality.test.ts
git commit -m "Reject remote batches with gaps, schema violations or unseen dots"
```

---

### Task 6: Independent oracle

**Files:**
- Create: `src/oracle.ts`, `test/oracle.test.ts`

The oracle must not import anything from `src/crdt/` or `src/device.ts`. It may import types and `src/schema.ts`.

- [ ] **Step 1: Interface**

```ts
export interface LoggedWrite {
  op: Op;
  /** The writer's full version vector just before this write. */
  seen: VersionVector;
}

/** Expected canonical state for every field ever written, in the same shape as Device.snapshot(). */
export function expectedState(log: readonly LoggedWrite[], schema: Schema): RawState;

export interface Mismatch { device: string; record: string; field: string; expected: string; actual: string }
export function compare(deviceId: string, actual: RawState, expected: RawState): Mismatch[];
```

The rule, in one place:

```ts
// w2 has seen w1 iff w2's vector covers w1's dot. Written out here, not imported from crdt/dot.ts.
const hasSeen = (w2: LoggedWrite, w1: LoggedWrite) => w1.op.seq <= (w2.seen[w1.op.device] ?? 0);
```

- **Counter:** `{ value: Σ delta }`.
- **Register:** live = `set` writes on the field that no other `set` on the same field `hasSeen`. Each live write becomes `{ dot, lamport, value }`, sorted by lamport descending, then device descending.
- **Set:** for each element, live dots = `add`s of that element that no `remove` of the same element `hasSeen`. Drop elements with no live dots, sort dots and keys.

`compare` serialises each `(record, field)` with `JSON.stringify` and reports every difference, including fields present on only one side.

- [ ] **Step 2: Write the failing tests**

`test/oracle.test.ts`, using hand-built `LoggedWrite`s with no `Device`:
1. Sequential: `set` a1 (`seen {}`), then `set` b1 (`seen {a:1}`). The register is live with b1 only.
2. Concurrent: a1 and b1, both `seen {}`. Both live, with b first on equal lamport.
3. Add-wins: `add` a1, `add` b1, `remove` c1 with `seen {a:1}`. The element is live with `[b1]` only.
4. Remove that saw everything: `remove` with `seen {a:1, b:1}`. The element is absent.
5. Counter: three adjusts sum correctly.
6. `compare` reports a mismatch for a changed lamport and for a field missing on one side, and `[]` for identical states.

- [ ] **Step 3: Implement, run, commit**

```bash
node --experimental-strip-types --disable-warning=ExperimentalWarning --test test/oracle.test.ts
git add src/oracle.ts test/oracle.test.ts
git commit -m "Add an oracle that recomputes expected state from full version vectors"
```

---

### Task 7: Harness: intent workload, write log, oracle check

**Files:**
- Modify: `src/harness.ts`, `src/cli.ts`, `test/harness.test.ts`, `test/cli.test.ts`

- [ ] **Step 1: Write the failing tests**

Rewrite `test/harness.test.ts`:
1. The same seed replays identically (as today, with `steps: 400`).
2. Different seeds give different `wire` results (as today).
3. Seeds 1 to 5, `steps: 600`, `dropChance: 0.3`: `converged`, `stock.driftUnits === 0`, `oracle.mismatches === 0`, `syncs.rejected === 0`, and drops and disconnects both exercised.
4. Wire accounting is internally consistent (as today).
5. `targetEdits: 500` gives a run where the summary's total edits is exactly 500.
6. Conflicts are exercised: across seeds 1 to 5, the sum of `conflicts.resolvedByWrite` is above 0.
7. Keep the existing "invalid options are rejected" and "boundary options are accepted" tests, and add `{ targetEdits: 0 }`, `{ targetEdits: 1.5 }` and `{ targetEdits: Number.NaN }` to the rejected list.

In `test/cli.test.ts`, add `['--edits', 'abc']` to the invalid-flag cases, and a case where `--edits 300` exits 0 and reports 300 local edits.

- [ ] **Step 2: Implement**

- Item ids become `item:001`, and every `Device` is built with `SHOP_SCHEMA`.
- Wrap each device write in a helper that logs `{ op, seen }` to the write log. `seen` is `device.versionVector()` taken just before the write.
- Workload per the spec's table. For a price change, before writing, note whether the device's register currently has more than one live value. If it does, count `conflicts.resolvedByWrite++`.
- `targetEdits?: number` in `SimOptions`. When set, loop `while (edits < targetEdits)`; otherwise loop over `steps` as today. `validateOptions` rejects a `targetEdits` that is set but is not an integer of at least 1.
- After heal: `expected = expectedState(log, SHOP_SCHEMA)`, then `compare` for every device, summing `oracle.mismatches`. Count `conflicts.openAfterHeal` from the hub's `conflicts().length`. Sum `syncs.rejected` from `SyncResult.rejected`.
- The summary's stock block becomes `{ intended, converged, driftUnits, itemsWithDrift }`.
- Update `formatSummary`: remove the LWW line and add the spec's new lines. Keep the wire block.
- `cli.ts`: add `--edits <n>`, mapped to `targetEdits`.

- [ ] **Step 3: Run everything**

```bash
npm test
npm run sim
```

Expected: every test passes, and the sim shows `stock drift 0 units on 0/20 items`, `oracle mismatches 0` and `protocol rejections 0`.

- [ ] **Step 4: Commit**

```bash
git add src/harness.ts src/cli.ts test/harness.test.ts test/cli.test.ts
git commit -m "Drive the harness with intent ops and check every replica against the oracle"
```

---

### Task 8: Property tests over random causal orders

**Files:**
- Create: `test/properties.test.ts`

- [ ] **Step 1: Write the tests**

Helper `history(seed)`:
- 4 devices with `SHOP_SCHEMA` and 3 items;
- 300 random steps, each an edit (the same mix as the harness) or a full pairwise sync on a clean `Link`;
- then heal;
- return `{ ops: every op with its seen vector, final: hub.snapshot() }`.

Helper `randomCausalOrder(ops, rng)`: repeatedly pick uniformly among ops whose dependencies are all already chosen. An op's dependencies are every `(device, s)` with `s <= seen[device]`, plus its own device's previous seq.

Tests, each over seeds 1 to 10:
1. **Order independence.** For 5 random causal orders, cut each into random batch sizes from 1 to 40 and `applyRemote` into a fresh device. Every snapshot equals `final`.
2. **Re-delivery.** During one replay, after each batch, re-deliver a random earlier batch. The final snapshot still equals `final`.
3. **Out of order is loud.** Find an op with a non-empty `replaces` or `removes`, and deliver it before the op its first referenced dot names (keeping per-device seq order valid). `applyRemote` throws `ProtocolError` with reason `'causal gap'`, or `'gap'` if the move broke per-device contiguity. Assert one of the two.

- [ ] **Step 2: Run, commit**

```bash
node --experimental-strip-types --disable-warning=ExperimentalWarning --test test/properties.test.ts
git add test/properties.test.ts
git commit -m "Add property tests over random causal delivery orders"
```

If a property fails, shrink by hand: lower the step count until it still fails, then print the op sequence. Fix the engine, not the test.

---

### Task 9: The bar

**Files:**
- Create: `src/bar.ts`
- Modify: `package.json`

- [ ] **Step 1: Implement `src/bar.ts`**

It runs `runSimulation({ seed: 42, devices: 20, dropChance: 0.3, targetEdits: 50_000 })`, timed with `performance.now()`, and prints:

```
M1 bar  seed=42  devices=20  edits=50,000  drop=0.3

PASS  converged after heal              yes
PASS  stock drift                       0 units on 0/20 items
PASS  oracle mismatches                 0
PASS  protocol rejections               0
PASS  wall time                         <t> s  (budget 60 s)

M3 baseline (not checked)
      bytes per delivered op            <n>
      largest completed sync            <n> bytes
```

It exits with `process.exitCode = 1` if any line is FAIL.

Add to `package.json` scripts:

```json
"bar": "node --experimental-strip-types --disable-warning=ExperimentalWarning src/bar.ts"
```

- [ ] **Step 2: Run the bar**

```bash
npm run bar; echo "exit $?"
```

Expected: five PASS lines and `exit 0`.

- [ ] **Step 3: If wall time fails, apply the spec's fallback**

Coalesce state writes within a batch. In `applyRemote`, keep a `Map<"record\u0000field", FieldState>` of states loaded and changed during the batch. Apply ops to the in-memory state, and write each changed state row once before commit. Re-run Task 8's properties and the bar. Do not change checks 1 to 4.

- [ ] **Step 4: Commit**

```bash
git add src/bar.ts package.json src/device.ts
git commit -m "Add the M1 bar runner"
```

---

### Task 10: Docs, review and close-out

**Files:**
- Modify: `README.md`

- [ ] **Step 1: Update the README**
- In "Where it stands", add a column with the M1 bar numbers next to the LWW ones.
- In the roadmap, mark M1 as done.
- In "What is here", add `src/crdt/`, `src/schema.ts`, `src/errors.ts`, `src/oracle.ts` and `src/bar.ts`, and remove `src/merge.ts`.
- Add `npm run bar` to "Run".

- [ ] **Step 2: Full verification**

```bash
npm test && npm run bar && npm run sim -- --seed 7 --devices 8 --steps 10000 --drop 0.3
```

Expected: tests green, bar exits 0, and the seed-7 run shows zero drift, zero mismatches and zero rejections.

- [ ] **Step 3: Code review**

Request a review of the whole M1 diff (`git diff <M1 start>..HEAD`) using superpowers:requesting-code-review. Fix or answer every finding, re-run Step 2, and commit the fixes.

- [ ] **Step 4: Commit and push**

```bash
git add README.md
git commit -m "Record M1 results in the README"
git push
```

---

## Self-review against the spec

| Spec section | Task |
| --- | --- |
| Bar checks 1 to 5 and the M3 baseline | 7, 9 |
| Schema, record ids, op validation | 2 |
| Counter, register, set rules and canonical states | 3 |
| Device API, storage, `vv` table, prepared statements | 1, 4 |
| Remote batch order, gap, schema and causality checks, rollback | 5 |
| `sync` reports `rejected` | 5 |
| Workload, bootstrap, `targetEdits`, summary lines | 7 |
| Oracle independence and dot-level comparison | 6, 7 |
| Test files listed in the spec | 2 to 8 |
| Performance fallback (coalesced state writes) | 9 |
| Delete `merge.ts` | 4 |
| Done means (tests, bar, README, review) | 10 |
