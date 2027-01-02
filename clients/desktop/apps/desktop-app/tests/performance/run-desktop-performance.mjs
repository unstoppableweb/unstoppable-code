import path from 'node:path';
import spawn from 'cross-spawn';
import { allowlistedInheritedEnvironment } from '../electron/helpers/launchEnvironment.mjs';
import { needsStagedDaemon, parsePerformanceArgs } from './profiles.mjs';

const DAEMON_BUILD_NAMES = [
  'HOME',
  'USERPROFILE',
  'LOCALAPPDATA',
  'CANOPY_BRAND',
  'CANOPY_LOCAL_ONLY',
  'CANOPY_SELF_HOST',
  'CANOPY_OLLAMA_ENABLED',
  'CANOPY_RELEASE_FLAVOR',
  'CANOPY_VERSION',
  'LAUNCHDARKLY_DESKTOP_CLIENT_SIDE_ID',
  'CANOPY_MOCK_LLM_BASE_URL',
  'CANOPY_LINEAR_API_BASE_URL',
  'CANOPY_JIRA_API_BASE_URL',
  'DEVELOPER_DIR',
];

function daemonBuildEnvironment() {
  const env = allowlistedInheritedEnvironment(process.env);
  for (const name of DAEMON_BUILD_NAMES)
    if (process.env[name] !== undefined) env[name] = process.env[name];
  return { ...env, CANOPY_E2E_BUILD: '1' };
}

const args = process.argv.slice(2);
let usesStagedDaemon;
let e2eRoot;
try {
  const options = parsePerformanceArgs(args);
  e2eRoot = options.e2eRoot;
  usesStagedDaemon = needsStagedDaemon(options.scenarios, options.releaseLike);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

for (const { command, commandArgs, cwd, env = process.env } of [
  {
    command: process.execPath,
    commandArgs: ['scripts/ensure-dev-core-daemon.mjs', '--check'],
  },
  ...(usesStagedDaemon
    ? [
        {
          command: process.execPath,
          commandArgs: ['--single-threaded', 'scripts/build-core-daemon.mjs'],
          cwd: path.resolve(e2eRoot),
          env: daemonBuildEnvironment(),
        },
      ]
    : []),
  {
    command: 'pnpm',
    commandArgs: ['run', 'build:e2e:unguarded', '--performance-sourcemaps'],
    env: {
      ...process.env,
      CANOPY_ELECTRON_VITE_MAX_OLD_SPACE_SIZE:
        process.env.CANOPY_ELECTRON_VITE_MAX_OLD_SPACE_SIZE || '12288',
    },
  },
  {
    command: process.execPath,
    commandArgs: [
      'scripts/run-linux-ui-command.mjs',
      '--',
      'node',
      '--import',
      'tsx',
      'apps/desktop-app/tests/performance/run.mjs',
      ...args,
    ],
  },
]) {
  const result = spawn.sync(command, commandArgs, {
    stdio: 'inherit',
    cwd,
    env,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
