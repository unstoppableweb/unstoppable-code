import {
  CANOPY_INSTRUCTION_DEFINITIONS,
  CORE_WORKTREE_RECOVERY_INSTRUCTIONS,
  CORE_WORKTREE_SETUP_INSTRUCTIONS,
  CORE_COWORK_FOLDER_INSTRUCTIONS,
  CORE_CATALOG_CAPABILITY_SETUP_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_SOURCE_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_SKILL_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_REMOVAL_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_HARNESS_INSTALL_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_PROXY_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_PUBLISH_INSTRUCTION_DEFINITIONS,
  CORE_INTEGRATION_MCP_ACCOUNT_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_QUESTION_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_COLLECTION_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_TRANSFER_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_INPUT_DELIVERY_INSTRUCTION_DEFINITIONS,
  CORE_MEMORY_INSTRUCTION_DEFINITIONS,
  CORE_MEMORY_MAINTENANCE_INSTRUCTION_DEFINITIONS,
  CORE_ARCHIVE_INSTRUCTION_DEFINITIONS,
  CORE_LOCAL_SANDBOX_INSTRUCTIONS,
  CORE_CONFIG_INSTRUCTION_DEFINITIONS,
  CORE_INITIATED_WORK_WATCHER_INSTRUCTION_DEFINITIONS,
  CORE_HOOK_RUN_INSTRUCTION_DEFINITIONS,
  CORE_AGENT_DEFERRED_TOOLS_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_VISUAL_STAGE_INSTRUCTION_DEFINITIONS,
  CORE_FEEDBACK_INSTRUCTION_DEFINITIONS,
  CORE_MANAGED_DELEGATION_INSTRUCTION_DEFINITIONS,
  CORE_PLAN_INSTRUCTION_DEFINITIONS,
  CORE_PUBLICATION_COMMENT_INSTRUCTION_DEFINITIONS,
  CORE_PUBLICATION_COMMENT_THREAD_INSTRUCTION_DEFINITIONS,
  CORE_REVIEW_INSTRUCTION_DEFINITIONS,
  CORE_SIDEBAR_GROUP_INSTRUCTION_DEFINITIONS,
  CORE_WORK_ENTRY_INSTRUCTION_DEFINITIONS,
  type WORKER_FILESYSTEM_WRITE_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_HELPER_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_RUN_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_SIGN_IN_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_TURN_CONTROL_INSTRUCTION_DEFINITIONS,
  WORKER_CATALOG_INSTRUCTION_DEFINITIONS,
  WORKER_GIT_REPOSITORY_CREATION_INSTRUCTION_DEFINITIONS,
  composeCanopyInstructionRegistries,
  type WorkerFilesystemEntryInstructionDefinitions,
} from '@canopy/protocol/canopy-core';
import { CORE_WORKSPACE_METADATA_COMMAND_DEFINITIONS } from '@canopy/core-runtime/node/workspace/metadata-commands';
import { CORE_WORKSPACE_LIFECYCLE_COMMAND_DEFINITIONS } from '@canopy/core-runtime/node/workspace/lifecycle-commands';
import { CORE_WORKSPACE_GUARDED_COMMAND_DEFINITIONS } from '@canopy/core-runtime/node/workspace/guarded-commands';
import { CORE_SOURCE_COMPOSITION_COMMAND_DEFINITIONS } from '@canopy/core-runtime/node/workspace/source-composition-commands';

// Credential writes forwarded to the daemon vault (CAN-9913 PR 7.9j):
// core-integration-adapter now serves these by routing through the seam
// (DAEMON_DOMAIN_IDS.integrationCredential). They are included in the
// composition registry so the runtime can dispatch them.
// CAN-9905: code-graph snapshot import is core-daemon's alone; this
// dispatcher registers no copy, so a relayed call is an unknown operation.
// CAN-9910: Bot sharing (`core.bots.share.*`) is core-daemon's alone; the
// desktop dispatcher registers no copy and calls it only through the owner
// daemon client.
// CAN-9909 8-C S31b: the turn launch is core-daemon's alone; Electron main
// sends it only on its proven-peer daemon session.
// CAN-9905: the Claude terminal launch chat-tab transaction and its
// settlement are core-daemon's chat host's alone; Electron main sends them
// only on its daemon session (daemon-claude-terminal-launch-route.ts).
const {
  'worker.codeGraph.snapshot.import': codeGraphSnapshotImport,
  'core.chat.turn.launch': chatTurnLaunch,
  'core.bots.share.state': botShareState,
  'core.bots.share.publish': botSharePublish,
  'core.bots.share.stop': botShareStop,
  'core.bots.share.deletion': botShareDeletion,
  'core.bots.share.import': botShareImport,
  // CAN-9910 run-advisor S1: core-daemon alone runs and writes the turn.
  'worker.pipeline.advisor.run': pipelineAdvisorRun,
  'core.terminal.claude.launch': claudeTerminalLaunch,
  'core.terminal.claude.launch.settle': claudeTerminalLaunchSettle,
  ...DESKTOP_BASE_INSTRUCTION_DEFINITIONS
} = CANOPY_INSTRUCTION_DEFINITIONS;
void codeGraphSnapshotImport;
void chatTurnLaunch;
void botShareState;
void botSharePublish;
void botShareStop;
void botShareDeletion;
void botShareImport;
void pipelineAdvisorRun;
void claudeTerminalLaunch;
void claudeTerminalLaunchSettle;

// The code review state writes (CAN-4167 PR 2c). Generation
// (`core.review.create`) and view-open polling (`core.review.view.setOpen`)
// are core-daemon's alone (CAN-9910); resolve isn't served yet because
// code-review persistence has no status change under its lock.
const {
  'core.review.create': reviewCreate,
  'core.review.view.setOpen': reviewViewSetOpen,
  'core.review.comment.resolve': reviewResolve,
  ...CORE_REVIEW_STATE_INSTRUCTION_DEFINITIONS
} = CORE_REVIEW_INSTRUCTION_DEFINITIONS;
void reviewCreate;
void reviewViewSetOpen;
void reviewResolve;

// The Work Entry writes this dispatcher serves (CAN-4727 L7b). Each joins as
// its leg lands; an unserved one stays out, so it answers
// capability_unavailable rather than lacking an owner.
const CORE_WORK_ENTRY_SERVED_INSTRUCTION_DEFINITIONS = {
  'core.workEntry.reorder':
    CORE_WORK_ENTRY_INSTRUCTION_DEFINITIONS['core.workEntry.reorder'],
  'core.workEntry.delete':
    CORE_WORK_ENTRY_INSTRUCTION_DEFINITIONS['core.workEntry.delete'],
  'core.workEntry.update':
    CORE_WORK_ENTRY_INSTRUCTION_DEFINITIONS['core.workEntry.update'],
};
// The sidebar group writes it serves (CAN-4727 L7c; group.move in its own
// leg).
const CORE_SIDEBAR_GROUP_SERVED_INSTRUCTION_DEFINITIONS = {
  'core.sidebar.group.create':
    CORE_SIDEBAR_GROUP_INSTRUCTION_DEFINITIONS['core.sidebar.group.create'],
  'core.sidebar.group.update':
    CORE_SIDEBAR_GROUP_INSTRUCTION_DEFINITIONS['core.sidebar.group.update'],
  'core.sidebar.group.ungroup':
    CORE_SIDEBAR_GROUP_INSTRUCTION_DEFINITIONS['core.sidebar.group.ungroup'],
  'core.sidebar.group.item.move':
    CORE_SIDEBAR_GROUP_INSTRUCTION_DEFINITIONS['core.sidebar.group.item.move'],
  'core.sidebar.group.move':
    CORE_SIDEBAR_GROUP_INSTRUCTION_DEFINITIONS['core.sidebar.group.move'],
};
// A member's own Hide of a suggested Bot (CAN-9818), sent on to the
// organization's hosted web core; the rest of capability setup stays there.
const CORE_SUGGESTED_BOTS_INSTRUCTION_DEFINITIONS = {
  'core.catalog.suggestedBots.hide':
    CORE_CATALOG_CAPABILITY_SETUP_INSTRUCTION_DEFINITIONS[
      'core.catalog.suggestedBots.hide'
    ],
};
// Local collections (CAN-4170 PR 3b), and import: PR 4a serves its analyze
// mode, PR 4c its commit mode and PR 4d its install mode.
const CORE_CATALOG_COLLECTION_LOCAL_INSTRUCTION_DEFINITIONS =
  CORE_CATALOG_COLLECTION_INSTRUCTION_DEFINITIONS;

/**
 * Explicit type of DESKTOP_INSTRUCTION_DEFINITIONS. Declaration emit names
 * these registries instead of serializing the inferred intersection, which
 * outgrew the compiler's limit (TS7056). Add every new registry to both.
 */
export type DesktopInstructionDefinitions =
  typeof DESKTOP_BASE_INSTRUCTION_DEFINITIONS &
    typeof CORE_WORKTREE_RECOVERY_INSTRUCTIONS &
    typeof CORE_WORKTREE_SETUP_INSTRUCTIONS &
    typeof CORE_COWORK_FOLDER_INSTRUCTIONS &
    typeof WORKER_GIT_REPOSITORY_CREATION_INSTRUCTION_DEFINITIONS &
    typeof WORKER_AGENT_HELPER_INSTRUCTION_DEFINITIONS &
    typeof WORKER_AGENT_RUN_INSTRUCTION_DEFINITIONS &
    typeof WORKER_AGENT_TURN_CONTROL_INSTRUCTION_DEFINITIONS &
    typeof WORKER_AGENT_SIGN_IN_INSTRUCTION_DEFINITIONS &
    typeof CORE_WORKSPACE_METADATA_COMMAND_DEFINITIONS &
    typeof CORE_WORKSPACE_LIFECYCLE_COMMAND_DEFINITIONS &
    typeof CORE_WORKSPACE_GUARDED_COMMAND_DEFINITIONS &
    typeof CORE_SOURCE_COMPOSITION_COMMAND_DEFINITIONS &
    typeof CORE_CHAT_QUESTION_INSTRUCTION_DEFINITIONS &
    typeof CORE_CATALOG_INSTRUCTION_DEFINITIONS &
    typeof CORE_CATALOG_SOURCE_INSTRUCTION_DEFINITIONS &
    typeof CORE_CATALOG_SKILL_INSTRUCTION_DEFINITIONS &
    typeof CORE_CATALOG_MCP_REMOVAL_INSTRUCTION_DEFINITIONS &
    typeof CORE_CATALOG_MCP_HARNESS_INSTALL_INSTRUCTION_DEFINITIONS &
    typeof CORE_CATALOG_MCP_PROXY_INSTRUCTION_DEFINITIONS &
    typeof CORE_CATALOG_PUBLISH_INSTRUCTION_DEFINITIONS &
    typeof CORE_INTEGRATION_MCP_ACCOUNT_INSTRUCTION_DEFINITIONS &
    typeof CORE_SUGGESTED_BOTS_INSTRUCTION_DEFINITIONS &
    typeof WORKER_CATALOG_INSTRUCTION_DEFINITIONS &
    typeof CORE_CHAT_TRANSFER_INSTRUCTION_DEFINITIONS &
    typeof CORE_CHAT_INPUT_DELIVERY_INSTRUCTION_DEFINITIONS &
    typeof CORE_MEMORY_INSTRUCTION_DEFINITIONS &
    typeof CORE_MEMORY_MAINTENANCE_INSTRUCTION_DEFINITIONS &
    typeof CORE_ARCHIVE_INSTRUCTION_DEFINITIONS &
    typeof CORE_LOCAL_SANDBOX_INSTRUCTIONS &
    typeof CORE_CONFIG_INSTRUCTION_DEFINITIONS &
    typeof CORE_INITIATED_WORK_WATCHER_INSTRUCTION_DEFINITIONS &
    typeof CORE_HOOK_RUN_INSTRUCTION_DEFINITIONS &
    typeof CORE_AGENT_DEFERRED_TOOLS_INSTRUCTION_DEFINITIONS &
    typeof CORE_CHAT_VISUAL_STAGE_INSTRUCTION_DEFINITIONS &
    typeof CORE_MANAGED_DELEGATION_INSTRUCTION_DEFINITIONS &
    typeof CORE_PLAN_INSTRUCTION_DEFINITIONS &
    typeof CORE_REVIEW_STATE_INSTRUCTION_DEFINITIONS &
    typeof CORE_PUBLICATION_COMMENT_INSTRUCTION_DEFINITIONS &
    typeof CORE_PUBLICATION_COMMENT_THREAD_INSTRUCTION_DEFINITIONS &
    typeof CORE_CATALOG_COLLECTION_LOCAL_INSTRUCTION_DEFINITIONS &
    typeof CORE_WORK_ENTRY_SERVED_INSTRUCTION_DEFINITIONS &
    typeof CORE_SIDEBAR_GROUP_SERVED_INSTRUCTION_DEFINITIONS &
    typeof CORE_FEEDBACK_INSTRUCTION_DEFINITIONS;

/**
 * The desktop dispatcher's instructions: the composed registry, which carries
 * the entry instructions (CAN-5502) and create/save (CAN-5518), plus the
 * W5 metadata commands (W7a, DM-1: the in-process dispatcher only; the
 * daemon composes them in W7a-3), the lifecycle commands (W7b-3 creates
 * and W7b-2a archive, delete and restore; D-1(a): the in-process dispatcher
 * only), the guarded W5 commands (W7b-1b/1c, D-1(a): the in-process
 * dispatcher only, over the Electron boundaries of W5d2's M-1(a)) and
 * the keyed source, composition, rename and fork lifecycles (W7b-4,
 * D-1(a): this dispatcher only, whose handlers call the Electron boundaries)
 * and `core.chat.question.respond` (CAN-4128), the registry the web core also
 * serves, the catalog selection write, marketplace and install changes and
 * the in-process worker's materialize and release (CAN-4123, this
 * dispatcher only), the skill catalog (CAN-4124, this dispatcher only) and
 * the portable chat transfer instructions (CAN-4113, this dispatcher only),
 * the memory save (CAN-5993), the agent watcher writes (CAN-5994), the
 * deferred tools load (CAN-5995), the ShowVisual staging write
 * (CAN-5996), the managed delegation controls (CAN-6291), the MCP
 * account connect (CAN-6176 PR 4a), the worktree setup cancel (CAN-4097),
 * the tracked-plan writes (CAN-4165 PR 3b-2), import (PR 5a) and the
 * detected-plan writes (PR 5b), the code review state writes (CAN-4167
 * PR 2c), the shared-run comment seen marker (CAN-4169 PR 2) and comment
 * thread writes (PR 3b), a member's Hide of a suggested Bot (CAN-9818) and the turn and memory feedback writes
 * (CAN-4171 B3a), this dispatcher only.
 * Composing throws on a name two maps define, so a registry that later
 * gains one of these fails at startup instead of serving two definitions.
 */
export const DESKTOP_INSTRUCTION_DEFINITIONS: DesktopInstructionDefinitions =
  composeCanopyInstructionRegistries(
    DESKTOP_BASE_INSTRUCTION_DEFINITIONS,
    CORE_WORKTREE_RECOVERY_INSTRUCTIONS,
    CORE_WORKTREE_SETUP_INSTRUCTIONS,
    CORE_COWORK_FOLDER_INSTRUCTIONS,
    WORKER_GIT_REPOSITORY_CREATION_INSTRUCTION_DEFINITIONS,
    WORKER_AGENT_HELPER_INSTRUCTION_DEFINITIONS,
    WORKER_AGENT_RUN_INSTRUCTION_DEFINITIONS,
    WORKER_AGENT_TURN_CONTROL_INSTRUCTION_DEFINITIONS,
    WORKER_AGENT_SIGN_IN_INSTRUCTION_DEFINITIONS,
    CORE_WORKSPACE_METADATA_COMMAND_DEFINITIONS,
    CORE_WORKSPACE_LIFECYCLE_COMMAND_DEFINITIONS,
    CORE_WORKSPACE_GUARDED_COMMAND_DEFINITIONS,
    CORE_SOURCE_COMPOSITION_COMMAND_DEFINITIONS,
    CORE_CHAT_QUESTION_INSTRUCTION_DEFINITIONS,
    CORE_CATALOG_INSTRUCTION_DEFINITIONS,
    CORE_CATALOG_SOURCE_INSTRUCTION_DEFINITIONS,
    CORE_CATALOG_SKILL_INSTRUCTION_DEFINITIONS,
    CORE_CATALOG_MCP_REMOVAL_INSTRUCTION_DEFINITIONS,
    CORE_CATALOG_MCP_HARNESS_INSTALL_INSTRUCTION_DEFINITIONS,
    CORE_CATALOG_MCP_PROXY_INSTRUCTION_DEFINITIONS,
    CORE_CATALOG_PUBLISH_INSTRUCTION_DEFINITIONS,
    CORE_INTEGRATION_MCP_ACCOUNT_INSTRUCTION_DEFINITIONS,
    CORE_SUGGESTED_BOTS_INSTRUCTION_DEFINITIONS,
    WORKER_CATALOG_INSTRUCTION_DEFINITIONS,
    CORE_CHAT_TRANSFER_INSTRUCTION_DEFINITIONS,
    CORE_CHAT_INPUT_DELIVERY_INSTRUCTION_DEFINITIONS,
    CORE_MEMORY_INSTRUCTION_DEFINITIONS,
    CORE_MEMORY_MAINTENANCE_INSTRUCTION_DEFINITIONS,
    CORE_ARCHIVE_INSTRUCTION_DEFINITIONS,
    CORE_LOCAL_SANDBOX_INSTRUCTIONS,
    CORE_CONFIG_INSTRUCTION_DEFINITIONS,
    CORE_INITIATED_WORK_WATCHER_INSTRUCTION_DEFINITIONS,
    CORE_HOOK_RUN_INSTRUCTION_DEFINITIONS,
    CORE_AGENT_DEFERRED_TOOLS_INSTRUCTION_DEFINITIONS,
    CORE_CHAT_VISUAL_STAGE_INSTRUCTION_DEFINITIONS,
    CORE_MANAGED_DELEGATION_INSTRUCTION_DEFINITIONS,
    // Every core.plan instruction: tracked-plan writes and import (CAN-4165),
    // the detected-plan writes (PR 5b) and diagram generation (CAN-4167 PR 3b).
    CORE_PLAN_INSTRUCTION_DEFINITIONS,
    CORE_REVIEW_STATE_INSTRUCTION_DEFINITIONS,
    CORE_PUBLICATION_COMMENT_INSTRUCTION_DEFINITIONS,
    CORE_PUBLICATION_COMMENT_THREAD_INSTRUCTION_DEFINITIONS,
    CORE_CATALOG_COLLECTION_LOCAL_INSTRUCTION_DEFINITIONS,
    CORE_WORK_ENTRY_SERVED_INSTRUCTION_DEFINITIONS,
    CORE_SIDEBAR_GROUP_SERVED_INSTRUCTION_DEFINITIONS,
    CORE_FEEDBACK_INSTRUCTION_DEFINITIONS,
  );

/** The write and entry instructions the mutation adapter handles. */
export type DesktopMutationInstructionDefinitions =
  typeof WORKER_FILESYSTEM_WRITE_INSTRUCTION_DEFINITIONS &
    WorkerFilesystemEntryInstructionDefinitions;
