import {
  createPreferenceFormatMigrations,
  type ChatSummaryModelSelectionMigrationSnapshot,
  type LocalMemoryModelMigrationSnapshot,
  type PreferenceMigrationSnapshots,
} from '@canopy/desktop-shared/node/preferences/preference-format-migrations';
import { hasMigrationRun, markMigrationRun } from './migrations';
import {
  readPreferencesFile,
  updatePreferencesFile,
  peekPreferencesLoadError,
  hasPersistedPreferencesFile,
  readStoredPreferencesPayload,
} from './preferences-store';
const migrations = createPreferenceFormatMigrations({
  ledger: {
    hasRun: (key) => hasMigrationRun(key),
    markRun: (key) => markMigrationRun(key),
  },
  store: {
    read: () => readPreferencesFile(),
    update: (updater) => updatePreferencesFile(updater),
    peekLoadError: () => peekPreferencesLoadError(),
    hasPersistedState: () => hasPersistedPreferencesFile(),
    readStoredPayload: () => readStoredPreferencesPayload(),
  },
});
export const migrateChatSummaryModelSelection = (
  capturedSnapshot?: ChatSummaryModelSelectionMigrationSnapshot,
): Promise<void> =>
  migrations.migrateChatSummaryModelSelection(capturedSnapshot);

export const migrateApprovalDefaultsToFullAccess = (
  hadPersistedPreferencesAtStartup?: boolean,
): Promise<void> =>
  migrations.migrateApprovalDefaultsToFullAccess(
    hadPersistedPreferencesAtStartup,
  );

export const migrateClaudeWorkerModesToCanopy = (): Promise<void> =>
  migrations.migrateClaudeWorkerModesToCanopy();

export const migrateSidebarRemoteControlVisible = (): Promise<void> =>
  migrations.migrateSidebarRemoteControlVisible();

export const migrateSidebarMorePagesToMain = (): Promise<void> =>
  migrations.migrateSidebarMorePagesToMain();

export const migrateLocalMemoryDefaultOn = (): Promise<void> =>
  migrations.migrateLocalMemoryDefaultOn();

export const migrateSidebarManualSortDefault = (): Promise<void> =>
  migrations.migrateSidebarManualSortDefault();

export const migrateOpenAppLinksInBuiltInBrowserDefault = (): Promise<void> =>
  migrations.migrateOpenAppLinksInBuiltInBrowserDefault();

export const capturePreferenceMigrationSnapshots =
  (): Promise<PreferenceMigrationSnapshots> =>
    migrations.capturePreferenceMigrationSnapshots();

export const migrateLocalMemoryModelFromSummary = (
  capturedSnapshot?: LocalMemoryModelMigrationSnapshot,
): Promise<void> =>
  migrations.migrateLocalMemoryModelFromSummary(capturedSnapshot);
