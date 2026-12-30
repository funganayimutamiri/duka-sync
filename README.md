# duka-sync

An offline-first sync engine for informal retail. *Duka* is Swahili for shop.

## Problem

Several staff in a shop or warehouse share one inventory from their phones. Coverage in a market is patchy, so each phone is offline for hours or days, records sales, restocks and price changes while it is cut off, and reconnects in any order over 2G links that drop mid-message. The system has to end up with one agreed state that keeps what every person meant, protect invariants like "stock never goes negative" while the phones cannot see each other, and do it without spending more data than a prepaid bundle allows.

Everything is tested on one machine against a seeded simulator. There is no network, no Docker and no account, and all data is generated from a seed, so every claim below is a number anyone can reproduce.

## The hard problems

Getting replicas to agree is easy. Last-writer-wins does it and is what this repository does today. Four harder problems sit behind it, and they interact:

1. **Merge semantics.** Two agents who each sell 3 units offline both write `stock = 7` under LWW, and one sale disappears. Capturing intent needs a merge rule per field type, causal metadata that can tell "concurrent" from "later", and true conflicts surfaced to a person instead of resolved silently.
2. **Invariants under partition.** Merging cannot stop two offline phones selling the last unit twice. That takes stock reservations handed out before going offline, or compensation afterwards.
3. **A byte budget.** JSON costs about 119 bytes per op. A 2G link that drops a third of messages forces a compact encoding and resumable, capped transfers.
4. **Compaction.** Logs only grow. Knowing when every device has seen an op, so it can be forgotten, is hard when some phones stay offline for weeks.

## Where it stands

Seed 42, today's LWW engine:

| | default run | M1 bar scale |
| --- | ---: | ---: |
| devices / edits / drop rate | 5 / 2,112 / 15% | 20 / 49,974 / 30% |
| converged after heal | yes | yes |
| stock lost under LWW | 331 units on 18/20 items | **4,988 units on 20/20 items** |
| bytes per delivered op | 116 | 119 |
| largest single sync | 20 KB | 150 KB |
| wall time | 1.6 s | **245 s** |

At bar scale the engine is four times over its time budget before any merge metadata is added. A profile puts 53% of the time in recomputing version vectors with `GROUP BY` over the whole log on every call, and most of the rest in re-preparing SQL statements per row.

## Roadmap

Each milestone is a self-contained piece of work with a pass/fail bar checked by a script. The detailed design for each lives in [`docs/superpowers/specs/`](docs/superpowers/specs/).

| | Milestone | Bar |
| --- | --- | --- |
| **M1** | **Typed merge.** Counters, multi-value registers and add-wins sets as op-based CRDTs on the existing log; conflicts surfaced; a causality check on every batch; an independent oracle in the harness | Zero stock drift and zero oracle mismatches at 20 devices, 50,000 edits and 30% drops, in under 60 s |
| M2 | **Escrow and recounts.** The hub grants stock reservations before devices go offline and rebalances on sync. Decide what a physical recount means when other phones' sales have not synced yet | Converged stock never negative; refused offline sales measured and reported |
| M3 | **Wire budget.** Compact binary encoding and resumable transfer in chunks that are causal prefixes | No message over 4 KB; at most 24 bytes per delivered op |
| M4 | **Compaction and deletes.** Garbage-collect ops once causally stable, a policy for devices gone for weeks, and real tombstones | Log size bounded in steady state; a device returning after 30 days is handled by a tested policy |
| M5 | **Live simulator UI.** Watch 20 phones partition, diverge and heal; replay any seed | The visual replay matches the CLI summary exactly |
| M6 | **Phone-to-phone sync and a PWA client.** The storage-agnostic core running in a browser | The same oracle passes with mixed hub and peer syncs |

Two things are deliberately pushed out of M1:

- **Deletes wait for M4.** Until then an item is retired by setting an `archived` register. A real delete needs a tombstone, and knowing when a tombstone can be forgotten is the compaction problem.
- **Recounts wait for M2.** A recount captures physical stock at a moment in real time, but phone clocks cannot be trusted. Merging a recount by causal context alone double-counts sales that physically happened before the count but had not synced yet. That is an open design question, so it gets its own milestone.

## Requirements

- Node 22.13 or later (tested on 22.13, 22.14 and 24). TypeScript runs directly via `--experimental-strip-types`, and storage uses the built-in `node:sqlite`, which only loads without a flag from 22.13. Both are experimental in Node 22, so the warning is suppressed.
- No runtime dependencies. Dev dependencies are `typescript` (type checking only) and `@types/node`.

## Run

```sh
npm install
npm test                                   # typecheck, then every test
npm run sim                                # seed 42, default size
npm run sim -- --seed 7 --devices 8 --steps 10000 --drop 0.3
npm run sim -- --devices 20 --steps 71500 --drop 0.3    # M1 bar scale (~50,000 edits); about 4 minutes until M1 Task 1
```

## What is here

| File | What it does |
| --- | --- |
| `src/types.ts` | Record model: field-level `Op`s identified by `(device, seq)` and ordered by a Lamport clock |
| `src/device.ts` | A simulated phone with its own SQLite database: an append-only change log, the materialised state, and the version vector |
| `src/merge.ts` | The single conflict rule (LWW), marked **HARD PROBLEM (stub)** |
| `src/sync.ts` | A three-message anti-entropy exchange between two devices, with bytes counted per message |
| `src/link.ts` | A lossy link that cuts messages at a random byte offset |
| `src/harness.ts` | Seeded simulation: offline edits, connectivity flapping, dropped syncs, final heal, report |
| `src/cli.ts` | Runs the harness and prints the summary |

Each batch of ops is applied in one SQLite transaction, and ops the receiver already holds are skipped. A message cut in transit is never applied, and a repeated delivery has no effect.

## Origin

This started as one of five backend scaffolds built around infrastructure constraints common across African markets. It was chosen to grow because its hard problems are the deepest of the five and every one of them can be measured on one machine with no outside data.

## Licence

[MIT](LICENSE)
