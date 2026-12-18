import {
  resolveWorktreeStoreRoots,
  type WorktreeChatRootKind,
  type WorktreeStoreRoots,
} from '@canopy/core-runtime/node/worktree/storage-layout';
import {
  createW5RecordImagePaths,
  w5IndexImagePath,
  w5ManifestImagePath,
  w5WorktreesImagePath,
} from '@canopy/core-runtime/node/w5/record-image-repositories';
import { createHash } from 'node:crypto';
import { agentSecretAmbientEnvDirUnder } from '@canopy/execution-engine/node/codex-runtime/confined-sandbox';
import { AsyncLocalStorage } from 'node:async_hooks';
import { realpath, stat } from 'node:fs/promises';
import { join, resolve } from 'path';
import { scriptRunFileStem } from '@canopy/core-runtime/node/script/run-log-stem';
import { codeReviewStatePath } from '@canopy/core-runtime/node/review';
import {
  installWorktreeRowSource,
  worktreeCheckoutName,
  worktreeStorageKey,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  PREFERENCES_BACKUPS_FOLDER,
  PREFERENCES_OWNER_RECORDS_FOLDER,
} from '@canopy/core-runtime/node/preferences/family';
import {
  getCanopyDataDir,
  getCanopySecureDataDir,
  getInternalLegacySharedSecureDataDir,
  getPrimaryBrandDataDir,
  getResolvedCanopyDataDir,
} from '@canopy/execution-engine/canopy-paths';
import { getWorktreeCodeGraphDir as getSharedWorktreeCodeGraphDir } from '@canopy/desktop-shared/node/code-graph/worktree-paths';
import {
  pipelineAssetsDir,
  pipelineAssetsManifestPath,
  pipelineDataDir,
} from '@canopy/desktop-shared/node/pipelines/pipeline-assets';
import {
  APP_ADVISOR_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  DEFAULT_CHAT_PROJECT_ID,
  isWorkflowAssistantScopeId,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  type AgentAuditTranscriptRequest,
  type PanelLayoutSurface,
} from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_BOT_ID,
  botIdForProjectId,
  isBotProjectId,
  WORKFLOW_ASSISTANT_CHAT_ROOT_NAME,
  projectIdForCustomBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { botMemoryDirUnder } from '@canopy/memory-store/bot-memory-paths';
export {
  botIdForMemoryScopeDir,
  isBotMemoryScopeDir,
} from '@canopy/memory-store/bot-memory-paths';
export {
  getCursorRuntimeRootDir,
  getCursorRuntimeStateDir,
} from '@canopy/execution-engine/pipelines/config-paths';
import { workspaceWorktreeCheckoutRootName } from '@canopy/desktop-shared/node/lib/worktree-checkout-roots';
import {
  getWorkspaceExternalPath,
  getWorkspaceType,
} from './workspace-registry';
import { validateId } from './validation';
import { encodeChatDraftAttachmentScope } from '@canopy/desktop-shared/lib/chat-draft-attachment-scope';

const codeReviewStorageIdentity = new AsyncLocalStorage<{
  active: boolean;
  dataDir: string;
  appManaged: boolean;
}>();

/** Pin legacy review teardown to the root/routing selected before it queues. */
export async function withCodeReviewStorageIdentity<T>(
  operation: () => Promise<T>,
): Promise<T> {
  const identity = {
    active: true,
    dataDir: getDataDir(),
    appManaged: isAppManagedChatWorkspace(CODE_REVIEW_CHAT_PROJECT_ID),
  };
  try {
    return await codeReviewStorageIdentity.run(identity, operation);
  } finally {
    // Detached teardown callbacks must not retain a released root/routing lease.
    identity.active = false;
  }
}

export function getDataDir(): string {
  const identity = codeReviewStorageIdentity.getStore();
  if (identity?.active) return identity.dataDir;
  return getCanopyDataDir();
}

/**
 * Whether the daemon's canonical data root and main's data dir name the same
 * folder. Both resolve to absolute real paths first, so a symlink or a
 * trailing separator matches. Two existing folders also match when they are
 * one directory on disk (same device and inode), which covers a different
 * case spelling on a case-insensitive volume. Case is never folded by name: on
 * a case-sensitive volume (APFS case-sensitive, a Windows case-sensitive
 * folder) `Data` and `data` are two folders and don't match. A path that
 * doesn't resolve, or a volume without file ids, matches only an identical
 * absolute real path.
 */
export async function isSameDataRoot(
  daemonRoot: string,
  dataDir: string,
): Promise<boolean> {
  if (daemonRoot === dataDir) return true;
  const [daemon, main] = await Promise.all(
    [daemonRoot, dataDir].map((path) =>
      realpath(resolve(path)).catch(() => resolve(path)),
    ),
  );
  if (daemon === main) return true;
  try {
    const [a, b] = await Promise.all([
      stat(daemon, { bigint: true }),
      stat(main, { bigint: true }),
    ]);
    // A volume without file ids (some FAT and network shares) reports 0.
    return a.ino !== BigInt(0) && a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false;
  }
}

export function getChatDraftAttachmentsRoot(): string {
  return join(getDataDir(), 'chat-draft-attachments');
}

export function getChatDraftAttachmentsDir(
  workspaceId: string,
  chatId: string,
): string {
  validateId(workspaceId, 'projectId');
  if (
    !encodeChatDraftAttachmentScope(workspaceId) ||
    !encodeChatDraftAttachmentScope(chatId)
  ) {
    throw new Error('Invalid chat draft attachment scope');
  }
  return join(getChatDraftAttachmentsRoot(), workspaceId, chatId);
}

/**
 * Speech models the Linux dictation helper loads, one directory per model id
 * (CAN-7231). Per user and per build, beside the app's other downloads.
 */
export function getDictationModelsDir(): string {
  return join(getDataDir(), 'dictation', 'models');
}

export function getRootMigrationChatNoticesDir(): string {
  return join(getDataDir(), 'migration-chat-notices');
}

export function getPipelinePackagesDir(): string {
  return join(getDataDir(), 'pipeline-packages', 'v1');
}

/** Data keys for sealed workflow assistant storage, wrapped by OS secure storage. */
export function getWorkflowVaultKeysFilePath(): string {
  return join(getDataDir(), 'workflow-vault-keys-v1.bin');
}

/** Sealed map from workflows and drafts to their assistant chat scopes. */
export function getWorkflowChatRegistryFilePath(): string {
  return join(getDataDir(), 'workflow-chat-registry-v1.cwfenc');
}

/**
 * Chat storage root for workflow assistant scopes (`wf-<uuid>`), whose files
 * are sealed. It holds no other scope, so nothing that walks
 * `workspaces/` or `app-workspaces/` meets one.
 */
export function getWorkflowAssistantChatsDir(): string {
  return join(getDataDir(), WORKFLOW_ASSISTANT_CHAT_ROOT_NAME);
}

/**
 * Sealed attachments of workflow assistant scopes, one folder per scope id,
 * each file an opaque `<blobId>.cwfblob`.
 */
export function getWorkflowAssistantAttachmentsDir(): string {
  return join(getDataDir(), 'workflow-assistant-attachments-v1');
}

/**
 * The provider working folder of one workflow assistant scope (`wf-<uuid>`),
 * created empty so a workflow turn runs in a folder of its own, never in the
 * shared editor home.
 */
export function getWorkflowAssistantHomeDir(scopeId: string): string {
  if (!isWorkflowAssistantScopeId(scopeId))
    throw new Error('Not a workflow assistant scope id.');
  return join(getWorkflowAssistantHomesDir(), scopeId);
}

/** The folder of every workflow assistant scope's provider home. */
export function getWorkflowAssistantHomesDir(): string {
  return join(getDataDir(), 'workflow-assistant-homes-v1');
}

/** `<data>/pipeline-data`: per-pipeline state and installed assets. */
export function getPipelineDataRoot(): string {
  return join(getDataDir(), 'pipeline-data');
}

/** `<data>/pipeline-data/<id>/state`, read as `canopy.pipeline_data_dir`. */
export function getPipelineDataDir(id: string): string {
  validateId(id, 'pipeline data id');
  return pipelineDataDir(getPipelineDataRoot(), id);
}

/** `<data>/pipeline-data/<id>/assets`, the installed asset root. */
export function getPipelineAssetsDir(id: string): string {
  validateId(id, 'pipeline data id');
  return pipelineAssetsDir(getPipelineDataRoot(), id);
}

/** `<data>/pipeline-data/<id>/assets.json`, per-file install hashes. */
export function getPipelineAssetsManifestPath(id: string): string {
  validateId(id, 'pipeline data id');
  return pipelineAssetsManifestPath(getPipelineDataRoot(), id);
}

export function getPipelinePackageInstallStorePath(): string {
  return join(getDataDir(), 'pipeline-package-installs.json');
}

/** `<data>/pipeline-install-intents/`, one record per unfinished install. */
export function getPipelineInstallIntentsDir(): string {
  return join(getDataDir(), 'pipeline-install-intents');
}

/** `<data>/pipeline-upsert-intents-v1/`, sealed write-boundary upsert intents. */
export function getPipelineUpsertIntentsDir(): string {
  return join(getDataDir(), 'pipeline-upsert-intents-v1');
}

export function getPipelinePackageDismissalStorePath(): string {
  return join(getDataDir(), 'pipeline-package-dismissals.json');
}

/**
 * The retired whole-workspace sharing feature's app data (CAN-10121). Only
 * `shared-container-leftover-cleanup.ts` reads these paths, to remove them.
 */
export function getSharedContainersRootDir(): string {
  return join(getDataDir(), 'shared-containers');
}

export function getSharedContainerAcceptanceFilePath(): string {
  return join(getDataDir(), 'shared-container-acceptance.json');
}

export function getSharedContainerRunEnvFilePath(): string {
  return join(getDataDir(), 'shared-container-run-env.json');
}

/**
 * Secrets people gave agents through RequestSecrets, per chat: values
 * encrypted with safe storage, never plaintext. See agent-secrets/.
 */
export function getAgentChatSecretsFilePath(): string {
  return join(getDataDir(), 'agent-secrets', 'chat-secrets.json');
}

/**
 * Full-access ambient env files for chats' own shell commands: one owner-only
 * directory per provider launch, deleted when the launch ends or leaves Full
 * access. App data, never inside a checkout. See agent-secrets/ambient-env.ts.
 */
export function getAgentSecretAmbientEnvDir(): string {
  return agentSecretAmbientEnvDirUnder(getDataDir());
}

/** Metadata-only audit events for agent secrets: names, never values. */
export function getAgentSecretAuditFilePath(): string {
  return join(getDataDir(), 'agent-secrets', 'audit.jsonl');
}

export function getSharedContainerCapabilityInstallJournalDir(): string {
  return join(getDataDir(), 'shared-container-capability-installs');
}

export function getWorkspacesRootDir(): string {
  return join(getDataDir(), 'workspaces');
}

export function getAppWorkspacesRootDir(): string {
  return join(getDataDir(), 'app-workspaces');
}

function isAppManagedChatWorkspaceId(workspaceId: string): boolean {
  return (
    isBotProjectId(workspaceId) ||
    workspaceId === PLAN_EXPLORE_CHAT_PROJECT_ID ||
    workspaceId === CODE_REVIEW_CHAT_PROJECT_ID ||
    workspaceId === PIPELINE_EDITOR_PROJECT_ID ||
    workspaceId === SHARED_CONTAINER_VIEWER_PROJECT_ID
  );
}

export function isAppManagedChatWorkspace(workspaceId: string): boolean {
  const identity = codeReviewStorageIdentity.getStore();
  if (identity?.active && workspaceId === CODE_REVIEW_CHAT_PROJECT_ID)
    return identity.appManaged;
  if (
    isBotProjectId(workspaceId) ||
    workspaceId === SHARED_CONTAINER_VIEWER_PROJECT_ID
  ) {
    // These sentinels are permanently app-managed and must never be redirected
    // by the indexed workspace registry, even if stale/corrupt registry state
    // happens to contain a reserved id.
    return true;
  }
  return (
    isAppManagedChatWorkspaceId(workspaceId) &&
    getWorkspaceType(workspaceId) === null
  );
}

export function getAppManagedChatWorkspaceDir(workspaceId: string): string {
  return join(getAppWorkspacesRootDir(), workspaceId);
}

export const w5RecordReadPaths = createW5RecordImagePaths(getWorkspacesRootDir);

export function getWorkspaceIndexFilePath(): string {
  return w5IndexImagePath(getWorkspacesRootDir());
}

export function getRepoShadowsRootDir(): string {
  return join(getDataDir(), 'repo-shadows');
}

export function getPreferencesFilePath(): string {
  return join(getDataDir(), 'preferences.json');
}

/** Client-local preferences (CAN-4472), beside preferences.json in the same root. */
export function getClientPreferencesFilePath(): string {
  return join(getDataDir(), 'client-preferences.json');
}

/**
 * Worktrees whose data Electron main deleted while the daemon could not hold
 * it (CAN-4167), removed again under a hold on the next owner session.
 */
export function getWorktreeDataPurgesFilePath(): string {
  return join(getDataDir(), 'worktree-data-purges.json');
}

/**
 * Read and protection paths of the preferences family, for code other than
 * its writer; they confer no write admission (CAN-7924).
 */
export const preferencesReadPaths = {
  document: (): string => join(getDataDir(), 'preferences.json'),
  /** The row's owner records folder (`storage-records/preferences`). */
  ownerRecords: (): string =>
    join(getDataDir(), ...PREFERENCES_OWNER_RECORDS_FOLDER.split('/')),
  /** The folder holding every preferences backup. */
  backups: (): string =>
    join(getDataDir(), ...PREFERENCES_BACKUPS_FOLDER.split('/')),
};

/**
 * Optional settings of the local-only build profile
 * (docs/local-only-build.md), for example `{ "allowedHosts": ["host"] }`.
 * No UI writes it; a local-only build only reads it.
 */
export function getLocalOnlySettingsFilePath(): string {
  return join(getDataDir(), 'local-only.json');
}

/** Blocked outbound attempts recorded by the local-only egress guard. */
export function getLocalOnlyEgressLogPath(): string {
  return join(getDataDir(), 'local-only-egress.jsonl');
}

/** Main-owned Bot identity registry, separate from every Bot workspace. */
export function getBotsRegistryFilePath(): string {
  return join(getDataDir(), 'bots.json');
}

/** Agent-proposed Bot changes awaiting the person (CAN-8128). */
export function getBotProposalsFilePath(): string {
  return join(getDataDir(), 'bot-proposals.json');
}

/** Bot-mode calls held for the person's answer, and their grants (CAN-10157). */
export function getBotApprovalsFilePath(): string {
  return join(getDataDir(), 'bot-approvals.json');
}

/** Bot mode exceptions saved by Always allow answers (CAN-10157 S6d). */
export function getBotModeExceptionsFilePath(): string {
  return join(getDataDir(), 'bot-mode-exceptions.json');
}

/** Shared Bot imports that started a create and have not finished (CAN-9527). */
export function getBotImportsPendingFilePath(): string {
  return join(getDataDir(), 'bot-imports-pending.json');
}

/** The project tasks each Bot monitors (BOTS-21). */
export function getBotMonitorsFilePath(): string {
  return join(getDataDir(), 'bot-monitors.json');
}

/** Task results owed to the Bot chats that started the work (CAN-8875). */
export function getBotTaskResultsFilePath(): string {
  return join(getDataDir(), 'bot-task-results.json');
}

/**
 * Slack interest terms the person removed (CAN-9803): never shared with the
 * web again.
 */
export function getSlackInterestBlockListFilePath(): string {
  return join(getDataDir(), 'slack-interest-block-list.json');
}

/** What each Bot chat's provider session started with (CAN-8236). */
export function getBotChatMemorySessionsFilePath(): string {
  return join(getDataDir(), 'bot-chat-memory-sessions.json');
}

export function getMigrationsFilePath(): string {
  return join(getDataDir(), 'migrations.json');
}

/**
 * Rebuildable chat search index that excludes workflow assistant chats.
 * Older releases write to {@link getLegacyChatSearchIndexPath}.
 */
export function getChatSearchIndexPath(): string {
  return join(getDataDir(), 'derived', 'chat-search-v11.sqlite');
}

/**
 * Older builds may have indexed workflow assistant chat text here.
 * Startup deletes the index and its sidecars.
 */
export function getLegacyChatSearchIndexPath(): string {
  return join(getDataDir(), 'derived', 'chat-search.sqlite');
}

/**
 * Durable local Agent Ledger store. Only the Ledger storage worker opens it,
 * and it creates the directory on the first Ledger operation, never at startup.
 */
export function getLedgerDatabasePath(): string {
  return join(getDataDir(), 'ledger', 'ledger.sqlite');
}

/**
 * The W5 commit log: revisions, retry receipts and committed changes to the
 * workspace index, manifests and worktree lists (CAN-3805). Kept outside the
 * workspaces root it records changes to. Only the W5 commit log worker opens
 * it, and it creates the directory on first use, never at startup.
 */
export function getW5CommitLogPath(): string {
  return join(getDataDir(), 'w5', 'commit-log.sqlite');
}

/**
 * The durable operation ledger (CAN-4130): one record per accepted unit of
 * execution work, with its retry receipt, lineage, owner and outcome. Opened
 * on the first `core.operation.*` call or domain admission, never at startup.
 */
export function getOperationLedgerPath(): string {
  return join(getDataDir(), 'operations', 'operation-ledger.sqlite');
}

/** Saved queued hook details beside the operation ledger (CAN-5081). */
export function getHookQueueDir(): string {
  return join(getDataDir(), 'initiated-work', 'hook-queue');
}

/**
 * The workflow webhook binding authority's records: approved binding
 * revisions (fixed input values included) and one admission per request.
 */
export function getWorkflowWebhookBindingsPath(): string {
  return join(getDataDir(), 'workflow-webhooks', 'bindings.json');
}

/** The flip launch's record of its one W5 backup (CAN-5543). */
export function getW5FlipBackupMarkerPath(): string {
  return join(getDataDir(), 'w5', 'flip-backup.json');
}

export function getW5DestructiveLifecycleDir(): string {
  return join(getDataDir(), 'w5', 'destructive-lifecycles');
}

/**
 * CAN-5335: unreadable lifecycle journal entries the user moved aside. A
 * sibling of the journal directory, on its device, that no scanner reads.
 */
export function getW5QuarantinedLifecycleDir(): string {
  return join(getDataDir(), 'w5', 'quarantined-lifecycles');
}

/**
 * The Ledger lifecycle's durable intent journal: a small JSON file beside the
 * database, never inside it. Written only once the database exists, so it
 * never creates the Ledger directory.
 */
export function getLedgerLifecycleIntentsPath(): string {
  return join(getDataDir(), 'ledger', 'lifecycle-intents.json');
}

/**
 * Merged guest accounts whose Ledger scopes still have to move to the account
 * that signed in. Beside the database, and written only once it exists.
 */
export function getLedgerGuestRebindIntentsPath(): string {
  return join(getDataDir(), 'ledger', 'guest-rebind-intents.json');
}

/**
 * Old chat-project-id -> new cowork-workspace-id mapping produced by the
 * one-time `cowork_workspaces` startup migration. Kept separate from
 * `migrations.json` (which only stores boolean-style markers) so the map can
 * grow without changing that file's shape.
 */
export function getCoworkMigrationMapFilePath(): string {
  return join(getDataDir(), 'cowork-migration.json');
}

export function getAppAdvisorWatchersFilePath(): string {
  return join(getDataDir(), 'app-advisor-watchers.json');
}

export function getAutomationsFilePath(): string {
  return join(getDataDir(), 'automations.json');
}

function getAutomationRunsDir(): string {
  return join(getDataDir(), 'automation-runs');
}

export function getAutomationRunArchiveFilePath(activityId: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(activityId)) {
    throw new Error('Invalid automation activity id');
  }
  return join(getAutomationRunsDir(), `${activityId}.jsonl`);
}

export function getSkillUsageFilePath(): string {
  return join(getDataDir(), 'skill-usage.json');
}

/** Durable repeat-task skill suggestion state (CAN-385). */
export function getSkillSuggestionsStateFilePath(): string {
  return join(getDataDir(), 'skill-suggestions.json');
}

/** Rebuildable request fingerprints the skill suggestion scan reads. */
export function getSkillSuggestionFingerprintsFilePath(): string {
  return join(
    getDataDir(),
    'derived',
    'skill-suggestions',
    'fingerprints.jsonl',
  );
}

/** Empty working directory for the report-only skill suggestion scan helper. */
export function getSkillSuggestionsHelperDir(): string {
  return join(getDataDir(), 'derived', 'skill-suggestions', 'helper');
}

/** Device-local install-subscription ledger and outbox (CAN-2334). */
export function getSharedItemUpdateSubscriptionsFilePath(): string {
  return join(getDataDir(), 'shared-item-update-subscriptions.json');
}

export function getUsageLimitedChatsFilePath(): string {
  return join(getDataDir(), 'usage-limited-chats.json');
}

export function getResumeQueueFilePath(): string {
  return join(getDataDir(), 'resume-queue.json');
}

/**
 * Per-account replica of the user's saved per-space notification choices
 * (CAN-3615), one file per account, so saved choices are enforced across
 * restarts and while offline.
 */
export function getSpaceNotificationPolicyDir(): string {
  return join(getDataDir(), 'space-notification-policy');
}

/** Read-only compatibility input for the campaign activation history migration. */
export function getLegacyOnboardingChecklistFilePath(): string {
  return join(getDataDir(), 'onboarding-checklist.json');
}

/**
 * Ledger for the bulk Claude/Codex project import flow (CAN-2439): which
 * discovered roots became which projects, which provider sessions became
 * which chats, the last scan time, and the one-time invite marker. Kept
 * outside any project directory so repeat scans stay idempotent even after a
 * project is removed from the sidebar.
 */
export function getExternalProjectImportsFilePath(): string {
  return join(getDataDir(), 'external-project-imports.json');
}

/**
 * Activation notification journey state (CAN-1967): the first-open anchor,
 * last-activity stamp, holdout assignment, and per-campaign send/suppress
 * latches. The latches enforce the at-most-once send contract across
 * restarts — without them a relaunch would re-fire every due campaign.
 */
export function getActivationJourneyFilePath(): string {
  return join(getDataDir(), 'activation-journey.json');
}

/**
 * The MCP servers each signed-in account allowed in its cloud chats
 * (CAN-6176 reach-back): main-owned, written only by
 * `mcp/cloud-reach-back/allow-list.ts`, never part of MCP config.
 */
export function getCloudReachBackFilePath(): string {
  return join(getDataDir(), 'cloud-reach-back.json');
}

/**
 * What cloud chats called on this computer through reach-back (CAN-6176):
 * the last 200 calls per account, never their arguments or results. Written
 * only by `mcp/cloud-reach-back/activity-log.ts`.
 */
export function getCloudReachBackActivityFilePath(): string {
  return join(getDataDir(), 'cloud-reach-back-activity.json');
}

/**
 * Cached copy of the hub-served campaign config (CAN-2765). Cached so a
 * launch with no network still uses the last served document rather than
 * silently reverting to the compiled table -- a copy change that shipped
 * weeks ago should not undo itself on an offline launch.
 */
export function getServedCampaignConfigFilePath(): string {
  return join(getDataDir(), 'notification-campaigns.json');
}

/**
 * Durable, non-secret marker recording whether the last readable cloud account
 * belonged to at least one enforcing organization (CAN-2314). Read at boot by
 * `lib/model-policy-state.ts` so a degraded/corrupt account read still fails
 * closed for a known org member.
 */
export function getModelPolicyMarkerFilePath(): string {
  return join(getDataDir(), 'model-policy-marker.json');
}

export function getModelGatewayMarkerFilePath(): string {
  return join(getDataDir(), 'model-gateway-marker.json');
}

/** Personal AI gateways this computer opts out of (CAN-7657). */
export function getModelGatewayDeviceUseFilePath(): string {
  return join(getDataDir(), 'model-gateway-device-use.json');
}

/** The app-wide usage-limit lock's saved check schedule (CAN-9814). */
export function getProviderUsageLockFilePath(): string {
  return join(getDataDir(), 'provider-usage-lock.json');
}

/** Per-account Personal/organization context selection (CAN-2952). */
export function getWorkspaceContextFilePath(): string {
  return join(getDataDir(), 'workspace-context.json');
}

/**
 * Cached organization project catalogs (CAN-2955): one directory per account
 * id, one file per context (`personal.json` or `organization-<uuid>.json`;
 * the serialized `org:<uuid>` form has a colon, which Windows rejects).
 */
export function getOrgProjectCatalogDir(): string {
  return join(getDataDir(), 'org-project-catalog');
}

/**
 * Queued turn ratings awaiting upload (CAN-1521). A queued rating is complete
 * on its own — nothing is uploaded with it — so there is no companion bundle
 * directory.
 */
export function getTurnFeedbackOutboxFilePath(): string {
  return join(getDataDir(), 'turn-feedback-outbox.json');
}

export function getOrphanedWorktreeCleanupFilePath(): string {
  return join(getDataDir(), 'orphaned-worktree-cleanup.json');
}

/**
 * The registry of shared runs whose comments are polled, with each run's seen
 * revision (CAN-397). core-daemon is its only reader and writer (CAN-10301
 * A2); main names the path only for the storage-ownership row.
 */
export function getSharedRunCommentsFilePath(): string {
  return join(getDataDir(), 'shared-run-comments.json');
}

/**
 * The PR watcher's refresh ledger. core-daemon is its only reader and writer
 * (CAN-9912); main names the path only for the storage-ownership row.
 */
export function getGitHubRefreshLedgerFilePath(): string {
  return join(getDataDir(), 'github-refresh-ledger.json');
}

/** Advisory success freshness for automatic repository fetches. */
export function getGitFetchFreshnessFilePath(): string {
  return join(getDataDir(), 'git-fetch-freshness.json');
}

/** Advisory remote default-branch knowledge for automatic repository reads. */
export function getGitDefaultBranchFreshnessFilePath(): string {
  return join(getDataDir(), 'git-default-branch-freshness.json');
}

/**
 * PIDs of Codex app-server processes spawned by this data-dir's app instance.
 * Read on startup to reap orphans left behind by a previous run (they can hold
 * the shared Codex state DB and wedge every new app-server spawn).
 */
export function getCodexAppServerPidsFilePath(): string {
  return join(getDataDir(), 'codex-app-server-pids.json');
}

/**
 * Identity of Claude CLIs the Claude process host started for this data dir's
 * app instance. Read on startup to reap CLIs a crashed run left behind.
 */
export function getClaudeProcessPidsFilePath(): string {
  return join(getDataDir(), 'claude-process-pids.json');
}

/**
 * Per-surface default panel-layout template. `'code'` keeps the original
 * `default-panel-layout.json` filename so defaults saved before surfaces
 * existed keep working without migration; `'cowork'` uses a sibling file.
 */
export function getDefaultPanelLayoutFilePath(
  surface: PanelLayoutSurface,
): string {
  return join(
    getDataDir(),
    surface === 'cowork'
      ? 'default-panel-layout.cowork.json'
      : 'default-panel-layout.json',
  );
}

export { getUserEnvironmentFilePath } from '@canopy/execution-engine/canopy-paths';

export function getAgentModelsFilePath(): string {
  return join(getDataDir(), 'agent-models.json');
}

export function getOpenAiPricingCacheFilePath(): string {
  return join(getDataDir(), 'openai-pricing-cache.json');
}

export function getBlueprintCatalogCacheFilePath(): string {
  return join(getDataDir(), 'blueprint-catalog-cache.json');
}

function getAgentObservabilityDir(): string {
  return join(getDataDir(), 'agent-observability');
}

export function getAgentObservabilityAuditDir(): string {
  return join(getAgentObservabilityDir(), 'audit');
}

export function getAgentObservabilityAuditDayFilePath(day: string): string {
  return join(getAgentObservabilityAuditDir(), `${day}.jsonl`);
}

export function getAgentObservabilityUsageEventsDir(): string {
  return join(getAgentObservabilityDir(), 'usage-events');
}

export function getAgentObservabilityUsageEventsDayFilePath(
  day: string,
): string {
  return join(getAgentObservabilityUsageEventsDir(), `${day}.jsonl`);
}

export function getAgentObservabilityDiagnosticsDir(): string {
  return join(getAgentObservabilityDir(), 'diagnostics');
}

// Telemetry-sync (CAN-402) durable state. The pending-upload queue and the
// client-id → server-externalId map both live under agent-observability for
// locality with the rest of the observability data. They are NOT day-bucketed,
// so the rolling `auditRetentionDays` sweep (`pruneOldDayFiles`) does not touch
// them; their growth is instead bounded by queue self-drain on successful flush
// and by `drainWorktreeForDeletion` removing sync-map entries on worktree
// deletion.
export function getTelemetrySyncDir(): string {
  return join(getAgentObservabilityDir(), 'telemetry-sync');
}

export function getTelemetrySyncQueueFilePath(): string {
  return join(getTelemetrySyncDir(), 'queue.jsonl');
}

export function getTelemetrySyncMapFilePath(): string {
  return join(getTelemetrySyncDir(), 'sync-map.json');
}

// App diagnostics are intentionally global-only. They participate in rolling
// retention via `PreferencesData.auditRetentionDays`, but worktree cleanup must
// never try to purge them because these files do not contain worktree/session
// identifiers.
export function getAgentObservabilityAppEventsDir(): string {
  return join(getAgentObservabilityDiagnosticsDir(), 'app-events');
}

export function getAgentObservabilityAppEventsDayFilePath(day: string): string {
  return join(getAgentObservabilityAppEventsDir(), `${day}.jsonl`);
}

// Session diagnostics are worktree-scoped. They live under
// `agent-observability/diagnostics/`, use the same rolling retention window as
// audit/transcript data, and matching lines must be removed during worktree
// cleanup.
export function getAgentObservabilitySessionEventsDir(): string {
  return join(getAgentObservabilityDiagnosticsDir(), 'session-events');
}

export function getAgentObservabilitySessionEventsDayFilePath(
  day: string,
): string {
  return join(getAgentObservabilitySessionEventsDir(), `${day}.jsonl`);
}

export function getAgentObservabilityTranscriptsDir(): string {
  return join(getAgentObservabilityDir(), 'transcripts');
}

export function getAgentObservabilityTranscriptIndexDir(): string {
  return join(getAgentObservabilityDir(), 'transcript-index');
}

export function getAgentObservabilityTranscriptIndexDayFilePath(
  day: string,
): string {
  return join(getAgentObservabilityTranscriptIndexDir(), `${day}.jsonl`);
}

export function getAgentObservabilityTranscriptDayDir(day: string): string {
  return join(getAgentObservabilityTranscriptsDir(), day);
}

function sanitizeTranscriptKeySegment(value: string): string {
  const sanitized = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return sanitized.length > 0 ? sanitized : 'na';
}

function buildAgentAuditTranscriptStorageKey(
  request: AgentAuditTranscriptRequest,
): string {
  const digest = createHash('sha256')
    .update([request.eventType, request.startedAt, request.id].join('\n'))
    .digest('hex')
    .slice(0, 12);
  return [
    sanitizeTranscriptKeySegment(request.eventType),
    sanitizeTranscriptKeySegment(request.startedAt),
    digest,
  ].join('__');
}

export function getAgentObservabilityTranscriptFilePath(
  request: AgentAuditTranscriptRequest,
): string {
  const day = request.startedAt.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    throw new Error(`Invalid startedAt date prefix: ${day}`);
  }
  return join(
    getAgentObservabilityTranscriptDayDir(day),
    `${buildAgentAuditTranscriptStorageKey(request)}.jsonl`,
  );
}

export function getAgentObservabilitySnapshotPath(): string {
  return join(getAgentObservabilityDir(), 'snapshot.json');
}
export function getProjectDir(projectId: string): string {
  return getWorkspaceDir(projectId);
}

export function getProjectWorktreesFilePath(projectId: string): string {
  return getWorkspaceWorktreesFilePath(projectId);
}
export function getWorktreeDir(projectId: string, worktreeId: string): string {
  return getWorkspaceWorktreeDir(projectId, worktreeId);
}
export function getChatTabsFilePath(
  projectId: string,
  worktreeId: string,
): string {
  return getWorkspaceChatTabsFilePath(projectId, worktreeId);
}

export function getChatArchivesFilePath(
  projectId: string,
  worktreeId: string,
): string {
  return getWorkspaceChatArchivesFilePath(projectId, worktreeId);
}

function getWorktreeSummariesDir(projectId: string): string {
  return getWorkspaceSummariesDir(projectId);
}

export function getWorktreeSummaryFilePath(
  projectId: string,
  worktreeId: string,
): string {
  const storageKey = worktreeStorageKey(projectId, worktreeId);
  return join(getWorktreeSummariesDir(projectId), `${storageKey}.json`);
}

/** Main-owned, content-free cost projection; never inside a checkout. */
export function getEntryCostDir(projectId: string, scopeId: string): string {
  validateId(projectId, 'projectId');
  validateId(scopeId, 'scopeId');
  return join(
    getChatWorkspaceRootDir(projectId),
    'cost',
    worktreeStorageKey(projectId, scopeId),
  );
}

export function getCostIndexCheckpointPath(): string {
  return join(getDataDir(), 'cost-index', 'checkpoint.json');
}

export function getArchivedContainerCostDir(
  projectId: string,
  containerId: string,
): string {
  return join(getArchivedContainerDir(projectId, containerId), 'cost');
}

/**
 * The folder a worktree's attachments folder lives under, which this app
 * owns: an app-managed chat workspace's folder or the workspace's own data
 * folder. {@link getWorktreeAttachmentsDir} is always inside it.
 */
export function getWorktreeAttachmentsParentDir(projectId: string): string {
  return isAppManagedChatWorkspace(projectId)
    ? getAppManagedChatWorkspaceDir(projectId)
    : getWorkspaceDir(projectId);
}

export function getWorktreeAttachmentsDir(
  projectId: string,
  worktreeId: string,
): string {
  if (isAppManagedChatWorkspace(projectId)) {
    return join(
      getAppManagedChatWorkspaceDir(projectId),
      'attachments',
      worktreeStorageKey(projectId, worktreeId),
    );
  }
  return getWorkspaceWorktreeAttachmentsDir(projectId, worktreeId);
}
export function getTrackedPlansFilePath(
  projectId: string,
  worktreeId: string,
): string {
  return getWorkspaceTrackedPlansFilePath(projectId, worktreeId);
}
export function getDetectedPlansFilePath(
  projectId: string,
  worktreeId: string,
): string {
  return getWorkspaceDetectedPlansFilePath(projectId, worktreeId);
}

// Script-run logs live under the project/workspace metadata root so whole
// project/workspace deletion cleans them up transitively. Archive flows only
// need per-worktree cleanup.
function getWorktreeScriptRunsDir(projectId: string): string {
  return join(getProjectDir(projectId), 'script-runs');
}

export function getWorktreeScriptRunDir(
  projectId: string,
  worktreeId: string,
): string {
  return join(
    getWorktreeScriptRunsDir(projectId),
    worktreeStorageKey(projectId, worktreeId),
  );
}

function getWorkspaceScriptRunsDir(workspaceId: string): string {
  return join(getWorkspaceDir(workspaceId), 'script-runs');
}

export function getWorkspaceScriptRunDir(
  workspaceId: string,
  worktreeId: string,
): string {
  return join(
    getWorkspaceScriptRunsDir(workspaceId),
    worktreeStorageKey(workspaceId, worktreeId),
  );
}

export function getWorktreeDataRootDir(workspaceId: string): string {
  if (isAppManagedChatWorkspace(workspaceId)) {
    return join(getAppManagedChatWorkspaceDir(workspaceId), 'worktree-data');
  }
  return join(getWorkspaceDir(workspaceId), 'worktree-data');
}

export function getWorktreeDataDir(
  workspaceId: string,
  worktreeId: string,
): string {
  return join(
    getWorktreeDataRootDir(workspaceId),
    worktreeStorageKey(workspaceId, worktreeId),
  );
}

export function getBrowserTaskFilesDir(
  projectId: string,
  worktreeId: string,
): string {
  return join(getWorktreeDataDir(projectId, worktreeId), 'browser-files');
}

export function getWorktreeBrowserStateFilePath(
  workspaceId: string,
  worktreeId: string,
): string {
  return join(
    getWorktreeDataDir(workspaceId, worktreeId),
    'browser-state.json',
  );
}

export function getGitHubPrStateDir(
  workspaceId: string,
  worktreeId: string,
  repoStorageKey: string,
): string {
  return join(
    getWorktreeDataDir(workspaceId, worktreeId),
    'github-pr',
    repoStorageKey,
  );
}

export function getHookInvocationsDir(
  workspaceId: string,
  worktreeId: string,
): string {
  return join(getWorktreeDataDir(workspaceId, worktreeId), 'hook-invocations');
}

/**
 * Which data-root layout holds a worktree's legacy terminal state; the
 * daemon's record authority reads it there once, at import (CAN-7051).
 */
export function getWorktreeTerminalLegacyLayout(
  workspaceId: string,
): 'workspaces' | 'app-workspaces' {
  return isAppManagedChatWorkspace(workspaceId)
    ? 'app-workspaces'
    : 'workspaces';
}

/**
 * The root of main's terminal record outbox (CAN-7051): main's own data
 * root, never an identity-pinned one, so every queued write drains to the
 * same daemon.
 */
export function getTerminalOutboxDataRoot(): string {
  return getCanopyDataDir();
}

export function getWorktreeTerminalStateFilePath(
  workspaceId: string,
  worktreeId: string,
): string {
  return join(
    getWorktreeDataDir(workspaceId, worktreeId),
    'terminal-state.json',
  );
}

export function getWorktreeTerminalPresentationFilePath(
  workspaceId: string,
  worktreeId: string,
): string {
  return join(
    getWorktreeDataDir(workspaceId, worktreeId),
    'terminal-presentation.json',
  );
}

export function getWorktreeTerminalReplayWitnessFilePath(
  workspaceId: string,
  worktreeId: string,
  lifetimeId: string,
): string {
  const key = createHash('sha256').update(lifetimeId).digest('hex');
  return join(
    getWorktreeDataDir(workspaceId, worktreeId),
    `terminal-replay-witness.${key}.json`,
  );
}

/** Ephemeral delegation transcript spools live outside user checkouts. */
export function getDelegationTranscriptSpoolRootDir(): string {
  return join(getDataDir(), 'delegation-transcript-spools');
}

/**
 * Which shared artifact each source in this worktree was last published as,
 * per account (CAN-8018). Lives beside the worktree's other app data, never
 * in the checkout, and goes with `worktree-data/{worktreeId}`.
 */
export function getWorktreeSharedArtifactSourcesPath(
  workspaceId: string,
  worktreeId: string,
): string {
  return join(
    getWorktreeDataDir(workspaceId, worktreeId),
    'shared-artifact-sources.json',
  );
}

export function getSharedContainerPublishStagingRootDir(): string {
  return join(getDataDir(), 'shared-container-publish-staging');
}

/**
 * Per-worktree VS Code-style panel grid layout file (Phase 5). Lives inside
 * `worktree-data/{worktreeId}/` so `worktree-data-cleanup.ts`'s recursive
 * "worktree metadata" removal deletes it with the rest of the worktree's
 * metadata — never inside the git worktree checkout.
 */
export function getWorktreePanelLayoutFilePath(
  workspaceId: string,
  worktreeId: string,
): string {
  return join(getWorktreeDataDir(workspaceId, worktreeId), 'panel-layout.json');
}

/**
 * The worktree's last provider discovery (slash commands, MCP servers), kept
 * out of `worktrees.json`. Like the panel layout it lives in
 * `worktree-data/{storageKey}/`, so archive and delete remove it. Callers
 * hold the row, so the key joins directly: list reads and commits build one
 * path per row and must not re-resolve each through the row cache.
 */
export function getWorktreeDiscoveryFilePath(
  workspaceId: string,
  storageKey: string,
): string {
  return join(
    getWorktreeDataRootDir(workspaceId),
    storageKey,
    'discovery.json',
  );
}

/** Separate versioned layout-mode preference for one code/Cowork entity. */
export function getWorktreePanelLayoutModeFilePath(
  workspaceId: string,
  worktreeId: string,
): string {
  return join(
    getWorktreeDataDir(workspaceId, worktreeId),
    'panel-layout-mode.json',
  );
}

/**
 * Per-worktree code-graph database directory (Phase 2). Delegates to the
 * shared `@canopy/desktop-shared` helper so the desktop app and the headless
 * CLI compute the identical path from the same `getCanopyDataDir()` root.
 * Lives inside `worktree-data/{worktreeId}/code-graph/` so
 * `worktree-data-cleanup.ts`'s recursive "worktree metadata" removal deletes
 * it with the rest of the worktree's metadata — never inside the git worktree
 * checkout.
 */
export function getWorktreeCodeGraphDir(
  workspaceId: string,
  worktreeId: string,
): string {
  return getSharedWorktreeCodeGraphDir(workspaceId, worktreeId);
}

export function getClaudeTerminalRuntimeDir(
  projectId: string,
  worktreeId: string,
  chatId: string,
): string {
  return join(
    getWorktreeDataDir(projectId, worktreeId),
    'claude-terminal',
    chatId,
  );
}

export function getClaudeWorkerRuntimeDir(
  projectId: string,
  worktreeId: string,
  workerId: string,
): string {
  return join(
    getWorktreeDataDir(projectId, worktreeId),
    'claude-workers',
    workerId,
  );
}

export function getHookInvocationDir(
  workspaceId: string,
  worktreeId: string,
  runId: string,
): string {
  return join(getHookInvocationsDir(workspaceId, worktreeId), runId);
}

export function resolveScriptRunDir(
  projectId: string,
  worktreeId: string,
): string {
  if (isAppManagedChatWorkspace(projectId)) {
    return join(getWorktreeDataDir(projectId, worktreeId), 'script-runs');
  }
  if (getWorkspaceType(projectId) !== null) {
    return getWorkspaceScriptRunDir(projectId, worktreeId);
  }
  return getWorktreeScriptRunDir(projectId, worktreeId);
}

export function buildScriptRunFileStem(scriptKey: string): string {
  return scriptRunFileStem(scriptKey);
}

// ---------------------------------------------------------------------------
// Standalone chat paths (LEGACY layout)
// ---------------------------------------------------------------------------
//
// @deprecated These `standalone-chat/{project}` helpers describe the legacy
// pre-cowork on-disk layout. As of the cowork workspace unification, live
// cowork data lives under `workspaces/{workspaceId}/` (see getWorkspaceHomeDir,
// getWorkspaceChatHistory*, getWorkspaceChatTabsFilePath) and is addressed via
// `resolveCoworkWorkspaceId()` + `COWORK_HOME_WORKTREE_ID`. The `chatProject*`
// CRUD IPC surface (`ipc/chat-projects.ts`) has been absorbed into the cowork
// workspace layout and no longer uses these helpers. What remains here is
// retained only for: (a) the one-time `cowork-migration.ts` (which reads the
// legacy tree to migrate it), (b) the not-yet-reshaped standalone
// export/import-project flows in `ipc/standalone-chat.ts` (still bundle/
// restore the legacy on-disk shape directly — tracked separately as CRUD-
// surface absorption work), and (c) read-only legacy-tree scanners
// (`desktop-telemetry.ts` counts, `feedback-bundle.ts`, `plugin-service.ts`
// cache scanning). Do not add new callers; new cowork code must use the
// `workspaces/{id}` helpers.

export function getStandaloneChatDir(): string {
  return join(getDataDir(), 'standalone-chat');
}

// ---------------------------------------------------------------------------
// Plan-explore chat paths
// ---------------------------------------------------------------------------

export function getPlanExploreChatsDir(): string {
  return join(getDataDir(), 'plan-explore-chats');
}

export function getPlanExploreRegistryFilePath(): string {
  return join(getPlanExploreChatsDir(), 'registry.json');
}

export function getPlanExploreChatTabsFilePath(planId: string): string {
  validateId(planId, 'planId');
  return join(getPlanExploreChatsDir(), `${planId}.json`);
}

export function getAppAdvisorChatTabsFilePath(entryId: string): string {
  return getWorkspaceChatTabsFilePath(APP_ADVISOR_PROJECT_ID, entryId);
}

/**
 * Directory holding every materialized plan file owned by one real worktree
 * scope (`worktree-data/{worktreeId}/plan-explore`). Each child directory is
 * named for a tracked plan id; the plan-file sync lists it to find the plan
 * files a finished turn may have edited.
 */
export function getPlanExploreScopeDir(
  workspaceId: string,
  worktreeId: string,
): string {
  validateId(worktreeId, 'worktreeId');
  return join(getWorktreeDataDir(workspaceId, worktreeId), 'plan-explore');
}

/**
 * Directory holding the materialized plan file for `planId`. It lives under
 * the owning REAL worktree's `worktree-data/{worktreeId}` tree (never the
 * plan-explore sentinel scope ids) so the existing worktree-data cleanup
 * removes it with the rest of the worktree's metadata.
 */
export function getPlanExploreFileDir(
  workspaceId: string,
  worktreeId: string,
  planId: string,
): string {
  validateId(planId, 'planId');
  return join(getPlanExploreScopeDir(workspaceId, worktreeId), planId);
}

/**
 * Absolute path to the materialized `plan.md` the plan-explore agent edits with
 * its native file tools.
 */
export function getPlanExplorePlanFilePath(
  workspaceId: string,
  worktreeId: string,
  planId: string,
): string {
  return join(
    getPlanExploreFileDir(workspaceId, worktreeId, planId),
    'plan.md',
  );
}

// ---------------------------------------------------------------------------
// Code-review chat paths
// ---------------------------------------------------------------------------

export function getLegacyCodeReviewChatsDir(): string {
  return join(getDataDir(), 'code-review-chats');
}

export function getCodeReviewChatsDir(): string {
  return getWorkspaceChatTabsDir(CODE_REVIEW_CHAT_PROJECT_ID);
}

export function getCodeReviewRegistryFilePath(): string {
  return join(getCodeReviewChatsDir(), 'registry.json');
}

/**
 * Persisted chat tabs for a code-review sentinel scope. `scopeKey` is the
 * `projectId--worktreeId` composite the scope uses as its worktreeId (worktree
 * ids are only unique per workspace); it still satisfies `validateId`.
 */
export function getCodeReviewChatTabsFilePath(scopeKey: string): string {
  validateId(scopeKey, 'worktreeId');
  return join(getCodeReviewChatsDir(), `${scopeKey}.json`);
}

/**
 * Persisted code-review state for a worktree (comment threads, annotation and
 * diagram artifacts, armed flag). Lives under the REAL worktree's
 * worktree-data tree so the existing worktree-data cleanup removes it with
 * the rest of the worktree's metadata. Never written into the git checkout.
 */
export function getCodeReviewStateFilePath(
  workspaceId: string,
  worktreeId: string,
): string {
  return codeReviewStatePath(getWorktreeDataDir(workspaceId, worktreeId));
}

/** Persistent annotations/comment threads attached to ordinary file tabs. */
export function getFileAnnotationsStateFilePath(
  workspaceId: string,
  worktreeId: string,
): string {
  return join(
    getWorktreeDataDir(workspaceId, worktreeId),
    'file-annotations.json',
  );
}

export function getChatProjectsFilePath(): string {
  return join(getStandaloneChatDir(), 'projects.json');
}

export function getChatProjectDir(projectId: string): string {
  return projectId === DEFAULT_CHAT_PROJECT_ID
    ? join(getStandaloneChatDir(), DEFAULT_CHAT_PROJECT_ID)
    : join(getStandaloneChatDir(), 'projects', projectId);
}

export function getChatProjectHistoryDir(projectId: string): string {
  return join(getChatProjectDir(projectId), 'history');
}

function getChatProjectHistoryEntryDir(
  projectId: string,
  chatId: string,
): string {
  return join(getChatProjectHistoryDir(projectId), chatId);
}

export function getChatProjectMetaFilePath(
  projectId: string,
  chatId: string,
): string {
  return join(getChatProjectHistoryEntryDir(projectId, chatId), 'meta.json');
}

export function getChatProjectChatTabsFilePath(projectId: string): string {
  return join(getChatProjectDir(projectId), 'chat-tabs.json');
}

export function getChatProjectProjectFilePath(projectId: string): string {
  return join(getChatProjectDir(projectId), 'project.json');
}

function getSecureStorageDir(): string {
  return getCanopySecureDataDir();
}

function getLegacySecureMigrationDataDir(): string {
  const resolved = getResolvedCanopyDataDir();
  return resolved.source === 'override'
    ? resolved.path
    : getPrimaryBrandDataDir();
}

function getLegacySecureStorageDir(): string {
  return join(getLegacySecureMigrationDataDir(), 'secure');
}

export function getGitHubPatFilePath(): string {
  return join(getSecureStorageDir(), 'github-pat.enc');
}

export function getInternalLegacySharedGitHubPatFilePath(): string | null {
  const legacyDir = getInternalLegacySharedSecureDataDir();
  return legacyDir ? join(legacyDir, 'github-pat.enc') : null;
}

export function getLegacyGitHubPatFilePath(): string {
  return join(getLegacySecureStorageDir(), 'github-pat.enc');
}

export function getCopilotRotationAttemptPath(): string {
  return join(getSecureStorageDir(), 'copilot-rotation-attempt.json');
}

export function getCopilotCredentialFilePath(): string {
  return join(getSecureStorageDir(), 'copilot-account.enc');
}

export function getLinearTokenFilePath(): string {
  return join(getSecureStorageDir(), 'linear-token.enc');
}

export function getInternalLegacySharedLinearTokenFilePath(): string | null {
  const legacyDir = getInternalLegacySharedSecureDataDir();
  return legacyDir ? join(legacyDir, 'linear-token.enc') : null;
}

export function getLegacyLinearTokenFilePath(): string {
  return join(getLegacySecureStorageDir(), 'linear-token.enc');
}

export function getMcpOAuthTokenStorePath(): string {
  return join(getSecureStorageDir(), 'mcp-oauth-tokens.json');
}

/** Account proxy management and client keys, encrypted with safe storage. */
export function getAccountProxyCredentialStorePath(): string {
  return join(getSecureStorageDir(), 'account-proxy-credentials.json');
}

/**
 * The account proxy Canopy runs on this device (CAN-4023): its release under
 * `runtime/`, the config it reads, the accounts it signs in under `auths/`,
 * and the process record that lets a later launch stop an orphan.
 */
export function getAccountProxyLocalDir(): string {
  return join(getDataDir(), 'account-proxy-local');
}

/**
 * Accounts pinned to single chats (CAN-10365), by chat, each scoped to the
 * proxy connection and credential it names. Electron main is its only writer.
 */
export function getAccountProxyChatPinsPath(): string {
  return join(getDataDir(), 'account-proxy-chat-pins.json');
}

export function getAccountProxyLocalRuntimeDir(): string {
  return join(getAccountProxyLocalDir(), 'runtime');
}

export function getModelGatewayCredentialStorePath(): string {
  return join(getSecureStorageDir(), 'model-gateway-credentials.json');
}

/**
 * The device AI gateway used while no account names a Personal organization:
 * its non-secret config and its encrypted key, as one endpoint-bound record.
 */
export function getLocalModelGatewayStorePath(): string {
  return join(getSecureStorageDir(), 'local-model-gateway.json');
}

export function getInternalLegacySharedModelGatewayCredentialStorePath():
  | string
  | null {
  const legacyDir = getInternalLegacySharedSecureDataDir();
  return legacyDir ? join(legacyDir, 'model-gateway-credentials.json') : null;
}

export function getLegacyModelGatewayCredentialStorePath(): string {
  return join(
    getLegacySecureMigrationDataDir(),
    'model-gateway-credentials.json',
  );
}

export function getInternalLegacySharedMcpOAuthTokenStorePath(): string | null {
  const legacyDir = getInternalLegacySharedSecureDataDir();
  return legacyDir ? join(legacyDir, 'mcp-oauth-tokens.json') : null;
}

export function getLegacyMcpOAuthTokenStorePath(): string {
  return join(getLegacySecureMigrationDataDir(), 'mcp-oauth-tokens.json');
}

export function getCanopyCloudAccountFilePath(): string {
  return join(getSecureStorageDir(), 'canopy-cloud-account.enc');
}

export function getInternalLegacySharedCanopyCloudAccountFilePath():
  | string
  | null {
  const legacyDir = getInternalLegacySharedSecureDataDir();
  return legacyDir ? join(legacyDir, 'canopy-cloud-account.enc') : null;
}

export function getLegacyCanopyCloudAccountFilePath(): string {
  return join(getLegacySecureStorageDir(), 'canopy-cloud-account.enc');
}

export function getDefaultReposDir(): string {
  return join(getDataDir(), 'repos');
}

export function getPluginCacheDir(): string {
  return join(getDataDir(), 'plugin-cache');
}

/** CAN-10103: Canopy's LFS-free checkouts of shared marketplaces for Codex. */
export function getCodexSharedMarketplacesDir(): string {
  return join(getDataDir(), 'codex-shared-marketplaces');
}

/** One Add for every harness: plugin and skill install records (CAN-6816). */
export function getPluginHarnessInstallsFilePath(): string {
  return join(getDataDir(), 'plugin-harness-installs.json');
}

/** The MCP servers standing in for plugins' ChatGPT apps (CAN-6818). */
export function getPluginStandInsFilePath(): string {
  return join(getDataDir(), 'plugin-stand-ins.json');
}

export function getPipelinePluginPreferencesFilePath(): string {
  return join(getDataDir(), 'pipeline-plugin-preferences.json');
}

export function getPipelineLocalMetadataFilePath(): string {
  return join(getDataDir(), 'pipeline-local-metadata.json');
}

/**
 * The project workflow share-link catalog (CAN-7058). It sits in the user
 * pipeline definitions folder, under the same root as the definitions, but is
 * its own storage row with its own writer.
 */
export function getProjectPipelineShareLinksFilePath(): string {
  return join(getCanopyDataDir(), 'pipelines', '.project-share-links.json');
}

export function getPipelineDefinitionReplaysFilePath(): string {
  return join(getDataDir(), 'pipeline-definition-replays.json');
}

/** Sealed verification sidecar beside `pipeline-definition-replays.json`. */
export function getPipelineDefinitionReplaySidecarFilePath(): string {
  return join(getDataDir(), 'pipeline-definition-replay-sidecar-v1.cwfenc');
}

export function getPipelineExecutionPluginRuntimeDir(
  executionsDir: string,
  executionId: string,
  jobId: string,
  stepId: string,
  childId?: string,
): string {
  return join(
    executionsDir,
    executionId,
    'plugins',
    jobId,
    ...(childId ? [childId] : []),
    stepId,
  );
}

function getBundlesDir(): string {
  return join(getDataDir(), 'bundles');
}

export function getBundlesIndexFilePath(): string {
  return join(getBundlesDir(), 'index.json');
}

export function getBundleConfigFilePath(bundleId: string): string {
  return join(getBundlesDir(), `bundle-${bundleId}.json`);
}

export function getCollectionsDir(): string {
  return join(getDataDir(), 'collections');
}

export function getCollectionsIndexFilePath(): string {
  return join(getCollectionsDir(), 'index.json');
}

export function getCollectionConfigFilePath(collectionId: string): string {
  return join(getCollectionsDir(), `collection-${collectionId}.json`);
}

function getMcpServersDir(): string {
  return join(getDataDir(), 'mcp-servers');
}

function assertSafeMcpServerId(serverId: string): void {
  if (
    serverId.length === 0 ||
    serverId.includes('..') ||
    serverId.includes('/') ||
    serverId.includes('\\') ||
    serverId.includes('\0')
  ) {
    throw new Error('Invalid MCP server identifier');
  }
}

export function getMcpServersIndexFilePath(): string {
  return join(getMcpServersDir(), 'index.json');
}

/**
 * Private removal custody, excluded from ordinary diagnostics and exports.
 * Core-daemon is its only writer (CAN-10223); main keeps this path only as
 * the storage-ownership row's resolver and never writes it.
 */
export function getMcpRemovalEvidenceDir(): string {
  return join(getMcpServersDir(), 'removal-evidence');
}

/**
 * The install records of one Add for every harness (CAN-6815). Its own file,
 * so the index and server files are never rewritten for it.
 */
export function getMcpHarnessInstallsFilePath(): string {
  return join(getMcpServersDir(), 'harness-installs.json');
}

export function getMcpServerFilePath(serverId: string): string {
  assertSafeMcpServerId(serverId);
  return join(getMcpServersDir(), `server-${serverId}.json`);
}

export function getCuratedMcpCatalogFilePath(): string {
  return join(getMcpServersDir(), 'curated-catalog.json');
}

export function getMcpServerToolsCacheFilePath(): string {
  return join(getMcpServersDir(), 'tools-cache.json');
}

export function getChatPluginsRootDir(): string {
  return join(getDataDir(), 'chat-plugins');
}

export function getChatSkillPluginDir(
  projectId: string,
  worktreeId: string,
  chatId: string,
): string {
  return join(
    getChatPluginsRootDir(),
    projectId,
    worktreeStorageKey(projectId, worktreeId),
    chatId,
  );
}

/** Root for the locally-materialized curated plugin marketplace and its sync state. */
export function getCuratedPluginsRootDir(): string {
  return join(getDataDir(), 'curated-plugins');
}

/** Cached curated plugin catalog list fetched from Canopy Cloud. */
export function getCuratedPluginsCatalogFilePath(): string {
  return join(getCuratedPluginsRootDir(), 'catalog.json');
}

/** Bounded metadata-only cache for curated pipeline discovery. */
export function getCuratedPipelinesCatalogFilePath(): string {
  return join(getDataDir(), 'curated-pipelines', 'catalog.json');
}

/** Bounded metadata-only cache for curated Automation discovery. */
export function getCuratedAutomationsCatalogFilePath(): string {
  return join(getDataDir(), 'curated-automations', 'catalog.json');
}

/** Lock file guarding concurrent curated plugin sync runs. */
export function getCuratedPluginsSyncLockFilePath(): string {
  return join(getCuratedPluginsRootDir(), 'sync-lock.json');
}

/** On-disk marketplace directory the curated plugin sync engine materializes into. */
export function getCuratedPluginsMarketplaceDir(): string {
  return join(getCuratedPluginsRootDir(), 'marketplace');
}

/** Scratch directory the curated plugin sync engine stages downloads into before promotion. */
export function getCuratedPluginsStagingDir(): string {
  return join(getCuratedPluginsRootDir(), 'staging');
}

/** Which provider accounts the plugin backfill already ran for (CAN-3639). */
export function getProviderPluginBackfillStateFilePath(): string {
  return join(getDataDir(), 'provider-plugin-backfill.json');
}

/** Receipts for the managed marketplaces Canopy registered with a provider (CAN-4482). */
export function getBuiltInPluginMarketplacesFilePath(): string {
  return join(getDataDir(), 'built-in-plugin-marketplaces.json');
}

export function getCodexCompatibilityCacheRootDir(): string {
  return join(getPluginCacheDir(), 'codex-compatibility');
}
export function getWorkspaceDir(workspaceId: string): string {
  return join(getWorkspacesRootDir(), workspaceId);
}

export function getWorkspaceRepoRulesStatePath(workspaceId: string): string {
  return join(getWorkspaceDir(workspaceId), 'repo-rules.json');
}

/** Root for retention-gated deleted worktrees and work entries. */
export function getArchivedContainersRootDir(workspaceId: string): string {
  validateId(workspaceId, 'workspaceId');
  return join(getChatWorkspaceRootDir(workspaceId), 'archived-containers');
}

export function getArchivedContainerDir(
  workspaceId: string,
  containerId: string,
): string {
  validateId(containerId, 'containerId');
  return join(getArchivedContainersRootDir(workspaceId), containerId);
}

/** Durable recovery evidence owned by the restored worktree's metadata root. */
export function getArchivedContainerRecoveryEvidenceDir(
  workspaceId: string,
  worktreeId: string,
  containerId: string,
): string {
  validateId(worktreeId, 'worktreeId');
  validateId(containerId, 'containerId');
  return join(
    getWorktreeDataDir(workspaceId, worktreeId),
    'archive-recovery-evidence',
    containerId,
  );
}

export function getArchivedContainerManifestPath(
  workspaceId: string,
  containerId: string,
): string {
  return join(
    getArchivedContainerDir(workspaceId, containerId),
    'container.json',
  );
}

/** Crash-recovery journal written before an archived worktree is torn down. */
export function getArchivedContainerGitStateStagedPath(
  workspaceId: string,
  containerId: string,
): string {
  return join(
    getArchivedContainerDir(workspaceId, containerId),
    'git-state.staged.json',
  );
}

export function getArchivedContainerChatsPath(
  workspaceId: string,
  containerId: string,
): string {
  return join(getArchivedContainerDir(workspaceId, containerId), 'chats.json');
}

export function getArchivedContainerChatArchivesPath(
  workspaceId: string,
  containerId: string,
): string {
  return join(
    getArchivedContainerDir(workspaceId, containerId),
    'chat-archives.json',
  );
}

export function getArchivedContainerSummaryPath(
  workspaceId: string,
  containerId: string,
): string {
  return join(
    getArchivedContainerDir(workspaceId, containerId),
    'summary.json',
  );
}

export function getArchivedContainerProviderSessionsDir(
  workspaceId: string,
  containerId: string,
): string {
  return join(
    getArchivedContainerDir(workspaceId, containerId),
    'provider-sessions',
  );
}

export function getArchivedContainerExecutionsDir(
  workspaceId: string,
  containerId: string,
): string {
  return join(
    getArchivedContainerDir(workspaceId, containerId),
    'pipeline-executions',
  );
}

export function getArchivedContainerAttachmentsDir(
  workspaceId: string,
  containerId: string,
): string {
  return join(getArchivedContainerDir(workspaceId, containerId), 'attachments');
}

/** Physical workspace-root files retained separately from managed payloads. */
export function getArchivedContainerWorkspaceRootDir(
  workspaceId: string,
  containerId: string,
): string {
  return join(
    getArchivedContainerDir(workspaceId, containerId),
    'workspace-root',
  );
}

export function getArchivedContainerTrackedPlansPath(
  workspaceId: string,
  containerId: string,
): string {
  return join(
    getArchivedContainerDir(workspaceId, containerId),
    'tracked-plans.json',
  );
}

/**
 * Home directory for the global App Advisor assistant. App Advisor sessions
 * always run from this user-visible directory (never a user worktree).
 * App-managed metadata stays in the parent `app-advisor/` directory so it is
 * not exposed in the file explorer or to agent filesystem tools.
 */
export function getAppAdvisorHomeDir(): string {
  return join(getAppManagedChatWorkspaceDir(APP_ADVISOR_PROJECT_ID), 'home');
}

/**
 * Home directory of a custom Bot (BOTS-03): its turn's cwd and its own
 * `AGENTS.md` instructions, beside its app-managed chat metadata in
 * `app-workspaces/bot--<ulid>/`. Every directory projection reaches it
 * through {@link getBotHomeDirForProjectId}. Throws for the default Bot,
 * whose home is {@link getAppAdvisorHomeDir}.
 */
export function getCustomBotHomeDir(botId: BotId): string {
  return join(
    getAppManagedChatWorkspaceDir(projectIdForCustomBotId(botId)),
    'home',
  );
}

/**
 * The home a Bot or Orchestrator chat works in (BOTS-03): a custom Bot's own
 * home, and the Orchestrator home for the default Bot and any other project.
 * A path only: every entry that reads, runs a process in, writes into or
 * copies out of it runs its Bot entry guard (`bots/bot-entry-guard.ts`)
 * first, which refuses a custom Bot while Labs is off, a deleted Bot, a link
 * in its folder and a path outside it.
 */
export function getBotHomeDirForProjectId(projectId: string): string {
  const botId = botIdForProjectId(projectId);
  return botId === null || botId === APP_ADVISOR_BOT_ID
    ? getAppAdvisorHomeDir()
    : getCustomBotHomeDir(botId);
}

/**
 * A custom Bot's settings (BOTS-03): its plugin selections, retention and
 * definition version, beside its home and out of its agents' reach. Only
 * `bots/bot-settings.ts` reads or writes it.
 */
export function getCustomBotSettingsFilePath(botId: BotId): string {
  return join(
    getAppManagedChatWorkspaceDir(projectIdForCustomBotId(botId)),
    'settings.json',
  );
}

/** A custom Bot's instruction-save receipt, as the Orchestrator's below. */
export function getCustomBotInstructionSaveFilePath(botId: BotId): string {
  return join(
    getAppManagedChatWorkspaceDir(projectIdForCustomBotId(botId)),
    'instruction-save.json',
  );
}

/**
 * The Orchestrator's Slack conversations entry: the entry Slack sends land in
 * now and every entry ID it has had (CAN-7604). App-managed metadata, kept out
 * of the Orchestrator's home directory.
 */
export function getAppAdvisorSlackConversationsFilePath(): string {
  return join(
    getAppManagedChatWorkspaceDir(APP_ADVISOR_PROJECT_ID),
    'slack-conversations.json',
  );
}

/**
 * The Orchestrator's conversations entries for every messaging channel after
 * Slack (CAN-9039), versioned. A file of its own, so a desktop released
 * before it, which rewrites `slack-conversations.json` from Slack's fields,
 * never drops them.
 */
export function getAppAdvisorMessagingConversationsFilePath(): string {
  return join(
    getAppManagedChatWorkspaceDir(APP_ADVISOR_PROJECT_ID),
    'messaging-conversations.json',
  );
}

export function getAppAdvisorSettingsFilePath(): string {
  return join(
    getAppManagedChatWorkspaceDir(APP_ADVISOR_PROJECT_ID),
    'settings.json',
  );
}

export function getAppAdvisorInstructionSaveFilePath(): string {
  return join(
    getAppManagedChatWorkspaceDir(APP_ADVISOR_PROJECT_ID),
    'instruction-save.json',
  );
}

/**
 * Writable home directory for the embedded Pipeline Editor assistant. Durable
 * app-managed metadata stays in the parent directory so the agent cannot
 * modify its own policy files through workspace-scoped tools.
 */
export function getPipelineEditorHomeDir(): string {
  return join(
    getAppManagedChatWorkspaceDir(PIPELINE_EDITOR_PROJECT_ID),
    'home',
  );
}

export function getWorkspaceConfigPath(workspaceId: string): string {
  return w5ManifestImagePath(getWorkspacesRootDir(), workspaceId);
}

/** User-scoped local memory store. */
export function getUserMemoryDir(): string {
  return join(getDataDir(), 'memory');
}

/** Workspace-scoped local memory store shared by worktree and cowork chats. */
export function getWorkspaceMemoryDir(workspaceId: string): string {
  return join(getWorkspaceDir(workspaceId), 'memory');
}

/**
 * One Bot's local memory store (`<data>/bots/<botId>/memory/`), outside the
 * Bot's home folder so no app metadata lands in a checkout. Throws for a
 * malformed Bot ID, so no caller can build a path from an unchecked value.
 */
export function getBotMemoryDir(botId: BotId): string {
  return botMemoryDirUnder(getDataDir(), botId);
}

/**
 * Account replicas of synced memory scopes, one folder per account
 * (`memory-replicas/<accountId>/`), written only by the memory sync engine
 * and the local memory store through the scope resolver.
 */
export function getMemoryReplicasRootDir(): string {
  return join(getDataDir(), 'memory-replicas');
}

/** Local, sensitive reports and automatic dumps from memory diagnostics. */
export function getMemoryReportsDir(): string {
  return join(getDataDir(), 'memory-reports');
}

/**
 * A code workspace's notes (Markdown files and `index.json`). The storage
 * ownership rows claim the folder through this helper; core-daemon is its one
 * writer (CAN-9912, packages/core-runtime's daemon-workspace-text-items), and
 * Electron main must not import it. Cowork notes live in the managed subdir
 * of the Cowork working folder instead.
 */
export function getWorkspaceNotesDir(workspaceId: string): string {
  return join(getWorkspaceDir(workspaceId), 'notes');
}

/** Prompts sibling of {@link getWorkspaceNotesDir}; same owner and caveat. */
export function getWorkspacePromptsDir(workspaceId: string): string {
  return join(getWorkspaceDir(workspaceId), 'prompts');
}

export function getWorkspaceClaudeMdPath(workspaceId: string): string {
  return join(getWorkspaceDir(workspaceId), 'CLAUDE.md');
}

export function getWorkspaceWorktreesFilePath(workspaceId: string): string {
  return w5WorktreesImagePath(getWorkspacesRootDir(), workspaceId);
}

/** Points the worktree key seams at these lists; main calls it at startup. */
export function installDesktopWorktreeRowSource(): () => void {
  return installWorktreeRowSource({
    worktreeListPath: (workspaceId) =>
      getWorkspaceWorktreesFilePath(workspaceId),
  });
}

/** Membership sidecar; item order stays in the owning registry. */
export function getSidebarItemGroupsFilePath(workspaceId: string): string {
  validateId(workspaceId, 'workspace id');
  return join(
    isBotProjectId(workspaceId)
      ? getAppManagedChatWorkspaceDir(workspaceId)
      : getWorkspaceDir(workspaceId),
    'sidebar-item-groups.json',
  );
}

/**
 * The directory holding every worktree checkout of a code workspace: the
 * root its manifest records (`worktrees.noindex/` for code workspaces created
 * on macOS), else `worktrees/`. See
 * `@canopy/core-runtime/node/workspace/worktree-checkout-location`.
 */
export function getWorkspaceWorktreesRootDir(workspaceId: string): string {
  return join(
    getWorkspaceDir(workspaceId),
    workspaceWorktreeCheckoutRootName(workspaceId),
  );
}

export function getWorkspaceWorktreeDir(
  workspaceId: string,
  worktreeId: string,
): string {
  return join(
    getWorkspaceWorktreesRootDir(workspaceId),
    worktreeCheckoutName(workspaceId, worktreeId),
  );
}

export function getWorkspaceWorktreeRootRepoDir(
  workspaceId: string,
  worktreeId: string,
): string {
  return getWorkspaceWorktreeDir(workspaceId, worktreeId);
}

export function getWorkspaceWorktreeReposDir(
  workspaceId: string,
  worktreeId: string,
): string {
  return join(getWorkspaceWorktreeDir(workspaceId, worktreeId), 'repos');
}

export function getWorkspaceWorktreeRepoDir(
  workspaceId: string,
  worktreeId: string,
  repoDirName: string,
): string {
  return join(
    getWorkspaceWorktreeReposDir(workspaceId, worktreeId),
    repoDirName,
  );
}

export function getWorktreeStoreRoots(
  workspaceId: string,
  chatRootKind: WorktreeChatRootKind = isAppManagedChatWorkspace(workspaceId)
    ? 'app-managed'
    : 'workspace',
): WorktreeStoreRoots {
  return resolveWorktreeStoreRoots({
    dataRoot: getDataDir(),
    workspaceId,
    chatRootKind,
  });
}

/**
 * Root directory holding a workspace's chat metadata. App-managed chat
 * workspaces (App Advisor, plan-explore, pipeline-editor) store theirs under
 * `app-workspaces/<id>`; real user workspaces use the standard workspace dir.
 * Mirrors the routing used by `getWorktreeAttachmentsDir` /
 * `getWorktreeDataRootDir`.
 */
export function getChatWorkspaceRootDir(workspaceId: string): string {
  return isAppManagedChatWorkspace(workspaceId)
    ? getAppManagedChatWorkspaceDir(workspaceId)
    : getWorkspaceDir(workspaceId);
}

function getWorkspaceChatTabsDir(workspaceId: string): string {
  return join(getChatWorkspaceRootDir(workspaceId), 'chats');
}

function getWorkspaceChatJournalsDir(workspaceId: string): string {
  return join(getChatWorkspaceRootDir(workspaceId), 'chat-journals');
}

/**
 * Work Entry registry (`CoworkWorkEntriesFile`) for a Work Entry workspace.
 * Entries occupy the `worktreeId` slot in every per-worktree
 * store (`chats/{entryId}.json`, `chat-archives/{entryId}.json`,
 * `summaries/{entryId}.json`, `worktree-data/{entryId}/`).
 */
export function getWorkspaceWorkEntriesFilePath(workspaceId: string): string {
  return join(getChatWorkspaceRootDir(workspaceId), 'work-entries.json');
}

/** Secondary evidence of a Bot's first Task commit, beside its registry. */
export function getBotFirstTaskRecordFilePath(workspaceId: string): string {
  return join(getChatWorkspaceRootDir(workspaceId), 'first-task-committed');
}

export function getWorkspaceWorkEntryAutoDeleteFilePath(
  workspaceId: string,
): string {
  return join(
    getChatWorkspaceRootDir(workspaceId),
    'work-entry-auto-delete.json',
  );
}

/** Attention is app metadata, never stored in a checkout. */
export function getAutoDeleteAttentionFilePath(): string {
  return join(getDataDir(), 'auto-delete-attention.json');
}

/** Settings → Git "Archive on merge": the merges it has handled. */
export function getArchiveOnMergeFilePath(): string {
  return join(getDataDir(), 'archive-on-merge.json');
}

export function getWorkspaceChatTabsFilePath(
  workspaceId: string,
  worktreeId: string,
): string {
  const storageKey = worktreeStorageKey(workspaceId, worktreeId);
  return join(getWorkspaceChatTabsDir(workspaceId), `${storageKey}.json`);
}

/** Durable semantic chat journal for one workspace/worktree scope. */
export function getWorkspaceChatJournalFilePath(
  workspaceId: string,
  worktreeId: string,
): string {
  const storageKey = worktreeStorageKey(workspaceId, worktreeId);
  return join(getWorkspaceChatJournalsDir(workspaceId), `${storageKey}.jsonl`);
}

/** Legacy single-repository alias; storage is workspace-aware. */
export function getChatJournalFilePath(
  projectId: string,
  worktreeId: string,
): string {
  return getWorkspaceChatJournalFilePath(projectId, worktreeId);
}

export function getChatStateBackupFilePath(snapshotPath: string): string {
  return `${snapshotPath}.bak`;
}

function getWorkspaceChatArchivesDir(workspaceId: string): string {
  return join(getChatWorkspaceRootDir(workspaceId), 'chat-archives');
}

export function getWorkspaceChatArchivesFilePath(
  workspaceId: string,
  worktreeId: string,
): string {
  const storageKey = worktreeStorageKey(workspaceId, worktreeId);
  // The key becomes a file name: refuse traversal and separators (CAN-7346).
  validateId(storageKey, 'worktreeId');
  return join(getWorkspaceChatArchivesDir(workspaceId), `${storageKey}.json`);
}

/** Where a workspace's (or app workspace's) summary files live. */
export function getWorkspaceSummariesDir(workspaceId: string): string {
  return join(getChatWorkspaceRootDir(workspaceId), 'summaries');
}

function getWorkspaceTrackedPlansDir(workspaceId: string): string {
  return join(getWorkspaceDir(workspaceId), 'plans');
}

export function getWorkspaceTrackedPlansFilePath(
  workspaceId: string,
  worktreeId: string,
): string {
  const storageKey = worktreeStorageKey(workspaceId, worktreeId);
  return join(getWorkspaceTrackedPlansDir(workspaceId), `${storageKey}.json`);
}

function getWorkspaceDetectedPlansDir(workspaceId: string): string {
  return join(getWorkspaceDir(workspaceId), 'detected-plans');
}

export function getWorkspaceDetectedPlansFilePath(
  workspaceId: string,
  worktreeId: string,
): string {
  const storageKey = worktreeStorageKey(workspaceId, worktreeId);
  return join(getWorkspaceDetectedPlansDir(workspaceId), `${storageKey}.json`);
}

export function getWorkspaceWorktreeAttachmentsDir(
  workspaceId: string,
  worktreeId: string,
): string {
  return join(
    getWorkspaceDir(workspaceId),
    'attachments',
    worktreeStorageKey(workspaceId, worktreeId),
  );
}
export function getWorkspaceWorktreeSummaryFilePath(
  workspaceId: string,
  worktreeId: string,
): string {
  const storageKey = worktreeStorageKey(workspaceId, worktreeId);
  return join(getWorkspaceSummariesDir(workspaceId), `${storageKey}.json`);
}

// ---------------------------------------------------------------------------
// Cowork workspaces (type: 'cowork')
// ---------------------------------------------------------------------------

/**
 * Managed home folder for a cowork workspace without an external
 * `externalPath`. This is the agent cwd and the user's plain project folder;
 * Canopy metadata (chats, chat-history, derived) lives in sibling dirs, never
 * inside `home/`. Prefer {@link getCoworkWorkspaceRootDir} for the actual
 * working directory, which honors an attached external directory when set.
 */
export function getWorkspaceHomeDir(workspaceId: string): string {
  return join(getWorkspaceDir(workspaceId), 'home');
}

/**
 * THE way to resolve a cowork workspace's working folder. Returns the
 * registered {@link getWorkspaceExternalPath} directory for the workspace
 * when one is attached, otherwise falls back to the managed home directory
 * (`workspaces/{id}/home/`). Every runtime consumer of a cowork workspace's
 * cwd/`.{brand}/` root must go through this helper rather than calling
 * `getWorkspaceHomeDir` directly, so attached external folders are honored.
 */
export function getCoworkWorkspaceRootDir(workspaceId: string): string {
  return coworkWorkspaceRootDirFor(
    workspaceId,
    getWorkspaceExternalPath(workspaceId) ?? undefined,
  );
}

/**
 * The pure form of {@link getCoworkWorkspaceRootDir} for callers that already
 * hold the workspace's persisted `externalPath` (a `workspace.json` read, a
 * sidebar item) and must not depend on the external-path registry having
 * been rebuilt: an attached folder is the root, otherwise the managed home.
 * Both entry points share this one fallback rule so it cannot drift.
 */
export function coworkWorkspaceRootDirFor(
  workspaceId: string,
  externalPath: string | undefined,
): string {
  return externalPath ?? getWorkspaceHomeDir(workspaceId);
}

/**
 * Dedicated archived-chat root for cowork workspaces. Each archived chat gets
 * `chat-history/{chatId}/{meta.json,summary.md,conversation.json}` — the
 * cowork analog of `chat-archives/`, kept separate because cowork archives
 * are per-chat directory trees, not per-worktree JSON files.
 */
export function getWorkspaceChatHistoryRootDir(workspaceId: string): string {
  return join(getWorkspaceDir(workspaceId), 'chat-history');
}

export function getWorkspaceChatHistoryDir(
  workspaceId: string,
  chatId: string,
): string {
  return join(getWorkspaceChatHistoryRootDir(workspaceId), chatId);
}

export function getWorkspaceChatHistoryMetaFilePath(
  workspaceId: string,
  chatId: string,
): string {
  return join(getWorkspaceChatHistoryDir(workspaceId, chatId), 'meta.json');
}

export function getWorkspaceChatHistorySummaryFilePath(
  workspaceId: string,
  chatId: string,
): string {
  return join(getWorkspaceChatHistoryDir(workspaceId, chatId), 'summary.md');
}

export function getWorkspaceChatHistoryConversationFilePath(
  workspaceId: string,
  chatId: string,
): string {
  return join(
    getWorkspaceChatHistoryDir(workspaceId, chatId),
    'conversation.json',
  );
}

/** Rebuildable per-workspace derived data (search index, history index). */
export function getWorkspaceDerivedDir(workspaceId: string): string {
  return join(getWorkspaceDir(workspaceId), 'derived');
}

function getWorkspaceSplitMapsDir(workspaceId: string): string {
  return join(getWorkspaceDir(workspaceId), 'split-maps');
}

export function getWorkspaceSplitMapFilePath(
  workspaceId: string,
  worktreeId: string,
): string {
  const storageKey = worktreeStorageKey(workspaceId, worktreeId);
  return join(getWorkspaceSplitMapsDir(workspaceId), `${storageKey}.json`);
}

/** Journals for organization project setups that have not finished. */
export function getOrgProjectSetupsDir(): string {
  return join(getDataDir(), 'org-project-setups');
}

/** Journals for cloud project setups on this device (CAN-5192). */
export function getProjectSetupsDir(): string {
  return join(getDataDir(), 'project-setups');
}

export function getOrgSharedMultiRepoCreationsDir(): string {
  return join(getDataDir(), 'org-shared-multi-repo-creations');
}

/** The device's fencing generation for organization project claims. */
export function getInstallationGenerationFilePath(): string {
  return join(getDataDir(), 'installation-generation.json');
}

/** Device-private relationship decisions; never mirrored to the cloud. */
export function getOrgProjectLinksFilePath(): string {
  return join(getDataDir(), 'org-project-links.json');
}

/**
 * Which workspaces the CAN-3517 activity repair already ran for, per account.
 * Device-local; holds workspace ids and outcomes only.
 */
export function getActivityScopeRepairFilePath(): string {
  return join(getDataDir(), 'activity-scope-repair.json');
}

/**
 * The one-time automatic conversion pass per organization (hybrid model).
 * Device-local; holds organization and workspace ids and timestamps only.
 */
export function getOrgProjectMigrationPassesFilePath(): string {
  return join(getDataDir(), 'org-project-migration-passes.json');
}

/** Explicit, account-scoped project conversion recovery; never inside a checkout. */
export function getPersonalOrganizationUpgradeFilePath(): string {
  return join(getDataDir(), 'personal-organization-upgrade.json');
}

/**
 * The organization skills and plugins each organization workspace on this
 * computer last read from the web core, and what was installed for them
 * (CAN-6236). A cache: losing it costs a re-read.
 */
export function getOrganizationCapabilitiesCachePath(): string {
  return join(getDataDir(), 'organization-capabilities', 'cache.json');
}

/** Review metadata lives beside the workspace manifest, never in a checkout. */
export function getWorkspaceScriptActionsPath(workspaceId: string): string {
  return join(getWorkspaceDir(workspaceId), 'script-actions.json');
}
export function getScriptAliasesPath(): string {
  return join(getDataDir(), 'script-aliases.json');
}

/** Sealed workflow audit sidecars, separate from plaintext observability. */
export function getWorkflowAuditTranscriptsDir(): string {
  return join(getWorkflowAssistantChatsDir(), 'audit-transcripts');
}
