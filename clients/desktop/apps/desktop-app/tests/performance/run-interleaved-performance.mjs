import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseGuardedCommandArgs } from '../../../../scripts/lib/dev-script-safety.mjs';
import { parseInterleavedArgs } from './compare.mjs';

export async function runInterleavedPerformance(
  args = process.argv.slice(2),
  { runGuarded } = {},
) {
  try {
    const command = [
      'node',
      'scripts/run-linux-ui-command.mjs',
      '--',
      'node',
      'apps/desktop-app/tests/performance/compare.mjs',
      '--interleaved',
    ];
    const guardArgs = ['--suite', 'performance', '--', ...command, ...args];
    const { commandArgs } = parseGuardedCommandArgs(guardArgs);
    parseInterleavedArgs(commandArgs.slice(command.length - 1));
    runGuarded ??= (
      await import('../../../../scripts/run-guarded-dev-script.mjs')
    ).runGuardedDevScript;
    return await runGuarded(guardArgs);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exitCode = await runInterleavedPerformance();
}
