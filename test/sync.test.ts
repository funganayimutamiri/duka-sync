import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Device } from '../src/device.ts';
import { Link } from '../src/link.ts';
import { Rng } from '../src/rng.ts';
import { sync } from '../src/sync.ts';

test('local writes advance seq and lamport and land in the log', () => {
  const d = new Device('a');
  const op1 = d.write('r1', 'price', 100);
  const op2 = d.write('r1', 'price', 120);
  assert.deepEqual([op1.seq, op1.lamport, op2.seq, op2.lamport], [1, 1, 2, 2]);
  assert.equal(d.read('r1', 'price'), 120);
  assert.deepEqual(d.versionVector(), { a: 2 });
  assert.equal(d.logLength(), 2);
});

test('opsSince returns only what the peer lacks', () => {
  const d = new Device('a');
  d.write('r1', 'x', 1);
  d.write('r1', 'x', 2);
  d.write('r1', 'x', 3);
  assert.deepEqual(
    d.opsSince({ a: 1 }).map((o) => o.seq),
    [2, 3],
  );
  assert.deepEqual(d.opsSince({ a: 3 }), []);
});

test('applyRemote skips duplicates and rejects gaps', () => {
  const a = new Device('a');
  const b = new Device('b');
  const ops = [a.write('r', 'f', 1), a.write('r', 'f', 2), a.write('r', 'f', 3)];
  assert.equal(b.applyRemote(ops.slice(0, 2)), 2);
  assert.equal(b.applyRemote(ops), 1, 're-delivery applies only the new op');
  assert.equal(b.read('r', 'f'), 3);

  const c = new Device('c');
  assert.throws(() => c.applyRemote([ops[2]!]), /gap/);
  assert.equal(c.logLength(), 0, 'failed batch leaves nothing behind');
});

test('two devices edit offline, sync, and agree', () => {
  const a = new Device('a');
  const b = new Device('b');
  a.write('r1', 'name', 'Maize 2kg');
  b.write('r2', 'name', 'Rice 1kg');
  a.write('r3', 'price', 10);
  b.write('r3', 'price', 20);

  const res = sync(a, b);
  assert.equal(res.completed, true);
  assert.equal(res.messages, 3);
  assert.deepEqual(a.snapshot(), b.snapshot());
  assert.equal(Object.keys(a.snapshot()).length, 3);
});

test('reported bytes equal the encoded size of the messages', () => {
  const a = new Device('a');
  const b = new Device('b');
  a.write('r1', 'name', 'Maize 2kg');
  const hello = JSON.stringify({ t: 'hello', from: 'a', vv: { a: 1 } });
  const reply = JSON.stringify({ t: 'ops', from: 'b', vv: {}, ops: [] });
  const push = JSON.stringify({
    t: 'ops',
    from: 'a',
    vv: { a: 1 },
    ops: [{ device: 'a', seq: 1, lamport: 1, record: 'r1', field: 'name', value: 'Maize 2kg' }],
  });
  const res = sync(a, b);
  assert.equal(res.bytes, Buffer.byteLength(hello) + Buffer.byteLength(reply) + Buffer.byteLength(push));
});

test('three devices converge whatever order they reconnect in', () => {
  const orders: [number, number][][] = [
    [[0, 1], [1, 2], [0, 1]],
    [[2, 0], [1, 0], [2, 0]],
    [[1, 2], [0, 2], [1, 2], [0, 1]],
  ];
  const results = orders.map((order) => {
    const ds = ['a', 'b', 'c'].map((id) => new Device(id));
    ds[0]!.write('r', 'price', 1);
    ds[1]!.write('r', 'price', 2);
    ds[2]!.write('r', 'price', 3);
    ds[2]!.write('r', 'note', 'late');
    for (const [i, j] of order) sync(ds[i]!, ds[j]!);
    const snaps = ds.map((d) => d.snapshot());
    assert.deepEqual(snaps[0], snaps[1]);
    assert.deepEqual(snaps[1], snaps[2]);
    return snaps[0];
  });
  assert.deepEqual(results[0], results[1]);
  assert.deepEqual(results[1], results[2]);
});

test('a dropped exchange leaves both replicas valid and a later sync finishes the job', () => {
  const a = new Device('a');
  const b = new Device('b');
  for (let i = 0; i < 5; i++) a.write(`r${i}`, 'x', i);
  for (let i = 0; i < 5; i++) b.write(`s${i}`, 'x', i);

  // Every message is cut, so nothing is applied anywhere but bytes are still spent.
  const dead = sync(a, b, new Link(new Rng(1), 1));
  assert.equal(dead.completed, false);
  assert.equal(dead.bytes, dead.wastedBytes);
  assert.equal(a.logLength(), 5);
  assert.equal(b.logLength(), 5);

  // A flaky link eventually gets through; retry until it does.
  const flaky = new Link(new Rng(7), 0.5);
  let attempts = 0;
  while (!sync(a, b, flaky).completed) attempts++;
  assert.ok(attempts < 50);
  assert.deepEqual(a.snapshot(), b.snapshot());
  assert.equal(a.logLength(), 10);
});

test('LWW loses concurrent read-modify-write increments (documents the stub)', () => {
  const a = new Device('a');
  const b = new Device('b');
  a.write('item', 'stock', 10);
  sync(b, a);
  a.write('item', 'stock', (a.read('item', 'stock') as number) - 3);
  b.write('item', 'stock', (b.read('item', 'stock') as number) - 3);
  sync(a, b);
  assert.equal(a.read('item', 'stock'), 7, 'intended 4; one sale was silently lost');
});
