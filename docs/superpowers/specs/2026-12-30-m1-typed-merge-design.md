# M1: Typed merge

Status: approved design, not yet implemented. Date: 2026-12-30.

## Goal

Replace last-writer-wins with merge rules that keep what each person meant, surface true conflicts instead of resolving them silently, and prove it at scale against an oracle that does not share the engine's logic.

## Bar

`npm run bar` runs seed 42 with 20 devices, a 30% per-message drop rate, and a workload that stops at 50,000 local edits. It prints one line per check and exits non-zero if any fails.

| # | Check | Today (LWW) |
| --- | --- | --- |
| 1 | Every replica's raw state is byte-identical after heal | pass |
| 2 | Zero stock drift: every item's converged stock equals initial stock plus every adjustment made | 4,988 units on 20/20 items |
| 3 | Zero oracle mismatches: every register and set on every device holds exactly the live dots the oracle expects | not measured |
| 4 | Zero protocol rejections during the run | not measured |
| 5 | Wall time under 60 s | 245 s |

Bytes per op and the largest message are reported but not checked. They are M3's starting point, and M1 is expected to make them somewhat worse because register and set ops now carry dots.

## Decisions already made

- **Op-based CRDTs on the existing log** (approach A). Every op keeps its `(device, seq)` dot. Version vectors, the three-message protocol and the SQLite change log stay. State-based delta CRDTs (approach B) and adopting Automerge or Yjs (approach C) were rejected: B is a near rewrite with heavier wire metadata, and C adds a runtime dependency and hides the work this project exists to do.
- **No deletes.** Items are retired with an `archived` register. Tombstones arrive with compaction in M4.
- **No recounts.** Setting a counter to an absolute value is not offered. What a physical recount means when other phones' sales have not synced yet is M2's question.
- **LWW is removed, not kept as a mode.** The README's "Where it stands" table records what it cost.

## Data model

### Records and schema

Record ids take the form `<collection>:<id>`, for example `item:007`. A schema declares the type of every field in every collection:

```ts
type FieldType = 'counter' | 'register' | 'set';
type Schema = Record<string, Record<string, FieldType>>;

const SHOP_SCHEMA: Schema = {
  item: { name: 'register', price: 'register', stock: 'counter', tags: 'set', archived: 'register' },
};
```

A device is constructed with a schema. Every local write and every remote op is checked against it.

### Ops

```ts
type Dot = { device: string; seq: number };

interface OpBase { device: string; seq: number; lamport: number; record: string; field: string }

type Op =
  | (OpBase & { kind: 'adjust'; delta: number })                     // counter
  | (OpBase & { kind: 'set'; value: Value; replaces: Dot[] })        // register
  | (OpBase & { kind: 'add'; elem: string })                         // set
  | (OpBase & { kind: 'remove'; elem: string; removes: Dot[] });     // set
```

An op's own dot is its `(device, seq)`. `replaces` and `removes` list the dots the writer saw and is superseding. They are the only causal metadata an op carries.

Valid ops: `adjust` only on a counter, with a non-zero safe integer `delta`; `set` only on a register; `add` and `remove` only on a set, with a non-empty `elem`.

## Merge rules

Each type is a pure module in `src/crdt/` with no SQLite and no I/O. Each exposes an empty state, an apply function, and a read function. States are canonical: lists are kept sorted, so two replicas holding the same state serialise it to the same bytes.

### Counter (`src/crdt/counter.ts`)

State is `{ value }`. `adjust` adds `delta`. Adjustments commute, and the log's dedupe by dot guarantees each is applied once, so no further metadata is needed.

### Multi-value register (`src/crdt/mvreg.ts`)

State is `{ live: { dot, lamport, value }[] }`, sorted by lamport descending, then device id descending.

- **Apply `set`:** remove every live entry whose dot is in `replaces`, then add the op's own entry.
- **Local write:** `replaces` is every dot currently live. So any local write also resolves whatever conflict the writer could see.
- **Read:** `{ value, conflict }`. `value` is the first live entry's value, so the display is deterministic. `conflict` lists every live value when there is more than one, otherwise `null`.

Under causal delivery an op is always applied before anything that replaces it, so a `set` never arrives already superseded.

### Add-wins set (`src/crdt/orset.ts`)

State is `{ elems: Record<string, Dot[]> }`, with keys and dot lists sorted.

- **Apply `add`:** append the op's dot to the element.
- **Apply `remove`:** drop the listed dots from the element, and drop the element when it has none left.
- **Local `add`:** always writes a new dot, even if the element is present, so it wins against a concurrent remove that could not have seen it.
- **Local `remove`:** lists the element's current dots. If the element is absent locally, it writes nothing and returns `null`.
- **Read:** the sorted element names.

## Device (`src/device.ts`)

### Public API

```ts
new Device(id, schema, path?)
adjust(record, field, delta): Op
set(record, field, value): Op
add(record, field, elem): Op
remove(record, field, elem): Op | null
read(record, field): number | { value, conflict } | string[] | undefined
conflicts(): { record, field, values }[]      // registers with more than one live value
resolve(record, field, value): Op              // a set; named for intent
versionVector(): VersionVector
opsSince(vv): Op[]
applyRemote(ops): number                       // throws ProtocolError, nothing applied
snapshot(): RawState                           // canonical raw CRDT state for every field
logLength(): number
close(): void
```

A write that breaks the schema, or an invalid `delta`, throws `SchemaError` before anything is written.

### Storage

| Table | Columns | Notes |
| --- | --- | --- |
| `ops` | `device, seq, lamport, record, field, kind, payload` | PK `(device, seq)`. `payload` is JSON holding the kind-specific fields |
| `state` | `record, field, type, state` | PK `(record, field)`. `state` is the canonical JSON of the CRDT state |
| `vv` | `device, seq` | PK `device`. Updated in the same transaction as each op insert, replacing today's `GROUP BY` over the whole log |
| `meta` | `key, value` | `seq` and `lamport`, as today |

Every SQL statement is prepared once, in the constructor, and kept on the instance.

### Applying a remote batch

1. Sort the batch by `(lamport, device, seq)`. Lamport clocks respect causality, so this is a valid causal order for any batch that is causally closed.
2. In one transaction, for each op:
   - skip it if `seq` is at or below the receiver's vector entry for that device (a duplicate);
   - if `seq` is not exactly the next one, throw `ProtocolError('gap')`;
   - check the op against the schema, or throw `ProtocolError('schema')`;
   - **check causality:** every dot in `replaces` or `removes` must already be held, counting ops applied earlier in the same batch, or throw `ProtocolError('causal gap')`;
   - insert the op, bump `vv`, apply it to `state`, and advance lamport to the maximum seen.
3. Any `ProtocolError` rolls back the whole batch.

**Why checking only referenced dots is enough for M1.** Counter ops commute, so their order never matters. Register and set ops depend only on the dots they name. So "every referenced dot is held" is exactly the precondition these three types need. Full causal delivery is still guaranteed today, because batches are causally closed and applied atomically. The check exists to turn a future ordering bug into a loud error instead of silent damage.

**Constraint inherited by M3.** Chunked transfer gives up whole-batch atomicity, so each chunk must be a causal prefix of what remains. The check above is what catches a chunker that gets this wrong.

## Sync (`src/sync.ts`)

The protocol and messages are unchanged, and the wire stays JSON. `SyncResult` gains `rejected?: string`. If the receiver throws `ProtocolError`, `sync` records the reason, marks the exchange incomplete, and returns instead of throwing. Errors other than `LinkDropped` and `ProtocolError` still propagate.

## Harness (`src/harness.ts`)

### Workload

The workload records intent rather than results. Proportions are unchanged from today.

| Share | Edit | Op |
| --- | --- | --- |
| 50% | Sale (70%: −1 to −3) or restock (30%: +1 to +10) | `adjust(item, 'stock', delta)` |
| 30% | Blind price change | `set(item, 'price', p)` |
| 20% | Toggle a tag from `damaged, reserved, promo, recount, ok` | `remove` if the device sees it, otherwise `add` |

Bootstrap is unchanged in shape. The hub creates each `item:NNN` with a `set` for `name` and `price` and an `adjust` from zero for its initial stock, then every phone pulls once. The oracle treats these like any other op.

`SimOptions` gains `targetEdits`. When it is set, the main loop runs until that many local edits have been made rather than for a fixed number of steps. Bootstrap writes do not count. `validateOptions` rejects a `targetEdits` that is set but is not an integer of at least 1, as it already rejects other bad options. The bar uses `targetEdits: 50_000`.

### Oracle (`src/oracle.ts`)

The oracle shares no code with `src/crdt/`. Every op the harness makes through the device API is logged together with the writer's **full version vector** just before the write. The oracle then computes the expected state from that log alone:

- **Stock:** initial stock plus the sum of every `adjust` on the item.
- **Register:** the live dots are the `set` writes on that field that no other `set` on the same field has seen. "Seen" means the later write's full vector covers the earlier write's dot.
- **Set:** for each element, the live dots are the `add`s that no `remove` of the same element has seen.

After heal, the harness compares every device's raw state with the oracle field by field, by dots rather than displayed values, and counts mismatches. Because the oracle works from full version vectors and the engine from dot lists, a mistake in one is unlikely to be mirrored in the other.

### Summary

The summary drops "lost under LWW" and adds these lines:

- stock drift (units and items);
- oracle mismatches;
- conflicts resolved by a later write (local `set`s that replaced more than one live value);
- conflicts still open after heal;
- protocol rejections.

Wire statistics stay.

## Bar runner (`src/bar.ts`, `npm run bar`)

It runs the bar configuration once, prints a PASS or FAIL line for each of the five checks with the measured value, prints bytes per op and the largest message as M3's baseline, and exits 1 if any check fails.

## Errors

| Error | Raised by | Meaning |
| --- | --- | --- |
| `SchemaError` | local writes | unknown collection or field, wrong op for the field's type, or an invalid `delta` or `elem` |
| `ProtocolError` | `applyRemote` | a gap in a device's sequence, a schema violation, a reference to a dot not held, or a malformed op. The batch is rolled back |
| `LinkDropped` | `Link` | unchanged |

## Tests

All tests use `node:test` and the existing seeded `Rng`, with no new dependencies.

| File | Covers |
| --- | --- |
| `test/crdt/counter.test.ts` | apply and read; order of application does not matter |
| `test/crdt/mvreg.test.ts` | sequential writes leave one value; concurrent writes leave both, plus a deterministic display; a write that replaces both resolves; canonical ordering |
| `test/crdt/orset.test.ts` | add, remove, concurrent add beats remove, removing an absent element is a no-op, canonical ordering |
| `test/device.test.ts` | the typed API; `SchemaError` cases; `conflicts()` and `resolve()`; the `vv` table, `meta` and state surviving close and reopen of a file database |
| `test/causality.test.ts` | an op that references an unseen dot raises `ProtocolError`; the rolled-back batch leaves state, log and vector untouched; `sync` reports the rejection |
| `test/oracle.test.ts` | hand-built histories with known answers: sequential vs concurrent sets, a remove that saw the add vs one that did not |
| `test/properties.test.ts` | seeded, several seeds. Build a random multi-device history; replay its ops into fresh devices in many random causal orders, cut into random-sized batches, and get identical snapshots that match the source replicas; re-deliver random batches with no effect; delivering an op before a dot it references raises `ProtocolError` |
| `test/sync.test.ts` | the existing cases moved to the typed API. The test documenting LWW's loss is inverted: concurrent offline sales are both kept |
| `test/harness.test.ts` | small runs over several seeds: converged, zero drift, zero mismatches, zero rejections; the same seed replays identically |

`src/merge.ts` and `test/merge.test.ts` are deleted.

## Performance

At bar scale today's engine spends 53% of its time in `versionVector()` and most of the rest re-preparing statements. The `vv` table and prepared statements are expected to bring the run well under 60 s. If they do not, the fallback is to coalesce state writes within a batch: apply all of a batch's ops for one `(record, field)` in memory and write the state row once. Only the time check may be renegotiated. Checks 1 to 4 are not negotiable.

## Out of scope

Wire encoding and chunking (M3), escrow and recounts (M2), deletes and compaction (M4), the UI (M5), phone-to-phone sync and the browser client (M6), schema evolution, partial replication and authentication.

## Done means

- `npm test` passes (typecheck and every test).
- `npm run bar` passes all five checks and exits 0.
- The README's "Where it stands" table and roadmap status show the M1 numbers.
- The change has had a code review, and the review's findings are fixed or answered.
