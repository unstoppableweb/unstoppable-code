import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
} from '@canopy/desktop-shared/types';
import {
  splitFlatChatTabsIntoEntries,
  startDaemonFlatChatSplit,
} from './cowork-work-entry-migration';
import { hasMigrationRun, markMigrationRun } from './migrations';
import { isChatStateConstructionAdmitted } from '../services/chat-state-construction-gate';

export const APP_ADVISOR_WORK_ENTRIES_MIGRATION_KEY =
  'app_advisor_work_entries';

export async function migrateAppAdvisorChatsToWorkEntries(): Promise<void> {
  if (await hasMigrationRun(APP_ADVISOR_WORK_ENTRIES_MIGRATION_KEY)) {
    return;
  }
  if (!isChatStateConstructionAdmitted()) {
    startDaemonFlatChatSplit({
      migrationKeys: [APP_ADVISOR_WORK_ENTRIES_MIGRATION_KEY],
      step: 'migration.app_managed_chats',
      slots: () =>
        Promise.resolve([
          {
            workspaceId: APP_ADVISOR_PROJECT_ID,
            legacySlotId: APP_ADVISOR_WORKTREE_ID,
          },
        ]),
    });
    return;
  }

  await splitFlatChatTabsIntoEntries(
    APP_ADVISOR_PROJECT_ID,
    APP_ADVISOR_WORKTREE_ID,
  );
  await markMigrationRun(APP_ADVISOR_WORK_ENTRIES_MIGRATION_KEY);
}
