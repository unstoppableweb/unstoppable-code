#!/usr/bin/env node
// Public web server build entrypoint. Runs reviewed steps directly, never a
// workspace script. No deployment, image build, upload or hosted service.
// Paths are relative to the source root, which is the working directory.
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const web = 'apps/web';

/**
 * Build-time placeholders, the same names the private image's builder stage
 * sets. None is a usable credential; the server refuses to start with them.
 * The Google and GitHub sign-in placeholders stay until those providers are
 * optional at build time.
 */
export const buildPlaceholders = Object.freeze({
  DATABASE_URL:
    'postgresql://canopy:canopy@localhost:5432/canopy?schema=public',
  BETTER_AUTH_URL: 'http://localhost:3000',
  BETTER_AUTH_SECRET: '__BUILD_PLACEHOLDER_DO_NOT_USE__BETTER_AUTH_SECRET',
  AUTH_PASSWORD_PEPPER: '__BUILD_PLACEHOLDER_DO_NOT_USE__AUTH_PASSWORD_PEPPER',
  GOOGLE_CLIENT_ID:
    '__BUILD_PLACEHOLDER_DO_NOT_USE__GOOGLE_CLIENT_ID.apps.googleusercontent.com',
  GOOGLE_CLIENT_SECRET: '__BUILD_PLACEHOLDER_DO_NOT_USE__GOOGLE_CLIENT_SECRET',
  GITHUB_CLIENT_ID: '__BUILD_PLACEHOLDER_DO_NOT_USE__GITHUB_CLIENT_ID',
  GITHUB_CLIENT_SECRET: '__BUILD_PLACEHOLDER_DO_NOT_USE__GITHUB_CLIENT_SECRET',
});

/**
 * Build settings the private image's builder stage passes as build
 * arguments, at their defaults. Not secrets; they shape the client bundle.
 */
export const buildSettings = Object.freeze({
  NEXT_PUBLIC_WORKSPACE_FILES_ENABLED: 'true',
  CANOPY_WEB_IMAGE_BUCKETS: '',
});

/**
 * Build settings only the public build sets. The private image never sets
 * them, so hosted output is unchanged; the export's tests keep these names out
 * of the private Dockerfile. Marketing artwork skips the image optimizer so a
 * self-hosted server never fetches the marketing bucket (CAN-7965).
 */
export const publicBuildSettings = Object.freeze({
  NEXT_PUBLIC_CANOPY_MARKETING_IMAGES_UNOPTIMIZED: 'true',
});

/**
 * The esbuild bundles the public build produces, with the arguments of the
 * matching apps/web/package.json script after shell quoting. The export's
 * tests compare this table with the private scripts.
 */
export const bundles = Object.freeze([
  {
    script: 'build:worker',
    args: [
      'src/worker/memory-worker.ts',
      '--bundle',
      '--keep-names',
      '--platform=node',
      '--target=node24',
      '--outfile=dist/memory-worker.js',
      '--external:@prisma/client',
      '--external:.prisma',
      "--define:import.meta.url='file:///memory-worker.js'",
    ],
  },
  {
    script: 'build:worker:scheduler',
    args: [
      'src/worker/scheduler.ts',
      '--bundle',
      '--keep-names',
      '--platform=node',
      '--target=node24',
      '--outfile=dist/scheduler.js',
      '--alias:server-only=./src/worker/server-only.ts',
      '--external:@prisma/client',
      '--external:.prisma',
      '--external:argon2',
      "--define:import.meta.url='file:///scheduler.js'",
      '--minify-syntax',
      "--define:process.env.NODE_ENV='production'",
    ],
  },
  {
    script: 'build:env-check',
    args: [
      'src/lib/config/boot-check.ts',
      '--bundle',
      '--keep-names',
      '--platform=node',
      '--target=node24',
      '--format=esm',
      '--outfile=dist/env-check.mjs',
      '--metafile=dist/env-check.meta.json',
    ],
  },
  {
    script: 'build:seed:curated-blueprints',
    args: [
      'scripts/seed-curated-blueprints.ts',
      '--bundle',
      '--keep-names',
      '--platform=node',
      '--target=node24',
      '--format=cjs',
      '--tsconfig=tsconfig.json',
      '--outfile=dist/seed-curated-blueprints.cjs',
      '--metafile=dist/seed-curated-blueprints.meta.json',
      '--external:@prisma/client',
      '--external:.prisma',
      "--define:import.meta.url='file:///seed-curated-blueprints.cjs'",
    ],
  },
  {
    script: 'build:selfhost:create-admin',
    args: [
      'scripts/selfhost-create-admin.ts',
      '--bundle',
      '--keep-names',
      '--platform=node',
      '--target=node24',
      '--format=cjs',
      '--tsconfig=tsconfig.json',
      '--outfile=dist/selfhost-create-admin.cjs',
      '--alias:server-only=./src/worker/server-only.ts',
      '--external:@prisma/client',
      '--external:.prisma',
      '--external:argon2',
      "--define:import.meta.url='file:///selfhost-create-admin.cjs'",
    ],
  },
]);

const createAdminBundle = bundles.find(
  ({ script }) => script === 'build:selfhost:create-admin',
);

const modes = [
  'prepare',
  'typecheck',
  'build',
  'test',
  'start',
  'migrate',
  'create-admin',
];

const baseEnv = () => ({
  ...process.env,
  NEXT_TELEMETRY_DISABLED: '1',
  CHECKPOINT_DISABLE: '1',
});

/** A package binary, looked up the way `pnpm run` puts them on PATH. */
function bin(name, cwd) {
  const suffix = process.platform === 'win32' ? '.cmd' : '';
  for (const directory of [cwd, '.']) {
    const path = resolve(directory, 'node_modules', '.bin', `${name}${suffix}`);
    if (existsSync(path)) return path;
  }
  throw new Error(
    `${name} is not installed. Run pnpm install --frozen-lockfile first.`,
  );
}

function run(command, args, { cwd = '.', env = baseEnv() } = {}) {
  const result = spawnSync(command, args, {
    cwd,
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

/** Generated inputs every other mode needs. Safe to run again. */
function prepare() {
  run(process.execPath, ['../../scripts/web/copy-pdf-worker.mjs'], {
    cwd: web,
  });
  run(process.execPath, ['../../scripts/web/build-cookie-preferences.mjs'], {
    cwd: web,
  });
  run(process.execPath, ['scripts/brand/prepare-brand.mjs', '--all']);
  run(bin('prisma', web), ['generate'], {
    cwd: web,
    env: { ...baseEnv(), DATABASE_URL: buildPlaceholders.DATABASE_URL },
  });
}

function typecheck() {
  prepare();
  run(bin('next', web), ['typegen'], { cwd: web });
  run(bin('tsc', web), ['--noEmit', '--checkers', '1'], { cwd: web });
}

function build() {
  prepare();
  const env = {
    ...baseEnv(),
    ...buildSettings,
    // An operator's user-asset buckets win over the empty default.
    ...(process.env.CANOPY_WEB_IMAGE_BUCKETS
      ? { CANOPY_WEB_IMAGE_BUCKETS: process.env.CANOPY_WEB_IMAGE_BUCKETS }
      : {}),
    ...publicBuildSettings,
    ...buildPlaceholders,
    NODE_OPTIONS: '--max-old-space-size=8192',
  };
  run(bin('next', web), ['build', '--turbopack'], { cwd: web, env });
  for (const { args } of bundles) run(bin('esbuild', web), args, { cwd: web });
}

function test() {
  prepare();
  run(bin('jest', web), ['--ci', '--config', 'jest.config.cjs'], { cwd: web });
}

/**
 * Starts the standalone server the way the self-host image lays it out, so
 * docker/start.mjs runs the boot check first. The self-host gates run the
 * image; this host path needs a database and the same environment.
 */
function start() {
  const standalone = join(web, '.next', 'standalone');
  const app = join(standalone, web);
  for (const path of [
    join(app, 'server.js'),
    join(web, 'dist', 'env-check.mjs'),
  ])
    if (!existsSync(path))
      throw new Error(`${path} is missing. Run pnpm run build:public first.`);
  const copy = (from, to) => {
    mkdirSync(resolve(to, '..'), { recursive: true });
    cpSync(from, to, { recursive: true });
  };
  copy(join(web, '.next', 'static'), join(app, '.next', 'static'));
  copy(join(web, 'public'), join(app, 'public'));
  for (const name of ['start.mjs', 'database-url.mjs'])
    copy(join(web, 'docker', name), join(app, 'docker', name));
  copy(join(web, 'dist', 'env-check.mjs'), join(app, 'dist', 'env-check.mjs'));
  run(process.execPath, [join(app, 'docker', 'start.mjs')], {
    env: { ...baseEnv(), NODE_ENV: 'production' },
  });
}

/** Applies the database migrations; the self-host image's migrate step runs the same script. */
function migrate() {
  run(process.execPath, [join(web, 'docker', 'migrate.mjs')]);
}

/**
 * Creates the first admin with the self-host command, building its bundle
 * when it is missing. Arguments after the mode pass through, so
 * `--password-stdin` reads this process's standard input.
 */
function createAdmin(args) {
  const bundle = join(web, 'dist', 'selfhost-create-admin.cjs');
  if (!existsSync(bundle)) {
    prepare();
    run(bin('esbuild', web), createAdminBundle.args, { cwd: web });
  }
  run(process.execPath, [join('dist', 'selfhost-create-admin.cjs'), ...args], {
    cwd: web,
  });
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const mode = process.argv[2];
  if (!modes.includes(mode))
    throw new Error(`Expected one of: ${modes.join(', ')}`);
  if (mode === 'create-admin') createAdmin(process.argv.slice(3));
  else ({ prepare, typecheck, build, test, start, migrate })[mode]();
}
