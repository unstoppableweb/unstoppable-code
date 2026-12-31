import { parseInterleavedArgs } from './compare.mjs';

const args = process.argv.slice(2);
try {
  parseInterleavedArgs(args);
  const { runGuardedDevScript } =
    await import('../../../../scripts/run-guarded-dev-script.mjs');
  process.exitCode = await runGuardedDevScript([
    '--suite',
    'performance',
    '--',
    'node',
    'scripts/run-linux-ui-command.mjs',
    '--',
    'node',
    'apps/desktop-app/tests/performance/compare.mjs',
    '--interleaved',
    ...args,
  ]);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
