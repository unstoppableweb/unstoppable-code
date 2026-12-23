import { CORE_COWORK_CHAT_PROJECT_OPERATIONS } from '@canopy/protocol/canopy-core';
import { DAEMON_ORG_MEMBER_MULTI_REPO_OPERATIONS } from '../org-member-multi-repo-create';
import { CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_OPERATIONS } from '@canopy/core-runtime/node/external-projects/ledger-store';
import { CORE_PANEL_LAYOUT_OPERATIONS } from '@canopy/core-runtime/node/panels/daemon-panel-layout';
import { CORE_SCRIPT_ACTIONS_OPERATIONS } from '@canopy/core-runtime/node/script-actions';
import {
  CORE_SUMMARY_KEYED_WRITE_OPERATIONS,
  CORE_SUMMARY_WRITE_OPERATIONS,
} from '@canopy/core-runtime/node/summary';
import { W5_RECORD_PORT_OPERATIONS } from '@canopy/core-runtime/node/w5/record-port';
import { W5_HOSTED_BRANCH_RENAME_OPERATIONS } from '@canopy/core-runtime/node/w5/workspace-metadata/branch-rename-module';
import { W5_HOSTED_HOOK_PAUSE_OPERATIONS } from '@canopy/core-runtime/node/w5/workspace-metadata/hook-pause-module';
import { W5_HOSTED_HOOK_SETTINGS_OPERATIONS } from '@canopy/core-runtime/node/w5/workspace-metadata/hook-settings-module';
import { W5_HOSTED_METADATA_OPERATIONS } from '@canopy/core-runtime/node/w5/workspace-metadata/module';
import { W5_HOSTED_SOURCE_REPO_INIT_OPERATIONS } from '@canopy/core-runtime/node/w5/workspace-metadata/source-repo-init-module';
import { W5_HOSTED_TYPE_CONVERT_OPERATIONS } from '@canopy/core-runtime/node/w5/workspace-metadata/type-convert-module';
import { W5_HOSTED_BOUND_CREATE_OPERATIONS } from '@canopy/core-runtime/node/w5/workspace-metadata/bound-create-module';
import { W5_HOSTED_WORKTREE_CREATE_OPERATIONS } from '@canopy/core-runtime/node/w5/workspace-metadata/worktree-create-module';
import { W5_HOSTED_WORKTREE_REPAIR_OPERATIONS } from '@canopy/core-runtime/node/w5/workspace-metadata/worktree-repair-module';
import { W5_HOSTED_WORKTREE_REPO_MEMBERSHIP_OPERATIONS } from '@canopy/core-runtime/node/w5/workspace-metadata/worktree-repo-membership-module';
import {
  W5_HOSTED_COWORK_CREATE_OPERATIONS,
  W5_HOSTED_COWORK_SETTINGS_OPERATIONS,
  W5_HOSTED_PLUGIN_DEFAULTS_OPERATIONS,
  W5_HOSTED_RETENTION_OPERATIONS,
  W5_HOSTED_SIDEBAR_GROUP_OPERATIONS,
  W5_HOSTED_WORKTREE_SETTINGS_OPERATIONS,
} from '@canopy/core-runtime/node/w5/workspace-metadata/worktree-settings-module';
import { W5_HOSTED_WORK_ENTRY_OPERATIONS } from '@canopy/core-runtime/node/work-entries/daemon-host';
import { CORE_WORK_ENTRY_LIFECYCLE_WRITE_OPERATIONS } from '@canopy/core-runtime/node/work-entries/daemon-lifecycle-writes';
import { CORE_WORKSPACE_READ_OPERATIONS } from '@canopy/core-runtime/node/workspace/core-workspace-read-module';
import { CORE_WORKSPACE_CONTEXT_OPERATIONS } from '@canopy/core-runtime/node/workspace/daemon-workspace-context';
import { CORE_WORKSPACE_FOREIGN_ACTIVITY_OPERATIONS } from '@canopy/core-runtime/node/workspace/daemon-foreign-activity';
import { CORE_WORKSPACE_ITEMS_DAEMON_OPERATIONS } from '@canopy/core-runtime/node/workspace/daemon-workspace-items';
import { CORE_WORKSPACE_IMPORT_REFUSAL_DAEMON_OPERATIONS } from '@canopy/core-runtime/node/workspace/import-refusal-module';
import { CORE_WORKSPACE_LOCAL_REPOSITORY_OPERATIONS } from '@canopy/core-runtime/node/workspace/local-repositories';
import { CORE_WORKSPACE_PERSONAL_UPGRADE_CONVERSION_OPERATIONS } from '@canopy/core-runtime/node/workspace/personal-upgrade-conversion';
import { CORE_WORKSPACE_PERSONAL_UPGRADE_HOST_OPERATIONS } from '../personal-upgrade-host-channel';
import { CORE_ACTIVITY_BG_TASKS_OPERATIONS } from '@canopy/core-runtime/node/activity/bg-tasks';
import { CORE_ACTIVITY_OUTPUT_POLLING_OPERATIONS } from '@canopy/core-runtime/node/activity/output-poller';
import { CORE_CLONE_JOB_OPERATIONS } from '@canopy/core-runtime/node/clone-jobs/registry';
import { CORE_WORKTREE_ACTIVITY_OPERATIONS } from '@canopy/core-runtime/node/worktree/daemon-worktree-activity';
import { CORE_WORKTREE_READ_OPERATIONS } from '@canopy/core-runtime/node/worktree/daemon-worktree-reads';
import { CORE_WORKTREE_BRANCH_NAMING_OPERATIONS } from '@canopy/core-runtime/node/worktree/branch-naming-run';
import { CORE_WORKTREE_RECOVERY_OPERATIONS } from '@canopy/core-runtime/node/worktree/daemon-worktree-recovery';
import { DAEMON_WORKTREE_SETUP_OPERATIONS } from '../scripts';
import { CORE_WORKTREE_DISCARD_EXECUTE_OPERATIONS } from '@canopy/core-runtime/node/worktree/discard-module';
import { CORE_WORKSPACE_SPLIT_TEMPORARY_APPROVAL_OPERATIONS } from '@canopy/core-runtime/node/workspace/split-temporary-preview';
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
    ...W5_HOSTED_WORKTREE_REPO_MEMBERSHIP_OPERATIONS,
    ...W5_HOSTED_WORKTREE_CREATE_OPERATIONS,
    ...W5_HOSTED_HOOK_SETTINGS_OPERATIONS,
    ...W5_HOSTED_SOURCE_REPO_INIT_OPERATIONS,
    ...W5_HOSTED_TYPE_CONVERT_OPERATIONS,
    // CAN-9907 L0 D1: the setup's bound workspace creates (desktop peer).
    ...W5_HOSTED_BOUND_CREATE_OPERATIONS,
    ...CORE_WORKSPACE_IMPORT_REFUSAL_DAEMON_OPERATIONS,
    ...W5_HOSTED_WORKTREE_SETTINGS_OPERATIONS,
    ...W5_HOSTED_RETENTION_OPERATIONS,
    ...W5_HOSTED_COWORK_SETTINGS_OPERATIONS,
    ...W5_HOSTED_COWORK_CREATE_OPERATIONS,
    ...W5_HOSTED_PLUGIN_DEFAULTS_OPERATIONS,
    ...W5_HOSTED_SIDEBAR_GROUP_OPERATIONS,
    ...W5_HOSTED_WORK_ENTRY_OPERATIONS,
    ...CORE_WORK_ENTRY_LIFECYCLE_WRITE_OPERATIONS,
    // CAN-4737: the setup cancel, like the other peer worktree writes.
    ...DAEMON_WORKTREE_SETUP_OPERATIONS,
    ...CORE_WORKSPACE_READ_OPERATIONS,
    ...CORE_WORKSPACE_ITEMS_DAEMON_OPERATIONS,
    ...CORE_WORKSPACE_CONTEXT_OPERATIONS,
    ...CORE_WORKSPACE_FOREIGN_ACTIVITY_OPERATIONS,
    ...CORE_WORKTREE_READ_OPERATIONS,
    ...CORE_WORKTREE_BRANCH_NAMING_OPERATIONS,
    ...CORE_WORKTREE_RECOVERY_OPERATIONS,
    ...CORE_SUMMARY_WRITE_OPERATIONS,
    ...CORE_WORKTREE_ACTIVITY_OPERATIONS,
    ...CORE_ACTIVITY_OUTPUT_POLLING_OPERATIONS,
    ...CORE_ACTIVITY_BG_TASKS_OPERATIONS,
    ...CORE_CLONE_JOB_OPERATIONS,
    ...CORE_PANEL_LAYOUT_OPERATIONS,
    // CAN-9910: script actions sole writer, scanner and event stream.
    ...CORE_SCRIPT_ACTIONS_OPERATIONS,
    ...CORE_WORKSPACE_LOCAL_REPOSITORY_OPERATIONS,
    // CAN-9912: the external project imports ledger (Electron main's peer).
    ...CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_OPERATIONS,
    // CAN-9912 L6 (stacked on CAN-6995): unstarted Cowork send rollback.
    'core.workspace.cowork.send.rollback',
    // CAN-9912 L6: Cowork (chat project) instructions, template share, and provisioning.
    ...CORE_COWORK_CHAT_PROJECT_OPERATIONS,
    // CAN-9912 L6: member multi-repo project creation.
    ...DAEMON_ORG_MEMBER_MULTI_REPO_OPERATIONS,
    // CAN-9912 L6: shared multi-repo project creation coordinator.
    'core.workspace.sharedMultiRepo.create',
    'core.workspace.sharedMultiRepo.resumePending',
    // CAN-9912 L6: worktree discard execute (lease-bound proven desktop peer).
    ...CORE_WORKTREE_DISCARD_EXECUTE_OPERATIONS,
    'core.workspace.removal.hostStep',
    'core.workspace.delete',
    // CAN-9912 L6: temporary-workspace split destructive approval mint & consume (lease-bound proven desktop peer).
    ...CORE_WORKSPACE_SPLIT_TEMPORARY_APPROVAL_OPERATIONS,
    // CAN-9912 L6: personal-to-organization project conversion & status (Electron main's peer).
    ...CORE_WORKSPACE_PERSONAL_UPGRADE_CONVERSION_OPERATIONS,
    ...CORE_WORKSPACE_PERSONAL_UPGRADE_HOST_OPERATIONS,
  ],
  leaseBoundPrefixes: [
    'core.repoShadow.',
    'core.workspace.repoRules.',
    // CAN-9905: work entry auto-delete arms and archive-on-merge, its one writer.
    'core.workEntry.autoDelete.',
  ],
  sameKeyFencedOperations: [
    'core.workspace.delete',
    ...W5_HOSTED_METADATA_OPERATIONS,
    ...W5_HOSTED_HOOK_PAUSE_OPERATIONS,
    ...W5_HOSTED_BRANCH_RENAME_OPERATIONS,
    ...W5_HOSTED_WORKTREE_REPAIR_OPERATIONS,
    ...W5_HOSTED_WORKTREE_CREATE_OPERATIONS,
    ...W5_HOSTED_HOOK_SETTINGS_OPERATIONS,
    ...W5_HOSTED_SOURCE_REPO_INIT_OPERATIONS,
    ...W5_HOSTED_TYPE_CONVERT_OPERATIONS,
    ...W5_HOSTED_WORKTREE_SETTINGS_OPERATIONS,
    ...W5_HOSTED_RETENTION_OPERATIONS,
    ...W5_HOSTED_COWORK_SETTINGS_OPERATIONS,
    ...W5_HOSTED_COWORK_CREATE_OPERATIONS,
    ...W5_HOSTED_PLUGIN_DEFAULTS_OPERATIONS,
    // Reorder and update: the read-only list takes no idempotency key.
    'core.workEntry.reorder',
    'core.workEntry.update',
    ...CORE_WORK_ENTRY_LIFECYCLE_WRITE_OPERATIONS,
    // CAN-9910: summary regeneration and manual refresh keyed instructions.
    ...CORE_SUMMARY_KEYED_WRITE_OPERATIONS,
  ],
};
