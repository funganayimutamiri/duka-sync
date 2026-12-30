import { Device } from './device.ts';
import { Link } from './link.ts';
import { Rng } from './rng.ts';
import { sync } from './sync.ts';

export interface SimOptions {
  seed: number;
  devices: number;
  items: number;
  steps: number;
  /** Chance that any single sync message is cut mid-flight. */
  dropChance: number;
  /** Chance per step that one device flips between online and offline. */
  toggleChance: number;
  /** Chance per step of a local edit; otherwise two online devices try to sync. */
  editChance: number;
}

export const DEFAULT_OPTIONS: SimOptions = {
  seed: 42,
  devices: 5,
  items: 20,
  steps: 3000,
  dropChance: 0.15,
  toggleChance: 0.08,
  editChance: 0.7,
};

export interface SimSummary {
  options: SimOptions;
  edits: { stock: number; price: number; note: number };
  disconnects: number;
  syncs: { attempted: number; completed: number; dropped: number; skippedNoPeer: number };
  wire: {
    totalBytes: number;
    wastedBytes: number;
    opsDelivered: number;
    bytesPerOp: number;
    perCompletedSync: { mean: number; p95: number; max: number };
    healBytes: number;
  };
  converged: boolean;
  records: number;
  maxLogLength: number;
  stock: { intended: number; converged: number; lostUnits: number; itemsWithDrift: number };
}

/**
 * Throws a RangeError naming the first bad option. A NaN step count or a drop
 * chance of 2 would otherwise produce a report that looks plausible and means
 * nothing.
 */
export function validateOptions(o: SimOptions): void {
  const integer = (name: keyof SimOptions, min: number) => {
    if (!Number.isInteger(o[name]) || o[name] < min) {
      throw new RangeError(`${name} must be an integer >= ${min}, got ${o[name]}`);
    }
  };
  const chance = (name: keyof SimOptions) => {
    if (!(o[name] >= 0 && o[name] <= 1)) throw new RangeError(`${name} must be between 0 and 1, got ${o[name]}`);
  };
  if (!Number.isInteger(o.seed)) throw new RangeError(`seed must be an integer, got ${o.seed}`);
  integer('devices', 2);
  integer('items', 1);
  integer('steps', 0);
  chance('dropChance');
  chance('toggleChance');
  chance('editChance');
}

/**
 * Field agents' phones sharing a small inventory. Phones edit while offline,
 * drift in and out of coverage, and sync pairwise over a link that drops
 * messages. At the end everyone comes back online on a clean link ("heal") and
 * we check that all replicas agree, and what LWW cost us in lost stock moves.
 */
export function runSimulation(partial: Partial<SimOptions> = {}): SimSummary {
  const options = { ...DEFAULT_OPTIONS, ...partial };
  validateOptions(options);
  const rng = new Rng(options.seed);
  const devices = Array.from({ length: options.devices }, (_, i) => new Device(`d${i}`));
  const hub = devices[0]!;
  const online = devices.map(() => rng.chance(0.5));
  const items = Array.from({ length: options.items }, (_, i) => `item-${String(i + 1).padStart(3, '0')}`);
  const intended = new Map<string, number>();

  // Bootstrap: the hub creates the catalogue and every phone pulls it once.
  for (const [i, item] of items.entries()) {
    const stock = rng.int(10, 100);
    hub.write(item, 'name', `Item ${i + 1}`);
    hub.write(item, 'price', rng.int(50, 5000));
    hub.write(item, 'stock', stock);
    intended.set(item, stock);
  }
  for (const d of devices.slice(1)) sync(d, hub);

  const summary: SimSummary = {
    options,
    edits: { stock: 0, price: 0, note: 0 },
    disconnects: 0,
    syncs: { attempted: 0, completed: 0, dropped: 0, skippedNoPeer: 0 },
    wire: {
      totalBytes: 0,
      wastedBytes: 0,
      opsDelivered: 0,
      bytesPerOp: 0,
      perCompletedSync: { mean: 0, p95: 0, max: 0 },
      healBytes: 0,
    },
    converged: false,
    records: 0,
    maxLogLength: 0,
    stock: { intended: 0, converged: 0, lostUnits: 0, itemsWithDrift: 0 },
  };
  const completedSizes: number[] = [];
  const link = new Link(rng, options.dropChance);

  for (let step = 0; step < options.steps; step++) {
    if (rng.chance(options.toggleChance)) {
      const i = rng.int(0, devices.length - 1);
      online[i] = !online[i];
      if (!online[i]) summary.disconnects++;
    }

    if (rng.chance(options.editChance)) {
      const device = rng.pick(devices);
      const item = rng.pick(items);
      const kind = rng.next();
      if (kind < 0.5) {
        // Read-modify-write, the way a naive app would record a sale or restock.
        const delta = rng.chance(0.7) ? -rng.int(1, 3) : rng.int(1, 10);
        const current = device.read(item, 'stock') as number;
        device.write(item, 'stock', current + delta);
        intended.set(item, intended.get(item)! + delta);
        summary.edits.stock++;
      } else if (kind < 0.8) {
        device.write(item, 'price', rng.int(50, 5000));
        summary.edits.price++;
      } else {
        device.write(item, 'note', rng.pick(['damaged', 'reserved', 'promo', 'recount', 'ok']));
        summary.edits.note++;
      }
      continue;
    }

    const reachable = devices.filter((_, i) => online[i]);
    if (reachable.length < 2) {
      summary.syncs.skippedNoPeer++;
      continue;
    }
    const a = rng.pick(reachable);
    const b = rng.pick(reachable.filter((d) => d !== a));
    const res = sync(a, b, link);
    summary.syncs.attempted++;
    summary.wire.totalBytes += res.bytes;
    summary.wire.wastedBytes += res.wastedBytes;
    summary.wire.opsDelivered += res.opsToInitiator + res.opsToResponder;
    if (res.completed) {
      summary.syncs.completed++;
      completedSizes.push(res.bytes);
    } else {
      summary.syncs.dropped++;
    }
  }

  // Heal: everyone online on a clean link. Two star rounds through the hub are
  // enough for every op to reach every replica.
  for (let round = 0; round < 2; round++) {
    for (const d of devices.slice(1)) summary.wire.healBytes += sync(d, hub).bytes;
  }

  const snapshots = devices.map((d) => JSON.stringify(d.snapshot()));
  summary.converged = snapshots.every((s) => s === snapshots[0]);
  const finalState = hub.snapshot();
  summary.records = Object.keys(finalState).length;
  summary.maxLogLength = Math.max(...devices.map((d) => d.logLength()));

  for (const item of items) {
    const want = intended.get(item)!;
    const got = finalState[item]?.['stock'] as number;
    summary.stock.intended += want;
    summary.stock.converged += got;
    summary.stock.lostUnits += Math.abs(want - got);
    if (want !== got) summary.stock.itemsWithDrift++;
  }

  const sizes = completedSizes.sort((x, y) => x - y);
  if (sizes.length > 0) {
    summary.wire.perCompletedSync = {
      mean: Math.round(sizes.reduce((s, x) => s + x, 0) / sizes.length),
      p95: sizes[Math.min(sizes.length - 1, Math.floor(sizes.length * 0.95))]!,
      max: sizes[sizes.length - 1]!,
    };
  }
  summary.wire.bytesPerOp =
    summary.wire.opsDelivered > 0 ? Math.round(summary.wire.totalBytes / summary.wire.opsDelivered) : 0;

  for (const d of devices) d.close();
  return summary;
}

export function formatSummary(s: SimSummary): string {
  const o = s.options;
  const n = (x: number) => x.toLocaleString('en-GB');
  const editsTotal = s.edits.stock + s.edits.price + s.edits.note;
  return [
    `duka-sync simulation  seed=${o.seed}  devices=${o.devices}  items=${o.items}  steps=${n(o.steps)}  drop=${o.dropChance}`,
    ``,
    `activity`,
    `  local edits            ${n(editsTotal)}  (stock ${n(s.edits.stock)}, price ${n(s.edits.price)}, note ${n(s.edits.note)})`,
    `  devices went offline   ${n(s.disconnects)} times`,
    `  sync attempts          ${n(s.syncs.attempted)}  completed ${n(s.syncs.completed)}, cut mid-exchange ${n(s.syncs.dropped)}, no peer online ${n(s.syncs.skippedNoPeer)}`,
    ``,
    `wire (JSON encoding, main phase)`,
    `  bytes on the wire      ${n(s.wire.totalBytes)}  (wasted on cut messages ${n(s.wire.wastedBytes)})`,
    `  ops delivered          ${n(s.wire.opsDelivered)}  ~${s.wire.bytesPerOp} bytes/op`,
    `  per completed sync     mean ${n(s.wire.perCompletedSync.mean)}  p95 ${n(s.wire.perCompletedSync.p95)}  max ${n(s.wire.perCompletedSync.max)} bytes`,
    `  heal (final catch-up)  ${n(s.wire.healBytes)} bytes`,
    ``,
    `outcome`,
    `  converged after heal   ${s.converged ? 'yes' : 'NO'}  (${s.records} records on every device)`,
    `  longest change log     ${n(s.maxLogLength)} ops (never compacted)`,
    `  stock, intended        ${n(s.stock.intended)} units across all items`,
    `  stock, converged       ${n(s.stock.converged)} units`,
    `  lost under LWW         ${n(s.stock.lostUnits)} units on ${s.stock.itemsWithDrift}/${o.items} items   <- the stubbed hard problem`,
  ].join('\n');
}
