import { DEFAULT_COWORK_WORKSPACE_NAME } from './cowork-workspace-crud';
import { hasMigrationRun, markMigrationRun } from './migrations';
import { renameDefaultCoworkWorkspaceRecord } from './cowork-workspace-records';
import {
  DEFAULT_COWORK_WORKSPACE_ID,
  LEGACY_DEFAULT_COWORK_WORKSPACE_NAMES,
} from '@canopy/desktop-shared/types';

const MIGRATION_KEY = 'default_cowork_workspace_chats_name';

export async function migrateDefaultCoworkWorkspaceName(): Promise<void> {
  if (await hasMigrationRun(MIGRATION_KEY)) return;

  const { authority } = await renameDefaultCoworkWorkspaceRecord({
    source: 'default_cowork_name_migration',
    workspaceId: DEFAULT_COWORK_WORKSPACE_ID,
    name: DEFAULT_COWORK_WORKSPACE_NAME,
    onlyWhenNamed: LEGACY_DEFAULT_COWORK_WORKSPACE_NAMES,
  });

  if (authority !== 'ok' && authority !== 'absent') return;

  await markMigrationRun(MIGRATION_KEY);
}
