import { CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_OPERATIONS } from '@canopy/core-runtime/node/external-projects/ledger-store';
import { CORE_PANEL_LAYOUT_OPERATIONS } from '@canopy/core-runtime/node/panels/daemon-panel-layout';
import { CORE_SCRIPT_ACTIONS_OPERATIONS } from '@canopy/core-runtime/node/script-actions';
import { W5_RECORD_PORT_OPERATIONS } from '@canopy/core-runtime/node/w5/record-port';
import { W5_HOSTED_BRANCH_RENAME_OPERATIONS } from '@canopy/core-runtime/node/w5/workspace-metadata/branch-rename-module';
import { W5_HOSTED_HOOK_PAUSE_OPERATIONS } from '@canopy/core-runtime/node/w5/workspace-metadata/hook-pause-module';
import { W5_HOSTED_HOOK_SETTINGS_OPERATIONS } from '@canopy/core-runtime/node/w5/workspace-metadata/hook-settings-module';
import { W5_HOSTED_METADATA_OPERATIONS } from '@canopy/core-runtime/node/w5/workspace-metadata/module';
import { W5_HOSTED_TYPE_CONVERT_OPERATIONS } from '@canopy/core-runtime/node/w5/workspace-metadata/type-convert-module';
import { W5_HOSTED_WORKTREE_CREATE_OPERATIONS } from '@canopy/core-runtime/node/w5/workspace-metadata/worktree-create-module';
import { W5_HOSTED_WORKTREE_REPAIR_OPERATIONS } from '@canopy/core-runtime/node/w5/workspace-metadata/worktree-repair-module';
import {
  W5_HOSTED_COWORK_CREATE_OPERATIONS,
  W5_HOSTED_COWORK_SETTINGS_OPERATIONS,
  W5_HOSTED_PLUGIN_DEFAULTS_OPERATIONS,
  W5_HOSTED_RETENTION_OPERATIONS,
  W5_HOSTED_SIDEBAR_GROUP_OPERATIONS,
  W5_HOSTED_WORKTREE_SETTINGS_OPERATIONS,
} from '@canopy/core-runtime/node/w5/workspace-metadata/worktree-settings-module';
import { W5_HOSTED_WORK_ENTRY_OPERATIONS } from '@canopy/core-runtime/node/work-entries/daemon-host';
import { CORE_WORKSPACE_READ_OPERATIONS } from '@canopy/core-runtime/node/workspace/core-workspace-read-module';
import { CORE_WORKSPACE_CONTEXT_OPERATIONS } from '@canopy/core-runtime/node/workspace/daemon-workspace-context';
import { CORE_WORKSPACE_ITEMS_DAEMON_OPERATIONS } from '@canopy/core-runtime/node/workspace/daemon-workspace-items';
import { CORE_WORKSPACE_LOCAL_REPOSITORY_OPERATIONS } from '@canopy/core-runtime/node/workspace/local-repositories';
import { CORE_WORKTREE_ACTIVITY_OPERATIONS } from '@canopy/core-runtime/node/worktree/daemon-worktree-activity';
import { CORE_WORKTREE_READ_OPERATIONS } from '@canopy/core-runtime/node/worktree/daemon-worktree-reads';
import { DAEMON_WORKTREE_SETUP_OPERATIONS } from '../scripts';
import * as destructiveJournal from '../w5-destructive-journal-host';
import type { DaemonRouteRegistryDomain } from './types';

export const WORKSPACE_ROUTE_REGISTRY: DaemonRouteRegistryDomain = {
  leaseBoundOperations: [
    'core.worktree.residue.get',
    ...destructiveJournal.W5_DESTRUCTIVE_JOURNAL_OPERATIONS,
    'core.workspace.instructions.get',
    'core.workspace.instructions.update',
    ...W5_RECORD_PORT_OPERATIONS,
    ...W5_HOSTED_METADATA_OPERATIONS,
    ...W5_HOSTED_HOOK_PAUSE_OPERATIONS,
    ...W5_HOSTED_BRANCH_RENAME_OPERATIONS,
    ...W5_HOSTED_WORKTREE_REPAIR_OPERATIONS,
    ...W5_HOSTED_WORKTREE_CREATE_OPERATIONS,
    ...W5_HOSTED_HOOK_SETTINGS_OPERATIONS,
    ...W5_HOSTED_TYPE_CONVERT_OPERATIONS,
    ...W5_HOSTED_WORKTREE_SETTINGS_OPERATIONS,
    ...W5_HOSTED_RETENTION_OPERATIONS,
    ...W5_HOSTED_COWORK_SETTINGS_OPERATIONS,
    ...W5_HOSTED_COWORK_CREATE_OPERATIONS,
    ...W5_HOSTED_PLUGIN_DEFAULTS_OPERATIONS,
    ...W5_HOSTED_SIDEBAR_GROUP_OPERATIONS,
    ...W5_HOSTED_WORK_ENTRY_OPERATIONS,
    // CAN-4737: the setup cancel, like the other peer worktree writes.
    ...DAEMON_WORKTREE_SETUP_OPERATIONS,
    ...CORE_WORKSPACE_READ_OPERATIONS,
    ...CORE_WORKSPACE_ITEMS_DAEMON_OPERATIONS,
    ...CORE_WORKSPACE_CONTEXT_OPERATIONS,
    ...CORE_WORKTREE_READ_OPERATIONS,
    ...CORE_WORKTREE_ACTIVITY_OPERATIONS,
    ...CORE_PANEL_LAYOUT_OPERATIONS,
    // CAN-9910: script actions sole writer, scanner and event stream.
    ...CORE_SCRIPT_ACTIONS_OPERATIONS,
    ...CORE_WORKSPACE_LOCAL_REPOSITORY_OPERATIONS,
    // CAN-9912: the external project imports ledger (Electron main's peer).
    ...CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_OPERATIONS,
  ],
  leaseBoundPrefixes: ['core.repoShadow.', 'core.workspace.repoRules.'],
  sameKeyFencedOperations: [
    ...W5_HOSTED_METADATA_OPERATIONS,
    ...W5_HOSTED_HOOK_PAUSE_OPERATIONS,
    ...W5_HOSTED_BRANCH_RENAME_OPERATIONS,
    ...W5_HOSTED_WORKTREE_REPAIR_OPERATIONS,
    ...W5_HOSTED_WORKTREE_CREATE_OPERATIONS,
    ...W5_HOSTED_HOOK_SETTINGS_OPERATIONS,
    ...W5_HOSTED_TYPE_CONVERT_OPERATIONS,
    ...W5_HOSTED_WORKTREE_SETTINGS_OPERATIONS,
    ...W5_HOSTED_RETENTION_OPERATIONS,
    ...W5_HOSTED_COWORK_SETTINGS_OPERATIONS,
    ...W5_HOSTED_COWORK_CREATE_OPERATIONS,
    ...W5_HOSTED_PLUGIN_DEFAULTS_OPERATIONS,
    // The reorder and pin: the read-only list takes no idempotency key.
    'core.workEntry.reorder',
    'core.workEntry.update',
  ],
};
