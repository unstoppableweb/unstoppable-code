#!/usr/bin/env node
// Public device relay build entrypoint. Runs reviewed steps directly, never a
// workspace script. No deployment, image build or upload. Paths are relative
// to the source root, which is the working directory.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const relay = 'apps/device-relay';

/**
 * The esbuild bundles, with the arguments of the matching
 * apps/device-relay/package.json script. The export's tests compare this
 * table with the private scripts.
 */
export const bundles = Object.freeze([
  {
    script: 'build',
    args: [
      'src/index.ts',
      '--bundle',
      '--platform=node',
      '--target=node24',
      '--format=cjs',
      '--outfile=dist/main.cjs',
    ],
  },
  {
    script: 'build:pipeline',
    args: [
      'src/pipeline/index.ts',
      '--bundle',
      '--platform=node',
      '--target=node24',
      '--format=cjs',
      '--outfile=dist/pipeline-relay.cjs',
    ],
  },
]);

const modes = ['typecheck', 'build', 'test'];

function bin(name) {
  const suffix = process.platform === 'win32' ? '.cmd' : '';
  for (const directory of [relay, '.']) {
    const path = resolve(directory, 'node_modules', '.bin', `${name}${suffix}`);
    if (existsSync(path)) return path;
  }
  throw new Error(
    `${name} is not installed. Run pnpm install --frozen-lockfile first.`,
  );
}

function run(command, args, env = process.env) {
  const result = spawnSync(command, args, {
    cwd: relay,
    env,
    stdio: 'inherit',
    shell: process.platform === 'win32' && command.endsWith('.cmd'),
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(
      `${[command, ...args].join(' ')} failed with exit code ${result.status}`,
    );
}

const steps = {
  typecheck() {
    run(bin('tsc'), ['--build', '--pretty', 'false']);
    run(bin('tsc'), ['--build', '--clean']);
  },
  build() {
    for (const { args } of bundles) run(bin('esbuild'), args);
  },
  test() {
    run(bin('jest'), ['--ci', '--config', 'jest.config.cjs', '--runInBand'], {
      ...process.env,
      NODE_OPTIONS: '--experimental-vm-modules',
    });
  },
};

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const mode = process.argv[2];
  if (!modes.includes(mode))
    throw new Error(`Expected one of: ${modes.join(', ')}`);
  steps[mode]();
}
