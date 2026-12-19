# offline-sync

## Problem

Field agents, shopkeepers and health workers edit shared records on phones that are offline for hours or days. They reconnect in any order, sometimes phone-to-phone and often over 2G links that drop mid-transfer. The system has to end up with one agreed state without losing anyone's work and without spending more data than a prepaid bundle allows.

## The hardest engineering problem

**Merging concurrent offline edits so that what people meant survives, not just so that the replicas agree.**

Getting the replicas to agree is easy. Last-writer-wins does it and is implemented here. But LWW silently throws away concurrent work. If two agents each sell 3 units while offline, both write `stock = 7`, and one sale disappears. A real solution needs a merge rule per field type (counters, sets, registers, deletes), causal metadata that can tell "concurrent" from "later", and some way to protect invariants such as "stock ≥ 0" while the network is partitioned. Merging alone cannot protect those invariants; it takes reservations made before going offline, or compensation afterwards. All of it has to fit in a per-sync byte budget.

The stub is in [`src/merge.ts`](src/merge.ts) (`incomingWins`). The harness measures what LWW costs as **stock drift**: the gap between the stock everyone intended and the stock the replicas converge to.

## Proposed bar (one machine)

With 20 devices, 50,000 seeded edits, random pairwise reconnects and a 30% per-message drop rate:

1. every replica converges to a byte-identical state after heal;
2. **zero stock drift**: for every item, converged stock equals the initial stock plus all intended movements;
3. no item's converged stock is negative, even though sales happen offline (this needs reservations, not just merging);
4. no single sync message exceeds 4 KB (larger deltas are chunked and resumed after a drop), and mean cost is ≤ 24 bytes per delivered op;
5. the whole run finishes in under 60 seconds.

At seed 42 the scaffold meets (1) and (5). It fails (2) badly (331 units lost on 18/20 items) and does not attempt (3) or (4): it averages about 116 bytes/op and the largest message is about 20 KB.

## What is here

| File | What it does |
| --- | --- |
| `src/types.ts` | Record model: field-level `Op`s identified by `(device, seq)` and ordered by a Lamport clock |
| `src/device.ts` | A simulated phone with its own SQLite DB: an append-only change log, the materialised state, and the version vector |
| `src/merge.ts` | The single conflict rule (LWW) and the **HARD PROBLEM** stub note |
| `src/sync.ts` | A three-message exchange between two devices, with bytes counted per message |
| `src/link.ts` | A lossy link that cuts messages at a random byte offset |
| `src/harness.ts` | Seeded simulation: offline edits, connectivity flapping, dropped syncs, final heal, report |
| `src/cli.ts` | Runs the harness and prints the summary |

Each batch of ops is applied in one SQLite transaction, and ops the receiver already holds are skipped. A message cut in transit is never applied, and a repeated delivery has no effect.

## Run

```sh
npm test                                   # from repo root: all packages
npm test -w offline-sync                   # just this one
npm run sim:offline-sync                   # seed 42
npm run sim:offline-sync -- --seed 7 --devices 8 --steps 10000 --drop 0.3
```

## Deliberately not done

- **Merge semantics** (the hard problem above). LWW only.
- **Compact wire encoding.** Messages are plain JSON, which is why bytes per op are high. Counting is honest; the encoding is not tuned.
- **Resumable transfer.** A cut message is resent in full next time. There is no chunking and no budget cap.
- **Log compaction.** Change logs only grow. Knowing when every device has seen an op, so that it can be discarded, is its own problem when some devices stay offline for weeks.
- **Schema evolution, auth, and partial replication** (each device holds everything).
