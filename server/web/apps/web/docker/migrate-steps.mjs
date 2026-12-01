import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * The Prisma CLI, looked up under `apps/web/node_modules/.bin` and then the
 * root `node_modules/.bin`, the way `pnpm run` finds package binaries. Paths
 * are relative to the working directory: `/app` in the image, the source
 * root for `pnpm run migrate:public`.
 */
export function prismaBin(cwd = process.cwd()) {
  const suffix = process.platform === 'win32' ? '.cmd' : '';
  for (const directory of ['apps/web', '.']) {
    const path = resolve(
      cwd,
      directory,
      'node_modules',
      '.bin',
      `prisma${suffix}`,
    );
    if (existsSync(path)) return path;
  }
  throw new Error(
    'The Prisma CLI is not installed. Run pnpm install --frozen-lockfile first.',
  );
}

/**
 * The steps the migration service runs, in order. Each one must be
 * idempotent, because it runs again on every start and every upgrade.
 *
 * The curated Blueprint seed is data, not schema, so it runs after
 * `migrate deploy` rather than as a migration: every upgrade reconciles the
 * stored Blueprints with the ones that shipped. It needs only `DATABASE_URL`.
 * A seed failure fails the run, so the app never starts with empty project
 * pickers.
 *
 * `command` is resolved when the step runs, so importing this module never
 * needs an installed CLI.
 */
export const MIGRATE_STEPS = [
  {
    name: 'prisma migrate deploy',
    command: () => prismaBin(),
    args: ['migrate', 'deploy', '--config', 'apps/web/prisma.config.ts'],
  },
  {
    name: 'seed curated Blueprints',
    command: () => process.execPath,
    args: ['apps/web/dist/seed-curated-blueprints.cjs'],
  },
];

/** Looks a step up by name. */
export function migrateStep(name) {
  const step = MIGRATE_STEPS.find((candidate) => candidate.name === name);
  if (!step) throw new Error(`Unknown migration step: ${name}`);
  return step;
}
