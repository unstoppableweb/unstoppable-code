import { basename, dirname, join } from 'node:path';

export function createMigrationsLastGoodPath(filePath: string): string {
  return join(dirname(filePath), 'migrations.last-good.json');
}

export function createMigrationsDamagedPath(
  filePath: string,
  stamp: string,
): string {
  return join(dirname(filePath), `migrations.damaged-${stamp}.json`);
}

export function isMigrationsDamagedFileName(name: string): boolean {
  return /^migrations\.damaged-.+\.json$/.test(basename(name));
}
