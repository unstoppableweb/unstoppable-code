import { parseGuardedCommandArgs } from '../../../../scripts/lib/dev-script-safety.mjs';
import { runGuardedDevScript } from '../../../../scripts/run-guarded-dev-script.mjs';
import { parsePerformanceArgs } from './profiles.mjs';

const command = ['pnpm', 'run', 'perf:desktop:unguarded'];
const guardArgs = [
  '--suite',
  'performance',
  '--',
  ...command,
  ...process.argv.slice(2),
];

try {
  const { commandArgs } = parseGuardedCommandArgs(guardArgs);
  parsePerformanceArgs(commandArgs.slice(command.length - 1));
  process.exitCode = await runGuardedDevScript(guardArgs);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
