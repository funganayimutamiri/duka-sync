import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

const runCli = (...args: string[]) =>
  spawnSync(
    process.execPath,
    ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', 'src/cli.ts', ...args],
    { encoding: 'utf8' },
  );

test('a valid run prints the summary and exits 0', () => {
  const r = runCli('--steps', '200');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /duka-sync simulation {2}seed=42/);
});

test('an invalid flag value prints one clear error and exits 2', () => {
  for (const args of [['--steps', 'abc'], ['--devices', '0'], ['--drop', '2']]) {
    const r = runCli(...args);
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stderr}`);
    assert.equal(r.stdout, '', 'no summary for a bad run');
    assert.match(r.stderr, /^error: \w+ must be/);
  }
});
