import { migrateAutomationRuns } from '../lib/daemon-automation-store-route';
import { hasMigrationRun, markMigrationRun } from '../lib/migrations';
import { getDataDir } from '../lib/paths';

const MIGRATION_KEY = 'automation_run_archive';

const migrations = new Map<string, Promise<void>>();

export function migrateAutomationRunArchive(): Promise<void> {
  const root = getDataDir();
  let migration = migrations.get(root);
  if (!migration) {
    migration = (async (): Promise<void> => {
      if (await hasMigrationRun(MIGRATION_KEY)) return;
      await migrateAutomationRuns();
      await markMigrationRun(MIGRATION_KEY);
    })();
    migrations.set(root, migration);
    migration.catch(() => {
      if (migrations.get(root) === migration) migrations.delete(root);
    });
  }
  return migration;
}
