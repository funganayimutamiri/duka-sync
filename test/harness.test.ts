import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runSimulation, type SimOptions } from '../src/harness.ts';

test('the same seed replays the same run', () => {
  const a = runSimulation({ seed: 7, steps: 400 });
  const b = runSimulation({ seed: 7, steps: 400 });
  assert.deepEqual(a, b);
});

test('different seeds give different runs', () => {
  const a = runSimulation({ seed: 1, steps: 400 });
  const b = runSimulation({ seed: 2, steps: 400 });
  assert.notDeepEqual(a.wire, b.wire);
});

test('all replicas converge despite disconnects and cut messages', () => {
  for (const seed of [1, 2, 3, 4, 5]) {
    const s = runSimulation({ seed, steps: 600, dropChance: 0.3 });
    assert.equal(s.converged, true, `seed ${seed}`);
    assert.ok(s.syncs.dropped > 0, `seed ${seed} should exercise drops`);
    assert.ok(s.disconnects > 0, `seed ${seed} should exercise disconnects`);
  }
});

test('wire accounting is internally consistent', () => {
  const s = runSimulation({ seed: 11, steps: 600 });
  assert.ok(s.wire.wastedBytes <= s.wire.totalBytes);
  assert.ok(s.wire.perCompletedSync.mean <= s.wire.perCompletedSync.max);
  assert.ok(s.wire.perCompletedSync.p95 <= s.wire.perCompletedSync.max);
  assert.equal(s.syncs.attempted, s.syncs.completed + s.syncs.dropped);
});

test('invalid options are rejected before anything runs', () => {
  const bad: Partial<SimOptions>[] = [
    { seed: Number.NaN },
    { seed: 1.5 },
    { devices: 0 },
    { devices: 1 },
    { items: 0 },
    { steps: Number.NaN },
    { steps: -1 },
    { steps: 2.5 },
    { dropChance: 2 },
    { dropChance: -0.1 },
    { toggleChance: Number.NaN },
    { editChance: 1.01 },
  ];
  for (const options of bad) {
    assert.throws(() => runSimulation(options), RangeError, JSON.stringify(options, (_, v) => (Number.isNaN(v) ? 'NaN' : v)));
  }
});

test('boundary options are accepted', () => {
  const s = runSimulation({ seed: -3, devices: 2, items: 1, steps: 0, dropChance: 1, toggleChance: 0, editChance: 1 });
  assert.equal(s.converged, true);
});
