import assert from 'node:assert/strict';
import { test } from 'node:test';
import { incomingWins } from '../src/merge.ts';

test('anything beats an empty field', () => {
  assert.equal(incomingWins(undefined, { lamport: 1, device: 'a' }), true);
});

test('higher lamport wins regardless of device id', () => {
  assert.equal(incomingWins({ lamport: 3, device: 'z' }, { lamport: 4, device: 'a' }), true);
  assert.equal(incomingWins({ lamport: 4, device: 'a' }, { lamport: 3, device: 'z' }), false);
});

test('equal lamport is broken by device id', () => {
  assert.equal(incomingWins({ lamport: 5, device: 'a' }, { lamport: 5, device: 'b' }), true);
  assert.equal(incomingWins({ lamport: 5, device: 'b' }, { lamport: 5, device: 'a' }), false);
});

test('re-applying the same stamp is a no-op', () => {
  assert.equal(incomingWins({ lamport: 5, device: 'a' }, { lamport: 5, device: 'a' }), false);
});
