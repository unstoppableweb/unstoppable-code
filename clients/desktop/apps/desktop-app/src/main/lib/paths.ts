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
import { join, relative, resolve, sep } from 'path';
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
  WORKFLOW_ASSISTANT_HOMES_DIR_NAME,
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
    identity.active = false;
  }
}

export function getDataDir(): string {
  const identity = codeReviewStorageIdentity.getStore();
  if (identity?.active) return identity.dataDir;
  return getCanopyDataDir();
}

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

export function getDictationModelsDir(): string {
  return join(getDataDir(), 'dictation', 'models');
}

export function getPipelinePackagesDir(): string {
  return join(getDataDir(), 'pipeline-packages', 'v1');
}

export function getWorkflowVaultKeysFilePath(): string {
  return join(getDataDir(), 'workflow-vault-keys-v1.bin');
}

export function getWorkflowChatRegistryFilePath(): string {
  return join(getDataDir(), 'workflow-chat-registry-v1.cwfenc');
}

export function getWorkflowAssistantChatsDir(): string {
  return join(getDataDir(), WORKFLOW_ASSISTANT_CHAT_ROOT_NAME);
}

export function getWorkflowAssistantAttachmentsDir(): string {
  return join(getDataDir(), 'workflow-assistant-attachments-v1');
}

export function getWorkflowAssistantHomeDir(scopeId: string): string {
  if (!isWorkflowAssistantScopeId(scopeId))
    throw new Error('Not a workflow assistant scope id.');
  return join(getWorkflowAssistantHomesDir(), scopeId);
}

export function getWorkflowAssistantHomesDir(): string {
  return join(getDataDir(), WORKFLOW_ASSISTANT_HOMES_DIR_NAME);
}

export function getPipelineDataRoot(): string {
  return join(getDataDir(), 'pipeline-data');
}

export function getPipelineDataDir(id: string): string {
  validateId(id, 'pipeline data id');
  return pipelineDataDir(getPipelineDataRoot(), id);
}

export function getPipelineAssetsDir(id: string): string {
  validateId(id, 'pipeline data id');
  return pipelineAssetsDir(getPipelineDataRoot(), id);
}

export function getPipelineAssetsManifestPath(id: string): string {
  validateId(id, 'pipeline data id');
  return pipelineAssetsManifestPath(getPipelineDataRoot(), id);
}

export function getPipelinePackageInstallStorePath(): string {
  return join(getDataDir(), 'pipeline-package-installs.json');
}

export function getPipelineInstallIntentsDir(): string {
  return join(getDataDir(), 'pipeline-install-intents');
}

export function getPipelineUpsertIntentsDir(): string {
  return join(getDataDir(), 'pipeline-upsert-intents-v1');
}

export function getPipelinePackageDismissalStorePath(): string {
  return join(getDataDir(), 'pipeline-package-dismissals.json');
}

export function getSharedContainersRootDir(): string {
  return join(getDataDir(), 'shared-containers');
}

export function getSharedContainerAcceptanceFilePath(): string {
  return join(getDataDir(), 'shared-container-acceptance.json');
}

export function getSharedContainerRunEnvFilePath(): string {
  return join(getDataDir(), 'shared-container-run-env.json');
}

export function getAgentChatSecretsFilePath(): string {
  return join(getDataDir(), 'agent-secrets', 'chat-secrets.json');
}

export function getAgentSecretAmbientEnvDir(): string {
  return agentSecretAmbientEnvDirUnder(getDataDir());
}

export function getAgentSecretAuditFilePath(): string {
  return join(getDataDir(), 'agent-secrets', 'audit.jsonl');
}

export function getSharedContainerCapabilityInstallJournalDir(): string {
  return join(getDataDir(), 'shared-container-capability-installs');
}

export function getWorkspacesRootDir(): string {
  return join(getDataDir(), 'workspaces');
}

export async function discardTargetDisplayPath(
  target: string,
): Promise<string | null> {
  const root = getDataDir();
  if (
    !target.startsWith(getWorkspacesRootDir() + sep) ||
    resolve(target) !== target
  )
    return target;
  const realRoot = await realpath(root).catch(() => null);
  return realRoot === null ? null : join(realRoot, relative(root, target));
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

export function getClientPreferencesFilePath(): string {
  return join(getDataDir(), 'client-preferences.json');
}

export function getWorktreeDataPurgesFilePath(): string {
  return join(getDataDir(), 'worktree-data-purges.json');
}

export const preferencesReadPaths = {
  document: (): string => join(getDataDir(), 'preferences.json'),
  ownerRecords: (): string =>
    join(getDataDir(), ...PREFERENCES_OWNER_RECORDS_FOLDER.split('/')),
  backups: (): string =>
    join(getDataDir(), ...PREFERENCES_BACKUPS_FOLDER.split('/')),
};

export function getLocalOnlySettingsFilePath(): string {
  return join(getDataDir(), 'local-only.json');
}

export function getLocalOnlyEgressLogPath(): string {
  return join(getDataDir(), 'local-only-egress.jsonl');
}

export function getBotsRegistryFilePath(): string {
  return join(getDataDir(), 'bots.json');
}

export function getBotProposalsFilePath(): string {
  return join(getDataDir(), 'bot-proposals.json');
}

export function getBotApprovalsFilePath(): string {
  return join(getDataDir(), 'bot-approvals.json');
}

export function getBotModeExceptionsFilePath(): string {
  return join(getDataDir(), 'bot-mode-exceptions.json');
}

export function getBotUploadRulesFilePath(): string {
  return join(getDataDir(), 'bot-upload-rules.json');
}

export function getBotImportsPendingFilePath(): string {
  return join(getDataDir(), 'bot-imports-pending.json');
}

export function getBotMonitorsFilePath(): string {
  return join(getDataDir(), 'bot-monitors.json');
}

export function getBotPausesFilePath(): string {
  return join(getDataDir(), 'bot-pauses.json');
}

export function getBotTaskResultsFilePath(): string {
  return join(getDataDir(), 'bot-task-results.json');
}

export function getSlackInterestBlockListFilePath(): string {
  return join(getDataDir(), 'slack-interest-block-list.json');
}

export function getBotChatMemorySessionsFilePath(): string {
  return join(getDataDir(), 'bot-chat-memory-sessions.json');
}

export function getMigrationsFilePath(): string {
  return join(getDataDir(), 'migrations.json');
}

export function getChatSearchIndexPath(): string {
  return join(getDataDir(), 'derived', 'chat-search-v11.sqlite');
}

export function getFinishedPipelineRunIndexPath(): string {
  return join(getDataDir(), 'derived', 'finished-pipeline-runs.json');
}

export function getLegacyChatSearchIndexPath(): string {
  return join(getDataDir(), 'derived', 'chat-search.sqlite');
}

export function getLedgerDatabasePath(): string {
  return join(getDataDir(), 'ledger', 'ledger.sqlite');
}

export function getW5CommitLogPath(): string {
  return join(getDataDir(), 'w5', 'commit-log.sqlite');
}

export function getOperationLedgerPath(): string {
  return join(getDataDir(), 'operations', 'operation-ledger.sqlite');
}

export function getHookQueueDir(): string {
  return join(getDataDir(), 'initiated-work', 'hook-queue');
}

export function getWorkflowWebhookBindingsPath(): string {
  return join(getDataDir(), 'workflow-webhooks', 'bindings.json');
}

export function getW5FlipBackupMarkerPath(): string {
  return join(getDataDir(), 'w5', 'flip-backup.json');
}

export function getW5DestructiveLifecycleDir(): string {
  return join(getDataDir(), 'w5', 'destructive-lifecycles');
}

export function getW5QuarantinedLifecycleDir(): string {
  return join(getDataDir(), 'w5', 'quarantined-lifecycles');
}

export function getLedgerLifecycleIntentsPath(): string {
  return join(getDataDir(), 'ledger', 'lifecycle-intents.json');
}

export function getLedgerGuestRebindIntentsPath(): string {
  return join(getDataDir(), 'ledger', 'guest-rebind-intents.json');
}

export function getCoworkMigrationMapFilePath(): string {
  return join(getDataDir(), 'cowork-migration.json');
}

export function getAppAdvisorWatchersFilePath(): string {
  return join(getDataDir(), 'app-advisor-watchers.json');
}

export function getAutomationsFilePath(): string {
  return join(getDataDir(), 'automations.json');
}

export function getAutomationRollbackHoldsFilePath(): string {
  return join(getDataDir(), 'automation-rollback-holds.json');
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

export function getSkillSuggestionsStateFilePath(): string {
  return join(getDataDir(), 'skill-suggestions.json');
}

export function getSkillSuggestionFingerprintsFilePath(): string {
  return join(
    getDataDir(),
    'derived',
    'skill-suggestions',
    'fingerprints.jsonl',
  );
}

export function getSkillSuggestionsHelperDir(): string {
  return join(getDataDir(), 'derived', 'skill-suggestions', 'helper');
}

export function getSharedItemUpdateSubscriptionsFilePath(): string {
  return join(getDataDir(), 'shared-item-update-subscriptions.json');
}

export function getUsageLimitedChatsFilePath(): string {
  return join(getDataDir(), 'usage-limited-chats.json');
}

export function getResumeQueueFilePath(): string {
  return join(getDataDir(), 'resume-queue.json');
}

export function getSpaceNotificationPolicyDir(): string {
  return join(getDataDir(), 'space-notification-policy');
}

export function getLegacyOnboardingChecklistFilePath(): string {
  return join(getDataDir(), 'onboarding-checklist.json');
}

export function getExternalProjectImportsFilePath(): string {
  return join(getDataDir(), 'external-project-imports.json');
}

export function getUnconfirmedAgentSendsFilePath(): string {
  return join(getDataDir(), 'unconfirmed-agent-sends.json');
}

export function getActivationJourneyFilePath(): string {
  return join(getDataDir(), 'activation-journey.json');
}

export function getCloudReachBackFilePath(): string {
  return join(getDataDir(), 'cloud-reach-back.json');
}

export function getCloudReachBackActivityFilePath(): string {
  return join(getDataDir(), 'cloud-reach-back-activity.json');
}

export function getServedCampaignConfigFilePath(): string {
  return join(getDataDir(), 'notification-campaigns.json');
}

export function getModelPolicyMarkerFilePath(): string {
  return join(getDataDir(), 'model-policy-marker.json');
}

export function getModelGatewayMarkerFilePath(): string {
  return join(getDataDir(), 'model-gateway-marker.json');
}

export function getProviderUsageLockFilePath(): string {
  return join(getDataDir(), 'provider-usage-lock.json');
}

export function getWorkspaceContextFilePath(): string {
  return join(getDataDir(), 'workspace-context.json');
}

export function getOrgProjectCatalogDir(): string {
  return join(getDataDir(), 'org-project-catalog');
}

export function getTurnFeedbackOutboxFilePath(): string {
  return join(getDataDir(), 'turn-feedback-outbox.json');
}

export function getOrphanedWorktreeCleanupFilePath(): string {
  return join(getDataDir(), 'orphaned-worktree-cleanup.json');
}

export function getCombineJournalsDir(): string {
  return join(getDataDir(), 'combine-journals');
}

export function getSharedRunCommentsFilePath(): string {
  return join(getDataDir(), 'shared-run-comments.json');
}

export function getGitHubRefreshLedgerFilePath(): string {
  return join(getDataDir(), 'github-refresh-ledger.json');
}

export function getGitFetchFreshnessFilePath(): string {
  return join(getDataDir(), 'git-fetch-freshness.json');
}

export function getGitDefaultBranchFreshnessFilePath(): string {
  return join(getDataDir(), 'git-default-branch-freshness.json');
}

export function getCodexAppServerPidsFilePath(): string {
  return join(getDataDir(), 'codex-app-server-pids.json');
}

export function getClaudeProcessPidsFilePath(): string {
  return join(getDataDir(), 'claude-process-pids.json');
}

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

export function getTelemetrySyncDir(): string {
  return join(getAgentObservabilityDir(), 'telemetry-sync');
}

export function getTelemetrySyncQueueFilePath(): string {
  return join(getTelemetrySyncDir(), 'queue.jsonl');
}

export function getTelemetrySyncMapFilePath(): string {
  return join(getTelemetrySyncDir(), 'sync-map.json');
}

export function getAgentObservabilityAppEventsDir(): string {
  return join(getAgentObservabilityDiagnosticsDir(), 'app-events');
}

export function getAgentObservabilityAppEventsDayFilePath(day: string): string {
  return join(getAgentObservabilityAppEventsDir(), `${day}.jsonl`);
}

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

export function getWorktreeTerminalLegacyLayout(
  workspaceId: string,
): 'workspaces' | 'app-workspaces' {
  return isAppManagedChatWorkspace(workspaceId)
    ? 'app-workspaces'
    : 'workspaces';
}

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

export function getWorktreePanelLayoutFilePath(
  workspaceId: string,
  worktreeId: string,
): string {
  return join(getWorktreeDataDir(workspaceId, worktreeId), 'panel-layout.json');
}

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

export function getWorktreePanelLayoutModeFilePath(
  workspaceId: string,
  worktreeId: string,
): string {
  return join(
    getWorktreeDataDir(workspaceId, worktreeId),
    'panel-layout-mode.json',
  );
}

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

export function getStandaloneChatDir(): string {
  return join(getDataDir(), 'standalone-chat');
}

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

export function getPlanExploreScopeDir(
  workspaceId: string,
  worktreeId: string,
): string {
  validateId(worktreeId, 'worktreeId');
  return join(getWorktreeDataDir(workspaceId, worktreeId), 'plan-explore');
}

export function getPlanExploreFileDir(
  workspaceId: string,
  worktreeId: string,
  planId: string,
): string {
  validateId(planId, 'planId');
  return join(getPlanExploreScopeDir(workspaceId, worktreeId), planId);
}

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

export function getLegacyCodeReviewChatsDir(): string {
  return join(getDataDir(), 'code-review-chats');
}

export function getCodeReviewChatsDir(): string {
  return getWorkspaceChatTabsDir(CODE_REVIEW_CHAT_PROJECT_ID);
}

export function getCodeReviewRegistryFilePath(): string {
  return join(getCodeReviewChatsDir(), 'registry.json');
}

export function getCodeReviewChatTabsFilePath(scopeKey: string): string {
  validateId(scopeKey, 'worktreeId');
  return join(getCodeReviewChatsDir(), `${scopeKey}.json`);
}

export function getCodeReviewStateFilePath(
  workspaceId: string,
  worktreeId: string,
): string {
  return codeReviewStatePath(getWorktreeDataDir(workspaceId, worktreeId));
}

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

export function getAccountProxyCredentialStorePath(): string {
  return join(getSecureStorageDir(), 'account-proxy-credentials.json');
}

export function getAccountProxyLocalDir(): string {
  return join(getDataDir(), 'account-proxy-local');
}

export function getAccountProxyChatPinsPath(): string {
  return join(getDataDir(), 'account-proxy-chat-pins.json');
}

export function getAccountProxyLocalRuntimeDir(): string {
  return join(getAccountProxyLocalDir(), 'runtime');
}

export function getModelGatewayCredentialStorePath(): string {
  return join(getSecureStorageDir(), 'model-gateway-credentials.json');
}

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

export function getCodexSharedMarketplacesDir(): string {
  return join(getDataDir(), 'codex-shared-marketplaces');
}

export function getPluginHarnessInstallsFilePath(): string {
  return join(getDataDir(), 'plugin-harness-installs.json');
}

export function getPluginStandInsFilePath(): string {
  return join(getDataDir(), 'plugin-stand-ins.json');
}

export function getPipelinePluginPreferencesFilePath(): string {
  return join(getDataDir(), 'pipeline-plugin-preferences.json');
}

export function getPipelineLocalMetadataFilePath(): string {
  return join(getDataDir(), 'pipeline-local-metadata.json');
}

export function getProjectPipelineShareLinksFilePath(): string {
  return join(getCanopyDataDir(), 'pipelines', '.project-share-links.json');
}

export function getPipelineDefinitionReplaysFilePath(): string {
  return join(getDataDir(), 'pipeline-definition-replays.json');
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

export function getMcpRemovalEvidenceDir(): string {
  return join(getMcpServersDir(), 'removal-evidence');
}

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

export function getCuratedPluginsRootDir(): string {
  return join(getDataDir(), 'curated-plugins');
}

export function getCuratedPluginsCatalogFilePath(): string {
  return join(getCuratedPluginsRootDir(), 'catalog.json');
}

export function getCuratedPipelinesCatalogFilePath(): string {
  return join(getDataDir(), 'curated-pipelines', 'catalog.json');
}

export function getCuratedAutomationsCatalogFilePath(): string {
  return join(getDataDir(), 'curated-automations', 'catalog.json');
}

export function getCuratedBotTemplatesCatalogFilePath(): string {
  return join(getDataDir(), 'curated-bot-templates', 'pages.json');
}

export function getCuratedPluginsSyncLockFilePath(): string {
  return join(getCuratedPluginsRootDir(), 'sync-lock.json');
}

export function getCuratedPluginsMarketplaceDir(): string {
  return join(getCuratedPluginsRootDir(), 'marketplace');
}

export function getCuratedPluginsStagingDir(): string {
  return join(getCuratedPluginsRootDir(), 'staging');
}

export function getProviderPluginBackfillStateFilePath(): string {
  return join(getDataDir(), 'provider-plugin-backfill.json');
}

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

export function getAppAdvisorHomeDir(): string {
  return join(getAppManagedChatWorkspaceDir(APP_ADVISOR_PROJECT_ID), 'home');
}

export function getCustomBotHomeDir(botId: BotId): string {
  return join(
    getAppManagedChatWorkspaceDir(projectIdForCustomBotId(botId)),
    'home',
  );
}

export function getBotHomeDirForProjectId(projectId: string): string {
  const botId = botIdForProjectId(projectId);
  return botId === null || botId === APP_ADVISOR_BOT_ID
    ? getAppAdvisorHomeDir()
    : getCustomBotHomeDir(botId);
}

export function getCustomBotSettingsFilePath(botId: BotId): string {
  return join(
    getAppManagedChatWorkspaceDir(projectIdForCustomBotId(botId)),
    'settings.json',
  );
}

export function getCustomBotInstructionSaveFilePath(botId: BotId): string {
  return join(
    getAppManagedChatWorkspaceDir(projectIdForCustomBotId(botId)),
    'instruction-save.json',
  );
}

export function getAppAdvisorSlackConversationsFilePath(): string {
  return join(
    getAppManagedChatWorkspaceDir(APP_ADVISOR_PROJECT_ID),
    'slack-conversations.json',
  );
}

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

export function getPipelineEditorHomeDir(): string {
  return join(
    getAppManagedChatWorkspaceDir(PIPELINE_EDITOR_PROJECT_ID),
    'home',
  );
}

export function getWorkspaceConfigPath(workspaceId: string): string {
  return w5ManifestImagePath(getWorkspacesRootDir(), workspaceId);
}

export function getUserMemoryDir(): string {
  return join(getDataDir(), 'memory');
}

export function getWorkspaceMemoryDir(workspaceId: string): string {
  return join(getWorkspaceDir(workspaceId), 'memory');
}

export function getBotMemoryDir(botId: BotId): string {
  return botMemoryDirUnder(getDataDir(), botId);
}

export function getMemoryReplicasRootDir(): string {
  return join(getDataDir(), 'memory-replicas');
}

export function getMemoryReportsDir(): string {
  return join(getDataDir(), 'memory-reports');
}

export function getWorkspaceNotesDir(workspaceId: string): string {
  return join(getWorkspaceDir(workspaceId), 'notes');
}

export function getWorkspacePromptsDir(workspaceId: string): string {
  return join(getWorkspaceDir(workspaceId), 'prompts');
}

export function getWorkspaceClaudeMdPath(workspaceId: string): string {
  return join(getWorkspaceDir(workspaceId), 'CLAUDE.md');
}

export function getWorkspaceWorktreesFilePath(workspaceId: string): string {
  return w5WorktreesImagePath(getWorkspacesRootDir(), workspaceId);
}

export function installDesktopWorktreeRowSource(): () => void {
  return installWorktreeRowSource({
    worktreeListPath: (workspaceId) =>
      getWorkspaceWorktreesFilePath(workspaceId),
  });
}

export function getSidebarItemGroupsFilePath(workspaceId: string): string {
  validateId(workspaceId, 'workspace id');
  return join(
    isBotProjectId(workspaceId)
      ? getAppManagedChatWorkspaceDir(workspaceId)
      : getWorkspaceDir(workspaceId),
    'sidebar-item-groups.json',
  );
}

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

export function getWorkspaceWorkEntriesFilePath(workspaceId: string): string {
  return join(getChatWorkspaceRootDir(workspaceId), 'work-entries.json');
}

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

export function getAutoDeleteAttentionFilePath(): string {
  return join(getDataDir(), 'auto-delete-attention.json');
}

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

export function getWorkspaceChatJournalFilePath(
  workspaceId: string,
  worktreeId: string,
): string {
  const storageKey = worktreeStorageKey(workspaceId, worktreeId);
  return join(getWorkspaceChatJournalsDir(workspaceId), `${storageKey}.jsonl`);
}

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
  validateId(storageKey, 'worktreeId');
  return join(getWorkspaceChatArchivesDir(workspaceId), `${storageKey}.json`);
}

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

export function getWorkspaceHomeDir(workspaceId: string): string {
  return join(getWorkspaceDir(workspaceId), 'home');
}

export function getCoworkWorkspaceRootDir(workspaceId: string): string {
  return coworkWorkspaceRootDirFor(
    workspaceId,
    getWorkspaceExternalPath(workspaceId) ?? undefined,
  );
}

export function coworkWorkspaceRootDirFor(
  workspaceId: string,
  externalPath: string | undefined,
): string {
  return externalPath ?? getWorkspaceHomeDir(workspaceId);
}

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

export function getOrgProjectSetupsDir(): string {
  return join(getDataDir(), 'org-project-setups');
}

export function getProjectSetupsDir(): string {
  return join(getDataDir(), 'project-setups');
}

export function getInstallationGenerationFilePath(): string {
  return join(getDataDir(), 'installation-generation.json');
}

export function getOrgProjectLinksFilePath(): string {
  return join(getDataDir(), 'org-project-links.json');
}

export function getActivityScopeRepairFilePath(): string {
  return join(getDataDir(), 'activity-scope-repair.json');
}

export function getOrgProjectMigrationPassesFilePath(): string {
  return join(getDataDir(), 'org-project-migration-passes.json');
}

export function getPersonalOrganizationUpgradeFilePath(): string {
  return join(getDataDir(), 'personal-organization-upgrade.json');
}

export function getOrganizationCapabilitiesCachePath(): string {
  return join(getDataDir(), 'organization-capabilities', 'cache.json');
}

export function getWorkspaceScriptActionsPath(workspaceId: string): string {
  return join(getWorkspaceDir(workspaceId), 'script-actions.json');
}
export function getScriptAliasesPath(): string {
  return join(getDataDir(), 'script-aliases.json');
}

export function getWorkflowAuditTranscriptsDir(): string {
  return join(getWorkflowAssistantChatsDir(), 'audit-transcripts');
}
