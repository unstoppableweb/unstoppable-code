import type { ScriptInputMap } from '../scripts';
import type { AgentProviderType } from '@canopy/agent-transcript';
import type {
  WorktreeChatBadgeChatRef,
  WorktreeDiscovery,
} from '@canopy/agent-transcript/chat-state/types';
import type { ChatTabPluginSelections } from '@canopy/execution-engine/execution-types';
import type { AppError } from '@canopy/protocol/app-errors';
import type { RemoteControlEntityEnvelope } from '@canopy/protocol/remote-control/shell';
import type { WorkspaceContextState } from '@canopy/protocol/workspace-context';

export interface WorkspaceContextSnapshot extends WorkspaceContextState {
  messageOwner?: string;
  messageOwnerEnrichedFrom?: string;
  identityGeneration?: number;
  guestGeneration?: number;
  accountEpoch?: number;
}

export type WorktreeHealthIssueCode =
  | 'missing-worktree-path'
  | 'missing-git-metadata'
  | 'invalid-git-worktree'
  | 'missing-repository'
  | 'git-error'
  | 'unreadable';

export interface WorktreeHealthRepoIssue {
  repoId: string;
  repoName: string;
  repoPath: string;
  code: WorktreeHealthIssueCode;
  message: string;
  gitError?: string;
}

export interface WorktreeHealthIssue {
  status: 'broken';
  code: WorktreeHealthIssueCode;
  message: string;
  checkedAt: string;
  worktreePath: string;
  gitError?: string;
  repoIssues?: WorktreeHealthRepoIssue[];
  failureReason?: 'source-no-commits';
  sourceRepoId?: string;
}

export interface WorktreeCompatibilitySymlink {
  path: string;
  targetPath: string;
  reason: 'adhoc-multi-repo-transition';
  sourceWorkspaceId: string;
  sourceWorktreeId: string;
  repoId?: string;
  createdAt: string;
}

export interface WorktreeCreationIdentity {
  operationId: string;
  state: 'pending' | 'complete' | 'recovery-required';
  phase: 'reserved' | 'git-setup' | 'source-root-repair' | 'git-ready';
  checkouts: { repositoryPath: string; checkoutPath: string }[];
}

export type WorktreeLabelSource = 'generated' | 'manual';

export interface WorktreeHealthCheckRequest {
  projectId: string;
  worktreeId: string;
}

export interface WorktreeRepoSummary {
  name: string;
  description: string;
}

export interface WorktreeSummaryData {
  title: string;
  description: string;
  highlights: string[];
  repos?: WorktreeRepoSummary[];
  generatedAt: string;
  turnCountAtGeneration: number;
  lastFullRefreshAt: string;
  lastFullRefreshTurnCount: number;
}

export interface WorktreeSummarySnapshot {
  snapshotId: string;
  summary: WorktreeSummaryData;
  provenance?: WorktreeSummaryProvenance;
}

export interface WorktreeSummaryProvenance {
  generationId: string;
  harness: string | null;
  model: string | null;
  thinkingEffort: string | null;
  observedTaskKey: string | null;
  capturedAt: string;
  ledgerPublishable?: boolean;
}

export interface WorktreeSummaryFile {
  version: 2;
  summary: WorktreeSummaryData;
  history: WorktreeSummarySnapshot[];
}

export interface WorktreeChatBadgesSummary {
  version: 1 | 2;
  chatName?: string;
  unreadChats: WorktreeChatBadgeChatRef[];
  approvalChats: WorktreeChatBadgeChatRef[];
  needsHydration: boolean;
  updatedAt: string;
}

export interface WorkspaceSourceWarning {
  code:
    | 'missing-remote'
    | 'duplicate-source-repo'
    | 'duplicate-repo-binding'
    | 'duplicate-single-project'
    | 'local-hook-plugin-selections';
  message: string;
  repoId?: string;
  repoName?: string;
}

export type WorkspaceReferenceRepoWarningCode = 'shadow-sync-failed';

export interface WorkspaceReferenceRepoWarning {
  code: WorkspaceReferenceRepoWarningCode;
  message: string;
  currentBranch?: string;
  defaultBranch?: string;
  dirty?: boolean;
  ahead?: number;
  behind?: number;
}

export interface WorkspaceReferenceRepoStatus {
  referenceRepoPath: string;
  shadowPath?: string;
  healthy: boolean;
  warnings: WorkspaceReferenceRepoWarning[];
  lastCheckedAt: string;
  remoteUrl?: string;
  currentBranch?: string;
  defaultBranch?: string;
  dirty?: boolean;
  ahead?: number;
  behind?: number;
  didAutoPull?: boolean;
}

export interface WorkspaceReferenceRepoStatusEvent {
  workspaceId: string;
  status: WorkspaceReferenceRepoStatus | null;
  didUpdateReferenceRepo?: boolean;
}

export interface WorkspaceRequestReferenceRepoRefreshRequest {
  workspaceId: string;
  force?: boolean;
}

export type WorkspaceApplySourceChangesTarget =
  | {
      mode: 'existing';
      worktreeId: string;
    }
  | {
      mode: 'new';
      existingWorktreeIds: string[];
    };

export interface WorkspaceApplySourceRepoScriptChange {
  repoId: string;
  scripts: ScriptInputMap;
}

export interface WorkspaceApplySourceChangesResponse {
  worktreeId: string;
  branchName: string;
  createdWorktree: boolean;
  localRepoBindingsUpdated: boolean;
  referenceRepoPath?: string;
}

export interface WorkspaceSourceChangesAppliedEvent {
  clientRequestId?: string;
  workspaceId: string;
  worktreeId: string;
  branchName: string;
  createdWorktree: boolean;
}

export interface WorkspaceWorktreeRepairIssue {
  code:
    | 'missing-gitignore'
    | 'invalid-gitignore'
    | 'missing-canopy-json'
    | 'invalid-canopy-json'
    | 'missing-claude-md'
    | 'invalid-agents-md';
  message: string;
  blocking: boolean;
}

export interface WorkspaceInitGitRequest {
  workspaceId: string;
  repoName?: string;
}

export interface WorkspaceAttachOriginRequest {
  workspaceId: string;
  remoteUrl: string;
}

export interface WorkspaceImportFromRepoRequest {
  repoPath: string;
}

export interface WorkspaceRepairWorktreeRequest {
  workspaceId: string;
  worktreeId: string;
  branchName: string;
  existingBranch?: string;
  restoreClaudeMd?: boolean;
  trackedRepoBaseBranches?: Record<string, string>;
}

export interface WorkspaceRepairWorktreeResponse {
  id: string;
  branchName: string;
  createdAt?: string;
  trackedRepoBaseBranches?: Record<string, string>;
}

export interface WorkspaceSettingsDataRequest {
  workspaceId: string;
  worktreeId?: string;
}

export type WorkspaceReadinessIssueCode =
  | 'configure-scripts'
  | 'configure-hooks'
  | 'configure-agent-instructions'
  | 'recovery-required';

export interface WorkspaceReadinessIssue {
  recovery?: {
    workspaceId: string;
    worktreeId?: string;
    operationId?: string;
    phase: string;
    checkoutPath: string;
    repositoryPath: string;
    branchName: string;
  };
  code: WorkspaceReadinessIssueCode;
  title: string;
  message: string;
  repoId?: string;
  repoName: string;
  fixPrompt: string | null;
}

export interface WorkspaceDriftSummary {
  hasDrift: boolean;
  blockingIssueCount: number;
  warningIssueCount: number;
}

export interface WorkspaceClaudeMdRequest {
  workspaceId: string;
}

export interface WorktreeRepoEntryData {
  repoId: string;
  repoName: string;
  repoPath: string;
}

export type WorktreeStatsRequestSource =
  | 'renderer-global-poll'
  | 'renderer-targeted'
  | 'portal-snapshot'
  | 'desktop-session-snapshot'
  | 'runtime-status'
  | 'cli'
  | 'user-explicit';

export interface WorktreeDiscoveryRequest {
  projectId: string;
  worktreeId: string;
  chatId?: string;
  pluginSelections?: ChatTabPluginSelections;
  providerType?: AgentProviderType;
  selectedRepoId?: string;
}

export interface WorktreeDiscoveryEvent {
  projectId: string;
  worktreeId: string;
  chatId?: string;
  discovery: WorktreeDiscovery | null;
}

export type WorktreeSetupStorageFailure =
  | 'overloaded'
  | 'authority-unreachable'
  | 'unreadable';

export interface WorktreeGitFailedEvent {
  projectId: string;
  worktreeId: string;
  error: string;
  recordedError?: AppError;
  healthIssue?: WorktreeHealthIssue;
  failureReason?: 'storage-unavailable' | 'source-no-commits';
  storageFailure?: WorktreeSetupStorageFailure;
  sourceRepoId?: string;
}

export interface WorktreeNeedsRepairEvent {
  projectId: string;
  worktreeId: string;
  branchName: string;
  repairIssues: WorkspaceWorktreeRepairIssue[];
  existingBranch?: string;
  trackedRepoBaseBranches?: Record<string, string>;
  presentation?: 'background';
}

export interface WorktreeBranchChangedEvent {
  projectId: string;
  worktreeId: string;
  branchName: string;
  repoId?: string;
}

export type WorktreesFileChangedEvent =
  | { workspaceId: string }
  | { scope: 'all' };

export interface WorktreeSelection {
  projectId: string;
  worktreeId: string;
}

export interface WorktreeActivityEntitiesRequest {
  projectId: string;
  worktreeId: string;
}

export interface WorktreeActivityEntitiesResponse {
  entities: RemoteControlEntityEnvelope[];
}

export type HookPauseChangeRequest = {
  projectId: string;
  worktreeId: string;
  kind: 'pause' | 'resume';
} & ({ hookKey: string; all?: never } | { all: true; hookKey?: never });

export type HookPauseChangeResponse =
  | { ok: true; pausedHookKeys: string[] }
  | { ok: false; code: 'not_found' | 'invalid_payload'; error: string };
