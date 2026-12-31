#!/usr/bin/env node
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import yaml from 'js-yaml';
const modes = [
  'verify-lock',
  'setup',
  'prepare',
  'build',
  'typecheck',
  'test',
  'start',
  'smoke',
];
const mode = process.argv[2];
if (!modes.includes(mode))
  throw new Error(`Expected one of: ${modes.join(', ')}`);
const extraArgs = process.argv.slice(3);
const localOnlyFlag = extraArgs.includes('--local-only');
const selfHost = extraArgs.includes('--self-host');
if (localOnlyFlag && selfHost)
  throw new Error(
    '--local-only and --self-host cannot be combined. Use one of them.',
  );
if (localOnlyFlag && !['setup', 'build', 'start'].includes(mode))
  throw new Error('--local-only applies only to setup, build and start.');
if (selfHost && !['setup', 'build', 'start'].includes(mode))
  throw new Error('--self-host applies only to setup, build and start.');
const localOnly = localOnlyFlag || mode === 'smoke';
const localOnlyMarker = 'out/.local-only-build.json';
const selfHostMarker = 'out/.self-host-build.json';
if (localOnly && !existsSync('apps/desktop-app/src/main/local-only/policy.ts'))
  throw new Error(
    'This source tree has no local-only build profile ' +
      '(apps/desktop-app/src/main/local-only/policy.ts is missing). ' +
      'Use a newer source release, or the build:public scripts.',
  );
if (
  selfHost &&
  !existsSync('apps/desktop-app/src/main/local-only/relay-egress-origin.ts')
)
  throw new Error(
    'This source tree has no self-host build profile ' +
      '(apps/desktop-app/src/main/local-only/relay-egress-origin.ts is missing). ' +
      'Use a newer source release.',
  );
let selfHostCloudOrigin = '';
if (selfHost && mode === 'build') {
  const { assertSelfHostCloudBaseUrl } = await import(
    pathToFileURL(resolve('scripts/lib/local-only-build-env.mjs')).href
  );
  selfHostCloudOrigin = assertSelfHostCloudBaseUrl(
    process.env.CANOPY_CLOUD_BASE_URL,
  );
}
const readSelfHostMarker = () => {
  try {
    const marker = JSON.parse(readFileSync(selfHostMarker, 'utf8'));
    return marker?.schemaVersion === 1 &&
      marker.profile === 'self-host' &&
      typeof marker.cloudOrigin === 'string' &&
      marker.cloudOrigin
      ? marker.cloudOrigin
      : null;
  } catch {
    return null;
  }
};
const tarballs =
  JSON.parse(readFileSync('package.json', 'utf8')).publicTarballs ?? {};
const lockedPackages =
  yaml.loadAll(readFileSync('pnpm-lock.yaml', 'utf8')).at(-1)?.packages ?? {};
for (const [name, expected] of Object.entries(tarballs)) {
  const matches = Object.entries(lockedPackages).filter(
    ([id]) =>
      id.startsWith(`${name}@`) ||
      id === expected.resolved ||
      lockedPackages[id]?.name === name ||
      lockedPackages[id]?.resolution?.name === name,
  );
  if (
    !matches.length ||
    matches.some(
      ([, entry]) =>
        entry.version !== expected.version ||
        entry.resolution?.tarball !== expected.resolved ||
        entry.resolution?.integrity !== expected.integrity,
    )
  )
    throw new Error(`Reviewed tarball lock mismatch: ${name}`);
}
if (mode === 'verify-lock') process.exit(0);
const node = (...args) =>
  execFileSync(process.execPath, args, { stdio: 'inherit' });
if (mode === 'setup') {
  node('scripts/build-delegation-file-broker.mjs', '--host');
  node('node_modules/electron/install.js');
  node(
    'node_modules/@electron/rebuild/lib/cli.js',
    '--only',
    'node-pty',
    '--force',
  );
  if (localOnly) node('scripts/install-claude-binary.mjs', '--host');
  process.exit(0);
}
const isolatedTests = mode === 'test';
const serviceUrl = (name, fallback) =>
  isolatedTests ? 'http://127.0.0.1:1' : process.env[name]?.trim() || fallback;
const clientConfig = (name, fallback, isolatedValue = '') =>
  isolatedTests ? isolatedValue : (process.env[name] ?? fallback);
const hostedServiceConfig = {
  CANOPY_CLOUD_BASE_URL: serviceUrl(
    'CANOPY_CLOUD_BASE_URL',
    'https://app.unstoppable.ai',
  ),
  CANOPY_UPDATE_BASE_URL: serviceUrl(
    'CANOPY_UPDATE_BASE_URL',
    'https://releases.unstoppable.ai',
  ),
  CANOPY_POSTHOG_ENABLED: clientConfig(
    'CANOPY_POSTHOG_ENABLED',
    'true',
    'false',
  ),
  CANOPY_POSTHOG_PROJECT_KEY: clientConfig(
    'CANOPY_POSTHOG_PROJECT_KEY',
    'phc_uix24BXT44S7s2ZbRBWfB3hGwmjAWaxt5s5ampN3C47m',
  ),
  CANOPY_POSTHOG_HOST: clientConfig(
    'CANOPY_POSTHOG_HOST',
    'https://us.i.posthog.com',
  ),
  LAUNCHDARKLY_DESKTOP_CLIENT_SIDE_ID: isolatedTests
    ? ''
    : (process.env.LAUNCHDARKLY_DESKTOP_CLIENT_SIDE_ID ??
      (mode === 'start' ? '' : '6a1731af8a0c800aa68bd6ea')),
  CANOPY_GOOGLE_OAUTH_CLIENT_SECRET: clientConfig(
    'CANOPY_GOOGLE_OAUTH_CLIENT_SECRET',
    '',
  ),
};
const env = {
  ...process.env,
  CANOPY_BRAND: mode === 'test' ? 'canopy' : 'unstoppable-code',
  CANOPY_SOURCE_BUILD: 'true',
  ...(localOnly || selfHost ? {} : hostedServiceConfig),
  CANOPY_SKIP_BRAND_PREPARE: 'true',
};
if (localOnly || selfHost)
  for (const name of Object.keys(hostedServiceConfig)) delete env[name];
if (localOnly) {
  delete env.CANOPY_SELF_HOST;
  env.CANOPY_LOCAL_ONLY = 'true';
}
if (selfHost) {
  delete env.CANOPY_LOCAL_ONLY;
  delete env.CANOPY_SELF_HOST;
  if (mode === 'build') {
    env.CANOPY_SELF_HOST = 'true';
    env.CANOPY_CLOUD_BASE_URL = selfHostCloudOrigin;
  }
}
const run = (...args) =>
  execFileSync(process.execPath, args, { env, stdio: 'inherit' });
const scripts = localOnly
  ? { build: 'build:local', setup: 'setup:local', start: 'start:local' }
  : selfHost
    ? {
        build: 'build:selfhost',
        setup: 'setup:selfhost',
        start: 'start:selfhost',
      }
    : { build: 'build:public', setup: 'setup:public', start: 'start:public' };
let electron;
if (mode === 'start' || mode === 'smoke') {
  const command = mode === 'smoke' ? 'smoke:local' : scripts.start;
  if (!existsSync('out/main/index.js'))
    throw new Error(`Run pnpm run ${scripts.build} before pnpm run ${command}`);
  if (localOnly && !existsSync(localOnlyMarker))
    throw new Error(
      `out/ holds a build without the local-only profile. Run pnpm run build:local before pnpm run ${command}.`,
    );
  if (selfHost) {
    const cloudOrigin = readSelfHostMarker();
    if (!cloudOrigin)
      throw new Error(
        `out/ holds a build without the self-host profile. Run pnpm run build:selfhost before pnpm run ${command}.`,
      );
    console.log(`Self-host build for ${cloudOrigin}.`);
  }
  electron = createRequire(resolve('package.json'))('electron');
  if (typeof electron !== 'string' || !existsSync(electron))
    throw new Error(
      `Electron is missing. Run pnpm run ${scripts.setup} first.`,
    );
}
if (mode === 'smoke') {
  if (extraArgs.length)
    throw new Error(
      'smoke takes no arguments. Pass Electron switches in CANOPY_LOCAL_SMOKE_ELECTRON_ARGS.',
    );
  const result = spawnSync(
    process.execPath,
    [
      createRequire(resolve('package.json')).resolve('@playwright/test/cli'),
      'test',
      '--config',
      'playwright.local-smoke.config.mjs',
      '--retries=0',
    ],
    { env: { ...env, CANOPY_E2E_OUT_DIR: 'out' }, stdio: 'inherit' },
  );
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
} else if (mode === 'start') {
  const smoke = extraArgs.includes('--smoke');
  const switches = extraArgs.filter(
    (arg) =>
      arg !== '--smoke' && arg !== '--local-only' && arg !== '--self-host',
  );
  const app = spawn(electron, [...switches, '.'], {
    env,
    stdio: 'inherit',
  });
  if (smoke) {
    const timer = setTimeout(() => {
      console.log('Desktop app is still running after 30 seconds.');
      app.kill();
      process.exit(0);
    }, 30_000);
    app.on('exit', (code, signal) => {
      clearTimeout(timer);
      console.error(`Desktop app exited during startup (${code ?? signal}).`);
      process.exit(1);
    });
  } else app.on('exit', (code) => process.exit(code ?? 1));
} else run('scripts/brand/prepare-brand.mjs', '--brand', env.CANOPY_BRAND);
if (mode === 'build') {
  rmSync(localOnlyMarker, { force: true });
  rmSync(selfHostMarker, { force: true });
  run('--import', 'tsx', 'scripts/validate-model-config.ts');
  run('scripts/build-builtin-actions.mjs', '--skip-brand-prepare');
  run('apps/desktop-app/scripts/run-electron-vite-build.mjs');
  if (existsSync('scripts/build-core-daemon.mjs')) {
    run('scripts/build-owned-child.mjs');
    run('--single-threaded', 'scripts/build-core-daemon.mjs');
  }
  if (localOnly)
    writeFileSync(
      localOnlyMarker,
      `${JSON.stringify({ schemaVersion: 1, profile: 'local-only' }, null, 2)}\n`,
    );
  if (selfHost)
    writeFileSync(
      selfHostMarker,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          profile: 'self-host',
          cloudOrigin: selfHostCloudOrigin,
        },
        null,
        2,
      )}\n`,
    );
} else if (mode === 'typecheck')
  run('node_modules/@typescript/native/bin/tsc', '--build', 'tsconfig.json');
else if (mode === 'test') {
  run('scripts/build-delegation-file-broker.mjs', '--host');
  execFileSync(
    process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm',
    ['rebuild', 'node-pty'],
    {
      env,
      stdio: 'inherit',
    },
  );
  const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
  run(
    '--max-old-space-size=4096',
    ...(process.arch === 'arm64' && nodeMajor === 24 && nodeMinor < 22
      ? ['--no-sparkplug']
      : []),
    'node_modules/jest/bin/jest.js',
    '--config',
    'jest.config.js',
    '--maxWorkers=2',
    '--workerIdleMemoryLimit=1MB',
    '--forceExit',
    '--json',
    '--outputFile=.cache/public-jest-results.json',
  );
}
