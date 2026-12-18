import spawn from 'cross-spawn';
import { parsePerformanceArgs } from './profiles.mjs';

const args = process.argv.slice(2);
try {
  parsePerformanceArgs(args);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

for (const [command, ...commandArgs] of [
  [process.execPath, 'scripts/ensure-dev-core-daemon.mjs', '--check'],
  ['pnpm', 'run', 'build:e2e', '--performance-sourcemaps'],
  [
    process.execPath,
    'scripts/run-linux-ui-command.mjs',
    '--',
    'node',
    '--import',
    'tsx',
    'apps/desktop-app/tests/performance/run.mjs',
    ...args,
  ],
]) {
  const result = spawn.sync(command, commandArgs, { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
