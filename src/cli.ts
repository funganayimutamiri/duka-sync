import { parseArgs } from 'node:util';
import { DEFAULT_OPTIONS, formatSummary, runSimulation } from './harness.ts';

const { values } = parseArgs({
  options: {
    seed: { type: 'string', default: String(DEFAULT_OPTIONS.seed) },
    devices: { type: 'string', default: String(DEFAULT_OPTIONS.devices) },
    items: { type: 'string', default: String(DEFAULT_OPTIONS.items) },
    steps: { type: 'string', default: String(DEFAULT_OPTIONS.steps) },
    drop: { type: 'string', default: String(DEFAULT_OPTIONS.dropChance) },
  },
});

try {
  console.log(
    formatSummary(
      runSimulation({
        seed: Number(values.seed),
        devices: Number(values.devices),
        items: Number(values.items),
        steps: Number(values.steps),
        dropChance: Number(values.drop),
      }),
    ),
  );
} catch (err) {
  if (!(err instanceof RangeError)) throw err;
  console.error(`error: ${err.message}`);
  process.exitCode = 2;
}
