import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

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

export function migrateStep(name) {
  const step = MIGRATE_STEPS.find((candidate) => candidate.name === name);
  if (!step) throw new Error(`Unknown migration step: ${name}`);
  return step;
}
