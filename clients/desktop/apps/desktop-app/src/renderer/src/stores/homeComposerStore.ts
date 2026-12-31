import { isWebCoreScope } from '@/lib/chat-authority';
import { hasExactWorktreeBaseCatalogue } from '@/lib/remote-control/worktree-base-availability';
import { type InlineFailure } from '@/lib/inline-app-error';
import { mentionsUnreadPrompt } from '@/lib/promptMentionExpansion';
import { formatWorktreePrepareFailure } from '@canopy/ui-shared';
import { defaultBaseBranchTarget } from '@canopy/ui-app';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { isOpenCodeModel } from '@canopy/execution-engine/lib/opencode-models';
import { encodeWorktreeBaseBranch } from '@canopy/protocol/remote-control/shell';
import { isCopilotModel } from '@canopy/execution-engine/lib/copilot-models';
import { isCursorModel } from '@canopy/execution-engine/lib/cursor-models';
import { create } from 'zustand';
import type {
  ApprovalMode,
  AttachmentMeta,
  BranchEntry,
  ChatModel,
  CodexSpeed,
  ModelHarness,
  ChatTabPluginSelections,
  FileReference,
  HomeBranchTargetsResponse,
  HomeDiscoveryTarget,
  PluginSelectionTombstones,
  RepoFileIndex,
  SidebarItem,
  ThinkingLevel,
  WorktreeDiscovery,
} from '@canopy/desktop-shared/types';
import {
  COWORK_HOME_WORKTREE_ID,
  DEFAULT_MODEL,
  WORKSPACE_ROOT_REPO_ID,
  clampThinkingLevelForModel,
  getEffectiveSupportedThinkingLevelsForModel,
  getProviderForModel,
  getProviderForChatModel,
  pinInheritingAgentModel,
  getChatHarnessOptions,
  isAgentModel,
  modelConfigForProviderSupportsFastMode,
} from '@canopy/desktop-shared/types';
import { advanceThinkingControlLevel } from '@canopy/ui-shared/lib';
import {
  DEFAULT_CODEX_SPEED,
  codexSpeedFastMode,
  codexSpeedFromFastMode,
  readCodexSpeedRecord,
} from '@canopy/execution-engine/lib/codex-speed';
import { createEmptySelections } from '@/lib/pluginSelections';
import {
  subtractPluginSelections,
  unionPluginSelections,
} from '@/lib/pluginSelectionsBlend';
import {
  chatSurfaceUsesGlobalPluginDefaults,
  hasAnyTombstones,
  splitChosenChatPluginSelections,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { useProjectsStore } from './projectsStore';
import type { TaskReadyPipelineInsertion } from '@/components/worktree/useTaskReadyPipelineLauncher';
import { useWorkspaceContextStore } from './workspaceContextStore';
import {
  resolveFallbackDefaultModel,
  resolveTabDefaults,
  useChatStore,
} from './chatStore';
import { resolveBillingSeed, resolveProviderDefaults } from './chat/defaults';
import { billingSeedFields, isTabAiCreditsRouted } from './chat/tab-utils';
import {
  IDLE_HOME_LINK_TARGET,
  type HomeLinkTargetState,
} from '@/components/home/homeLinkTarget';
import {
  homeLinkChoicesFor,
  withHomeLinkStartPoint,
  type HomeLinkChoices,
  type HomeLinkProjectDecision,
  type HomeLinkStartPoint,
} from '@/components/home/homeLinkChoices';
import { screenCloudAttachmentFiles } from '@/cloud-chats/cloud-chat-attachments';
import { CLOUD_ATTACHMENTS_MAX_PER_MESSAGE } from '@canopy/protocol/cloud-attachments';

export type HomeBranchTarget =
  | { kind: 'new-worktree' }
  | { kind: 'worktree'; worktreeId: string }
  | { kind: 'branch'; branchName: string; isRemote: boolean }
  | {
      kind: 'pr';
      number: number;
      title: string;
      headRefName: string;
      url: string;
    }
  | {
      kind: 'issue';
      providerId: string;
      identifier: string;
      title: string;
      branchName: string;
    };

type HomeBaseBranch = Extract<HomeBranchTarget, { kind: 'branch' }>;

export type HomeNewWorktreeBaseTarget =
  | Extract<HomeBranchTarget, { kind: 'worktree' | 'pr' }>
  | (HomeBaseBranch & { ref?: string });

const LOCAL_BRANCH_REF_PREFIX = 'refs/heads/';
const ORIGIN_BRANCH_REF_PREFIX = 'refs/remotes/origin/';

function worktreeBaseRef(target: HomeBaseBranch): string {
  const prefix = target.isRemote
    ? ORIGIN_BRANCH_REF_PREFIX
    : LOCAL_BRANCH_REF_PREFIX;
  return `${prefix}${target.branchName}`;
}

function encodeExactWorktreeBase(ref: string): string {
  const isRemote = ref.startsWith(ORIGIN_BRANCH_REF_PREFIX);
  const prefix = isRemote ? ORIGIN_BRANCH_REF_PREFIX : LOCAL_BRANCH_REF_PREFIX;
  return encodeWorktreeBaseBranch({
    branchName: ref.slice(prefix.length),
    isRemote,
  });
}

function captureWorktreeBaseTarget(
  target: HomeNewWorktreeBaseTarget,
  response: HomeBranchTargetsResponse | null,
): HomeNewWorktreeBaseTarget {
  if (
    target.kind !== 'branch' ||
    target.ref ||
    !hasExactWorktreeBaseCatalogue(response)
  )
    return target;
  return { ...target, ref: worktreeBaseRef(target) };
}

export function homeNewWorktreeBaseTargetsEqual(
  first: HomeNewWorktreeBaseTarget,
  second: HomeNewWorktreeBaseTarget,
): boolean {
  if (
    first.kind === 'branch' &&
    second.kind === 'branch' &&
    (first.ref || second.ref)
  )
    return first.ref === second.ref;
  return homeBranchTargetsEqual(first, second);
}

type HomeBranchTargetsStatus = 'idle' | 'loading' | 'ready' | 'error';

export function homeWorktreeBaseMissing(
  target: HomeNewWorktreeBaseTarget | null,
  response: HomeBranchTargetsResponse | null,
  status: HomeBranchTargetsStatus,
): boolean {
  if (
    status === 'idle' ||
    target?.kind !== 'branch' ||
    !target.ref ||
    !response?.supported ||
    !hasExactWorktreeBaseCatalogue(response)
  )
    return false;
  const isRemote = target.ref.startsWith(ORIGIN_BRANCH_REF_PREFIX);
  const prefix = isRemote ? ORIGIN_BRANCH_REF_PREFIX : LOCAL_BRANCH_REF_PREFIX;
  return !response.branches.some(
    (branch) =>
      (isRemote ? branch.hasRemoteRef : branch.hasLocalRef) &&
      `${prefix}${branch.name}` === target.ref,
  );
}

export const MISSING_HOME_WORKTREE_BASE_MESSAGE =
  'The selected base branch is no longer available. Choose another base.';

export type HomeComposerMode = 'chat' | 'pipeline';

export type HomeBotTargetChoice = 'bot' | 'project';

function isSameBranchTarget(a: HomeBranchTarget, b: HomeBranchTarget): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export interface HomeSelectedWorkflow extends TaskReadyPipelineInsertion {
  readonly name: string;
  readonly targetKey: string;
}

export function homeLaunchTargetKey(
  state: Pick<
    HomeComposerData,
    'workspaceId' | 'branchTarget' | 'newWorktreeBaseTarget'
  >,
): string {
  return JSON.stringify([
    state.workspaceId,
    state.branchTarget,
    state.newWorktreeBaseTarget,
  ]);
}

export type HomeDiscoveryProviderType =
  | 'claude'
  | 'codex'
  | 'cursor'
  | 'copilot'
  | 'antigravity'
  | 'opencode'
  | undefined;

export const HOME_DRAFT_WORKTREE_ID = 'home-draft';

export const NEW_WORKTREE_TARGET: HomeBranchTarget = { kind: 'new-worktree' };

const FALLBACK_BRANCH_TARGETS: HomeBranchTargetsResponse = {
  supported: false,
  branches: [],
  defaultBranch: null,
};

export function pluginSelectionsSignature(
  selections: ChatTabPluginSelections | null | undefined,
): string {
  return selections ? JSON.stringify(selections) : 'null';
}

const FALLBACK_THINKING_LEVEL: ThinkingLevel = 'high';

const GITHUB_CONNECT_RESUME_MAX_AGE_MS = 15_000;

export function isGitHubConnectResumeFresh(
  pending: { requestedAt: number },
  now: number = Date.now(),
): boolean {
  return now - pending.requestedAt < GITHUB_CONNECT_RESUME_MAX_AGE_MS;
}

export function resolveHomeEffectiveDefaults(workspaceId: string | null): {
  model: ChatModel;
  thinkingLevel: ThinkingLevel;
} {
  const resolved = workspaceId
    ? resolveTabDefaults(workspaceId, useChatStore.getState().modelDefaults)
    : {};
  return {
    model: resolved.model ?? resolveFallbackDefaultModel() ?? DEFAULT_MODEL,
    thinkingLevel: resolved.thinkingLevel ?? FALLBACK_THINKING_LEVEL,
  };
}

export function resolveHomeDiscoveryTarget(
  branchTarget: HomeBranchTarget,
  isCoworkWorkspace: boolean,
  selectedRepoId?: string,
): HomeDiscoveryTarget {
  if (isCoworkWorkspace) {
    return { kind: 'cowork' };
  }
  if (branchTarget.kind === 'worktree') {
    return {
      kind: 'worktree',
      worktreeId: branchTarget.worktreeId,
      ...(selectedRepoId ? { repoId: selectedRepoId } : {}),
    };
  }
  return {
    kind: 'baseline',
    ...(selectedRepoId ? { repoId: selectedRepoId } : {}),
  };
}

export function resolveHomeAttachmentWorktreeId(
  isCoworkWorkspace: boolean,
  branchTarget: HomeBranchTarget,
): string {
  if (isCoworkWorkspace) {
    return COWORK_HOME_WORKTREE_ID;
  }
  return branchTarget.kind === 'worktree'
    ? branchTarget.worktreeId
    : HOME_DRAFT_WORKTREE_ID;
}

export interface HomeAttachmentTarget {
  projectId: string;
  worktreeId: string;
}

export interface HomeAttachmentImportToken {
  id: number;
  draftGeneration: number;
}

export function isHomeAttachmentTargetCurrent(
  target: HomeAttachmentTarget,
  currentWorkspaceId: string | null,
  currentBranchTarget: HomeBranchTarget,
  currentIsCoworkWorkspace: boolean,
): boolean {
  return (
    currentWorkspaceId === target.projectId &&
    resolveHomeAttachmentWorktreeId(
      currentIsCoworkWorkspace,
      currentBranchTarget,
    ) === target.worktreeId
  );
}

export function isHomeAttachmentImportCurrent(
  target: HomeAttachmentTarget,
  importDraftGeneration: number,
  currentWorkspaceId: string | null,
  currentBranchTarget: HomeBranchTarget,
  currentIsCoworkWorkspace: boolean,
  currentDraftGeneration: number,
): boolean {
  return (
    importDraftGeneration === currentDraftGeneration &&
    isHomeAttachmentTargetCurrent(
      target,
      currentWorkspaceId,
      currentBranchTarget,
      currentIsCoworkWorkspace,
    )
  );
}

function homeDraftAcceptsPluginSelections(
  workspaceId: string | null,
  model: ChatModel | undefined,
): boolean {
  return resolveHomeEffectiveProviderType(workspaceId, model) !== undefined;
}

export function resolveHomeDiscoveryProviderType(
  model: ChatModel | undefined,
): HomeDiscoveryProviderType {
  if (isOpenCodeModel(model)) return 'opencode';
  if (isCopilotModel(model)) return 'copilot';
  if (isCursorModel(model)) return 'cursor';
  if (model === undefined) {
    return 'claude';
  }
  const provider = getProviderForModel(model);
  return provider === 'codex' ||
    provider === 'cursor' ||
    provider === 'copilot' ||
    provider === 'opencode'
    ? provider
    : 'claude';
}

export function resolveHomeEffectiveProviderType(
  workspaceId: string | null,
  model: ChatModel | undefined,
  executionHarness?: ModelHarness,
): HomeDiscoveryProviderType {
  const effectiveModel =
    model ?? resolveHomeEffectiveDefaults(workspaceId).model;
  if (
    (executionHarness === 'claude' || executionHarness === 'codex') &&
    getChatHarnessOptions(effectiveModel).includes(executionHarness)
  )
    return executionHarness;
  return resolveHomeDiscoveryProviderType(effectiveModel);
}

export function resolveHomeAiCreditsRouted(
  workspaceId: string | null,
  model: ChatModel,
): boolean {
  return isTabAiCreditsRouted({
    ...billingSeedFields(
      resolveBillingSeed(
        useChatStore.getState().modelDefaults,
        workspaceId ?? undefined,
      ),
    ),
    model,
  });
}

export function resolveHomeSupportedThinkingLevels(
  workspaceId: string | null,
  model: ChatModel | undefined,
  executionHarness?: ModelHarness,
): readonly ThinkingLevel[] {
  const effectiveModel =
    model ?? resolveHomeEffectiveDefaults(workspaceId).model;
  return getEffectiveSupportedThinkingLevelsForModel(
    effectiveModel,
    resolveHomeAiCreditsRouted(workspaceId, effectiveModel),
    getProviderForChatModel(effectiveModel, executionHarness) ?? 'claude',
    executionHarness,
  );
}

export function resolveHomeEffectiveModelSettings(
  workspaceId: string | null,
  model: ChatModel | undefined,
  thinkingLevel: ThinkingLevel | undefined,
  executionHarness?: ModelHarness,
): {
  model: ChatModel;
  thinkingLevel: ThinkingLevel;
  supportedThinkingLevels: readonly ThinkingLevel[];
} {
  const defaults = resolveHomeEffectiveDefaults(workspaceId);
  const effectiveModel = pinInheritingAgentModel(
    model ?? defaults.model,
    defaults.model,
  );
  const provider =
    executionHarness ?? getProviderForChatModel(effectiveModel) ?? 'claude';
  const supportedThinkingLevels = resolveHomeSupportedThinkingLevels(
    workspaceId,
    effectiveModel,
    executionHarness,
  );
  return {
    model: effectiveModel,
    thinkingLevel: clampThinkingLevelForModel(
      thinkingLevel ?? defaults.thinkingLevel,
      effectiveModel,
      provider,
      false,
      supportedThinkingLevels,
    ),
    supportedThinkingLevels,
  };
}

export function resolveHomeSpeed(
  model: ChatModel,
  staged: { speed?: CodexSpeed; fastMode?: boolean },
  executionHarness?: ModelHarness,
): CodexSpeed | undefined {
  const provider = getProviderForChatModel(model, executionHarness);
  if (!provider || !modelConfigForProviderSupportsFastMode(provider))
    return undefined;
  return (
    readCodexSpeedRecord({ speed: staged.speed, fastMode: staged.fastMode }) ??
    readCodexSpeedRecord(
      useChatStore.getState().modelDefaults?.modelConfigDefaultsByProvider?.[
        provider
      ],
    ) ??
    DEFAULT_CODEX_SPEED
  );
}

export function homeBranchTargetsEqual(
  a: HomeBranchTarget,
  b: HomeBranchTarget,
): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'worktree' && b.kind === 'worktree') {
    return a.worktreeId === b.worktreeId;
  }
  if (a.kind === 'branch' && b.kind === 'branch') {
    return a.branchName === b.branchName && a.isRemote === b.isRemote;
  }
  if (a.kind === 'pr' && b.kind === 'pr') {
    return a.number === b.number;
  }
  if (a.kind === 'issue' && b.kind === 'issue') {
    return a.providerId === b.providerId && a.identifier === b.identifier;
  }
  return true;
}

export function createOptionsForBranchTarget(
  target: HomeBranchTarget,
  branches: readonly BranchEntry[],
): { existingBranch?: string; branchName?: string } | undefined {
  switch (target.kind) {
    case 'new-worktree':
    case 'worktree':
      return undefined;
    case 'branch':
      return { existingBranch: target.branchName };
    case 'pr':
      return { existingBranch: target.headRefName };
    case 'issue': {
      const branchExists = branches.some(
        (branch) => branch.name === target.branchName,
      );
      return branchExists
        ? { existingBranch: target.branchName }
        : { branchName: target.branchName };
    }
  }
}

export function createOptionsForNewWorktreeBaseTarget(
  target: HomeNewWorktreeBaseTarget | null,
): { baseWorktreeId?: string; baseBranch?: string } | undefined {
  if (!target) return undefined;
  if (target.kind === 'worktree') {
    return { baseWorktreeId: target.worktreeId };
  }
  return {
    baseBranch:
      target.kind === 'pr'
        ? target.headRefName
        : target.ref
          ? encodeExactWorktreeBase(target.ref)
          : target.isRemote
            ? `origin/${target.branchName}`
            : target.branchName,
  };
}

export function defaultNewWorktreeBaseTarget(
  response: HomeBranchTargetsResponse,
): HomeNewWorktreeBaseTarget | null {
  const base = defaultBaseBranchTarget(response);
  if (!base) return null;
  const target: HomeBaseBranch = {
    kind: 'branch',
    branchName: base.branchName,
    isRemote: base.isRemote,
  };
  return base.observed ? captureWorktreeBaseTarget(target, response) : target;
}

export function homeSendUsesSourceHead({
  projectType,
  branchTarget,
  newWorktreeBaseTarget,
  branches,
  defaultBranch,
}: {
  projectType: SidebarItem['type'] | undefined;
  branchTarget: HomeBranchTarget;
  newWorktreeBaseTarget: HomeNewWorktreeBaseTarget | null;
  branches: readonly BranchEntry[];
  defaultBranch: string | null | undefined;
}): boolean {
  if (projectType !== 'single-repo') return false;
  if (branchTarget.kind === 'new-worktree')
    return newWorktreeBaseTarget === null;
  if (branchTarget.kind !== 'issue' || defaultBranch) return false;
  return (
    createOptionsForBranchTarget(branchTarget, branches)?.branchName !==
    undefined
  );
}

const sourceNoCommitsFailures = new WeakSet<InlineFailure>();

export function sourceNoCommitsSendFailure(
  sourceName: string | undefined,
): InlineFailure {
  const failure: InlineFailure = {
    error: formatWorktreePrepareFailure({
      reason: 'source-no-commits',
      ...(sourceName ? { sourceName } : {}),
      hasDetails: false,
    }),
  };
  sourceNoCommitsFailures.add(failure);
  return failure;
}

const promptMentionFailures = new WeakMap<
  InlineFailure,
  { absolutePath: string | undefined }
>();

export function promptMentionSendFailure(
  error: string,
  absolutePath: string | undefined,
): InlineFailure {
  const failure: InlineFailure = { error };
  promptMentionFailures.set(failure, { absolutePath });
  return failure;
}

function clearedPromptMentionFailure(
  sendError: InlineFailure | null,
  fileReferences: readonly FileReference[],
): { sendError?: null; sendErrorRetryable?: false } {
  const failed = sendError ? promptMentionFailures.get(sendError) : undefined;
  return failed && !mentionsUnreadPrompt(fileReferences, failed.absolutePath)
    ? { sendError: null, sendErrorRetryable: false }
    : {};
}

function isCoworkWorkspaceId(workspaceId: string): boolean {
  const project = useProjectsStore
    .getState()
    .projects.find((candidate) => candidate.id === workspaceId);
  return project?.type === 'cowork';
}

export function isHomeSendEnabled(
  mode: HomeComposerMode,
  text: string,
  attachments: readonly AttachmentMeta[],
): boolean {
  const hasText = text.trim().length > 0;
  if (mode === 'pipeline') {
    return hasText || attachments.length > 0;
  }
  return true;
}

export interface HomeCloudFile {
  readonly id: string;
  readonly file: File;
}

export interface HomeCloudDestination {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface HomeOutboxEntry {
  readonly id: string;
  readonly userMessageId: string;
  readonly workspaceId: string;
  readonly destination: HomeCloudDestination;
  readonly text: string;
  readonly fileReferences: readonly FileReference[];
  readonly cloudFileNames: readonly string[];
}

export type HomeOutboxCardState =
  | 'sending'
  | 'checking'
  | 'missing'
  | 'returned'
  | 'restored'
  | 'sent';

export interface HomeOutboxCard {
  readonly entry: HomeOutboxEntry;
  readonly state: HomeOutboxCardState;
  readonly taskGone?: boolean;
}

export interface HomeKeptDraft {
  readonly id: string;
  readonly workspaceId: string | null;
  readonly mode: HomeComposerMode;
  readonly text: string;
  readonly fileReferences: readonly FileReference[];
  readonly attachments: readonly AttachmentMeta[];
  readonly cloudFileNames: readonly string[];
  readonly scheduledSendDraft?: { readonly runAt: string };
}

export interface HomeRestoreNotice {
  readonly fileNames: readonly string[];
}

interface HomeComposerData {
  workspaceId: string | null;
  branchTarget: HomeBranchTarget;
  newWorktreeBaseTarget: HomeNewWorktreeBaseTarget | null;
  selectedRepoId: string | undefined;
  mode: HomeComposerMode;
  model: ChatModel | undefined;
  modelSelectionMode: 'auto' | undefined;
  executionHarness: ModelHarness | undefined;
  thinkingLevel: ThinkingLevel | undefined;
  speed: CodexSpeed | undefined;
  fastMode: boolean | undefined;
  planMode: boolean;
  approvalMode: ApprovalMode | undefined;
  pluginSelections: ChatTabPluginSelections | null;
  manualPluginSelections: ChatTabPluginSelections;
  pluginSelectionsEdited: boolean;
  attachments: AttachmentMeta[];
  attachmentImportTargets: Readonly<Record<string, HomeAttachmentTarget>>;
  cloudFiles: HomeCloudFile[];
  restoreNotice: HomeRestoreNotice | null;
  outboxCards: readonly HomeOutboxCard[];
  keptDrafts: readonly HomeKeptDraft[];
  sendAgainMayDuplicate: boolean;
  sendAgainMayDuplicateChats: readonly string[];
  text: string;
  fileReferences: FileReference[];
  pendingAttachmentImportIds: number[];
  draftGeneration: number;
  isSending: boolean;
  sendError: InlineFailure | null;
  sendErrorRetryable: boolean;
  sendErrorChooseModel: {
    failureId: string;
    message: string;
    focus: boolean;
  } | null;
  sendErrorMissingFolder: HomeMissingFolderRecovery | null;
  sendErrorLink: HomeLinkSendFailure | null;
  branchTargets: HomeBranchTargetsResponse | null;
  branchTargetsStatus: HomeBranchTargetsStatus;
  discovery: WorktreeDiscovery | null;
  discoveryLoading: boolean;
  fileIndex: RepoFileIndex[] | null;
  fileIndexLoading: boolean;
  scheduledSendDraft: { runAt: string } | null;
  pendingCreateFromReference: string | null;
  pendingBranchPickerRequest: { tab: 'issues'; nonce: number } | null;
  pendingGitHubConnectResume: { nonce: number; requestedAt: number } | null;
  branchPickerRevealed: boolean;
  pendingTaskPlanPreset: {
    pipelineId: string;
    inputs: Record<string, string>;
  } | null;
  selectedWorkflow: HomeSelectedWorkflow | null;
  workspaceSelectionExplicit: boolean;
  botTargetChoice: HomeBotTargetChoice | null;
  workspaceSelectionGeneration: number;
  seedFallback: HomeSeedFallbackRecord | null;
  linkTarget: HomeLinkTargetState;
  dismissedLinkKeys: string[];
  chosenLinkKey: string | null;
  linkChoices: HomeLinkChoices | null;
  linkDraftRevision: number;
  linkContextSwitchPending: boolean;
  linkRetryGeneration: number;
  pickedIssue: HomePickedIssue | null;
}

export interface HomePickedIssue {
  providerId: string;
  identifier: string;
  url: string;
  attachmentPaths?: readonly string[];
}

export function pickedIssueInDraft({
  pickedIssue,
  branchTarget,
  attachments,
}: Pick<
  HomeComposerData,
  'pickedIssue' | 'branchTarget' | 'attachments'
>): HomePickedIssue | null {
  if (pickedIssue === null) return null;
  const isTarget =
    branchTarget.kind === 'issue' &&
    branchTarget.providerId === pickedIssue.providerId &&
    branchTarget.identifier === pickedIssue.identifier;
  const isAttached = attachments.some((attachment) =>
    pickedIssue.attachmentPaths?.includes(attachment.absolutePath),
  );
  return isTarget || isAttached ? pickedIssue : null;
}

export interface HomeLinkSendFailure {
  failure: InlineFailure;
  linkKey?: string;
  connectTracker?: string;
  needsGitHub?: boolean;
  untilResolved?: boolean;
}

type HomeLinkSendErrorState = Pick<
  HomeComposerData,
  'sendError' | 'sendErrorLink'
>;

export function currentLinkSendFailure({
  sendError,
  sendErrorLink,
}: HomeLinkSendErrorState): HomeLinkSendFailure | null {
  return sendErrorLink?.failure === sendError ? sendErrorLink : null;
}

function withoutLinkSendError(
  state: HomeLinkSendErrorState,
  isOver: (failure: HomeLinkSendFailure) => boolean = () => true,
): Partial<HomeComposerData> {
  const failure = currentLinkSendFailure(state);
  return failure && isOver(failure)
    ? { sendError: null, sendErrorRetryable: false, sendErrorLink: null }
    : {};
}

const MISSING_FOLDER_HINT = 'It may have been moved or renamed.';

export interface HomeMissingFolderRecovery {
  projectId: string;
  folderName: string;
  failure: InlineFailure;
}

export function missingFolderSendError(missing: {
  projectId: string;
  folderName: string;
  message: string;
}): {
  sendError: InlineFailure;
  sendErrorRetryable: false;
  sendErrorChooseModel: null;
  sendErrorMissingFolder: HomeMissingFolderRecovery;
} {
  const failure: InlineFailure = {
    error: `${missing.message} ${MISSING_FOLDER_HINT}`,
  };
  return {
    sendError: failure,
    sendErrorRetryable: false,
    sendErrorChooseModel: null,
    sendErrorMissingFolder: {
      projectId: missing.projectId,
      folderName: missing.folderName,
      failure,
    },
  };
}

export function currentMissingFolderRecovery(state: {
  sendError: InlineFailure | null;
  sendErrorMissingFolder: HomeMissingFolderRecovery | null;
}): HomeMissingFolderRecovery | null {
  const recovery = state.sendErrorMissingFolder;
  return recovery && recovery.failure === state.sendError ? recovery : null;
}

export interface HomeSeedFallbackRecord {
  readonly unavailableWorkspaceId: string;
  readonly seededWorkspaceId: string;
}

function createInitialData(): HomeComposerData {
  return {
    workspaceId: null,
    branchTarget: NEW_WORKTREE_TARGET,
    newWorktreeBaseTarget: null,
    selectedRepoId: undefined,
    mode: 'chat',
    model: undefined,
    modelSelectionMode: undefined,
    executionHarness: undefined,
    thinkingLevel: undefined,
    speed: undefined,
    fastMode: undefined,
    planMode: false,
    approvalMode: undefined,
    pluginSelections: null,
    manualPluginSelections: createEmptySelections(),
    pluginSelectionsEdited: false,
    attachments: [],
    attachmentImportTargets: {},
    cloudFiles: [],
    restoreNotice: null,
    outboxCards: [],
    keptDrafts: [],
    sendAgainMayDuplicate: false,
    sendAgainMayDuplicateChats: [],
    text: '',
    fileReferences: [],
    pendingAttachmentImportIds: [],
    draftGeneration: 0,
    isSending: false,
    sendError: null,
    sendErrorRetryable: false,
    sendErrorChooseModel: null,
    sendErrorMissingFolder: null,
    sendErrorLink: null,
    branchTargets: null,
    branchTargetsStatus: 'idle',
    discovery: null,
    discoveryLoading: false,
    fileIndex: null,
    fileIndexLoading: false,
    scheduledSendDraft: null,
    pendingCreateFromReference: null,
    pendingBranchPickerRequest: null,
    pendingGitHubConnectResume: null,
    branchPickerRevealed: false,
    pendingTaskPlanPreset: null,
    selectedWorkflow: null,
    workspaceSelectionExplicit: false,
    botTargetChoice: null,
    workspaceSelectionGeneration: 0,
    seedFallback: null,
    linkTarget: IDLE_HOME_LINK_TARGET,
    dismissedLinkKeys: [],
    chosenLinkKey: null,
    linkChoices: null,
    linkDraftRevision: 0,
    linkContextSwitchPending: false,
    linkRetryGeneration: 0,
    pickedIssue: null,
  };
}

function currentWorkspaceDefaultPluginSelections(
  workspaceId: string | null,
): ChatTabPluginSelections {
  if (!workspaceId) return createEmptySelections();
  const project = useProjectsStore
    .getState()
    .projects.find((candidate) => candidate.id === workspaceId);
  return project?.defaultPluginSelections ?? createEmptySelections();
}

export interface HomeDraftChatPluginSelections {
  pluginSelections: ChatTabPluginSelections;
  disabledGlobalPluginSelections?: PluginSelectionTombstones;
}

export function splitHomeDraftPluginSelections(
  draft: ChatTabPluginSelections,
  workspaceDefaults: ChatTabPluginSelections | undefined,
): HomeDraftChatPluginSelections {
  if (!workspaceDefaults) return { pluginSelections: draft };
  const { localSelections, tombstones } = splitChosenChatPluginSelections({
    chosen: draft,
    projectDefaults: workspaceDefaults,
  });
  const ownAuthPreferences = subtractPluginSelections(
    draft,
    workspaceDefaults,
  ).mcpHttpAuthPreferences;
  const pluginSelections: ChatTabPluginSelections = {
    collectionIds: localSelections.collectionIds,
    skillRefs: localSelections.skillRefs,
    pluginRefs: localSelections.pluginRefs,
    mcpServerRefs: localSelections.mcpServerRefs ?? [],
    ...(ownAuthPreferences
      ? { mcpHttpAuthPreferences: ownAuthPreferences }
      : {}),
  };
  return {
    pluginSelections,
    ...(hasAnyTombstones(tombstones)
      ? { disabledGlobalPluginSelections: tombstones }
      : {}),
  };
}

export function homeDraftChatPluginSelections(
  draft: ChatTabPluginSelections | null,
  workspaceId: string,
): HomeDraftChatPluginSelections | null {
  if (draft === null) return null;
  if (!chatSurfaceUsesGlobalPluginDefaults(workspaceId)) {
    return { pluginSelections: draft };
  }
  return splitHomeDraftPluginSelections(
    draft,
    currentWorkspaceDefaultPluginSelections(workspaceId),
  );
}

export interface HomeComposerState extends HomeComposerData {
  selectWorkspace: (
    workspaceId: string | null,
    options?: {
      explicit?: boolean;
      preserveDraft?: boolean;
      keepBotTarget?: boolean;
    },
  ) => void;
  setBotTargetChoice: (choice: HomeBotTargetChoice) => void;
  markWorkspaceSelectionInherited: () => void;
  markWorkspaceSelectionExplicit: () => void;
  setSeedFallback: (record: HomeSeedFallbackRecord | null) => void;
  advanceWorkspaceSelectionGeneration: () => void;
  setLinkTarget: (linkTarget: HomeLinkTargetState) => void;
  dismissLinkReferences: (keys: readonly string[]) => void;
  setDismissedLinkKeys: (keys: string[]) => void;
  chooseLinkReference: (key: string | null) => void;
  chooseLinkStartPoint: (
    startPoint: HomeLinkStartPoint,
    referenceKey: string,
  ) => void;
  decideLinkProject: (
    decision: HomeLinkProjectDecision,
    referenceKey: string,
  ) => void;
  setLinkSendError: (
    error: string,
    options?: Omit<HomeLinkSendFailure, 'failure' | 'linkKey'> & {
      retryable?: boolean;
    },
  ) => void;
  clearLinkSendError: (
    isOver?: (failure: HomeLinkSendFailure) => boolean,
  ) => void;
  retryLinkTarget: () => void;
  setPickedIssue: (issue: HomePickedIssue | null) => void;
  setBranchTarget: (target: HomeBranchTarget) => void;
  setNewWorktreeBaseTarget: (target: HomeNewWorktreeBaseTarget) => void;
  setSelectedRepoId: (selectedRepoId: string | undefined) => void;
  setMode: (mode: HomeComposerMode) => void;
  setModel: (
    model: ChatModel | undefined,
    billingFramework?: 'subscription' | 'ai-credits',
    executionHarness?: ModelHarness,
  ) => void;
  setModelSelectionMode: (mode: 'auto' | 'manual') => void;
  setExecutionHarness: (harness: ModelHarness) => void;
  setThinkingLevel: (level: ThinkingLevel) => void;
  setSpeed: (speed: CodexSpeed) => void;
  setFastMode: (enabled: boolean) => void;
  cycleThinkingLevel: () => void;
  togglePlanMode: () => void;
  setApprovalMode: (mode: ApprovalMode | undefined) => void;
  setPluginSelections: (selections: ChatTabPluginSelections) => void;
  syncWorkspaceDefaultPluginSelections: () => void;
  addAttachments: (
    attachments: AttachmentMeta[],
    importTarget?: HomeAttachmentTarget,
  ) => void;
  removeAttachment: (absolutePath: string) => void;
  addCloudFiles: (files: readonly File[]) => string[];
  removeCloudFile: (id: string) => void;
  setText: (text: string) => void;
  setDraft: (draft: {
    text: string;
    fileReferences: readonly FileReference[];
  }) => void;
  clearSubmittedDraft: () => void;
  setFileReferences: (fileReferences: FileReference[]) => void;
  beginAttachmentImport: () => HomeAttachmentImportToken;
  finishAttachmentImport: (token: HomeAttachmentImportToken) => void;
  setScheduledSendDraft: (draft: { runAt: string } | null) => void;
  setPendingCreateFromReference: (reference: string | null) => void;
  requestBranchPickerTab: (tab: 'issues') => void;
  setBranchPickerRevealed: (revealed: boolean) => void;
  consumeBranchPickerRequest: () => void;
  requestGitHubConnectResume: () => void;
  consumeGitHubConnectResume: (now?: number) => boolean;
  stageTaskPlanPreset: (
    preset: { pipelineId: string; inputs: Record<string, string> } | null,
  ) => void;
  attachWorkflow: (workflow: HomeSelectedWorkflow) => void;
  detachWorkflow: () => void;
  setSendError: (error: string | InlineFailure | null) => void;
  loadBranchTargets: () => Promise<void>;
  retryBranchTargets: () => void;
  loadDiscovery: (force?: boolean) => Promise<void>;
  loadFileIndex: (force?: boolean) => Promise<void>;
  reset: () => void;
  restoreDraft: (restored: {
    workspaceId: string | null;
    mode: HomeComposerMode;
    text: string;
    fileReferences: readonly FileReference[];
    attachments: readonly AttachmentMeta[];
    notice: HomeRestoreNotice | null;
    scheduledSendDraft?: { readonly runAt: string };
  }) => void;
  setRestoreNotice: (notice: HomeRestoreNotice | null) => void;
  setOutboxCard: (card: HomeOutboxCard) => void;
  removeOutboxCard: (entryId: string) => void;
}

let nextHomeAttachmentImportId = 1;
let branchTargetsRequest = 0;

export const useHomeComposerStore = create<HomeComposerState>((set, get) => ({
  ...createInitialData(),

  selectWorkspace: (workspaceId, options): void => {
    if (get().selectedWorkflow !== null && workspaceId !== get().workspaceId)
      get().detachWorkflow();
    const workspacePluginSelections = workspaceId
      ? unionPluginSelections(
          currentWorkspaceDefaultPluginSelections(workspaceId),
          get().manualPluginSelections,
        )
      : null;

    set({
      workspaceId,
      workspaceSelectionExplicit: options?.explicit === true,
      ...(options?.keepBotTarget === true
        ? {}
        : { botTargetChoice: 'project' as const }),
      workspaceSelectionGeneration: get().workspaceSelectionGeneration + 1,
      seedFallback: null,
      pickedIssue: null,
      executionHarness: undefined,
      branchTarget: NEW_WORKTREE_TARGET,
      newWorktreeBaseTarget: null,
      branchPickerRevealed: false,
      pluginSelectionsEdited: false,
      selectedRepoId: undefined,
      pluginSelections: workspacePluginSelections,
      attachments: [],
      attachmentImportTargets: {},
      cloudFiles:
        workspaceId !== null && isWebCoreScope(workspaceId)
          ? get().cloudFiles
          : [],
      branchTargets: null,
      branchTargetsStatus: 'idle',
      discovery: null,
      discoveryLoading: false,
      fileIndex: null,
      fileIndexLoading: false,
      sendError: null,
      sendErrorRetryable: false,
      sendErrorChooseModel: null,
      sendErrorMissingFolder: null,
      pendingGitHubConnectResume: null,
      scheduledSendDraft: null,
      pendingAttachmentImportIds: [],
      draftGeneration: get().draftGeneration + 1,
      ...(options?.preserveDraft
        ? {
            attachments: get().attachments,
            scheduledSendDraft: get().scheduledSendDraft,
          }
        : {}),
    });

    if (workspaceId) {
      void get().loadBranchTargets();
    }
  },

  setBotTargetChoice: (choice): void => {
    if (get().botTargetChoice === choice) return;
    set({
      botTargetChoice: choice,
      sendError: null,
      sendErrorRetryable: false,
    });
  },

  markWorkspaceSelectionInherited: (): void => {
    set({ workspaceSelectionExplicit: false });
  },

  markWorkspaceSelectionExplicit: (): void => {
    set((state) => ({
      workspaceSelectionExplicit: true,
      botTargetChoice: 'project',
      workspaceSelectionGeneration: state.workspaceSelectionGeneration + 1,
      seedFallback: null,
    }));
  },

  setSeedFallback: (record): void => {
    const current = get().seedFallback;
    if (
      current === record ||
      (current !== null &&
        record !== null &&
        current.unavailableWorkspaceId === record.unavailableWorkspaceId &&
        current.seededWorkspaceId === record.seededWorkspaceId)
    )
      return;
    set({ seedFallback: record });
  },

  advanceWorkspaceSelectionGeneration: (): void => {
    set((state) => ({
      workspaceSelectionGeneration: state.workspaceSelectionGeneration + 1,
    }));
  },

  setLinkTarget: (linkTarget): void => {
    set((state) => ({
      linkTarget,
      ...(linkTarget.status === 'resolving' || linkTarget.status === 'blocked'
        ? {}
        : withoutLinkSendError(
            state,
            ({ untilResolved }) => untilResolved === true,
          )),
    }));
  },

  dismissLinkReferences: (keys): void => {
    set((state) => ({
      dismissedLinkKeys: Array.from(
        new Set([...state.dismissedLinkKeys, ...keys]),
      ),
      chosenLinkKey: null,
      linkChoices: null,
      linkTarget: IDLE_HOME_LINK_TARGET,
      ...withoutLinkSendError(state),
    }));
  },

  setDismissedLinkKeys: (keys): void => {
    set({ dismissedLinkKeys: keys });
  },

  chooseLinkReference: (key): void => {
    set({
      chosenLinkKey: key,
      linkChoices: null,
    });
  },

  chooseLinkStartPoint: (startPoint, referenceKey): void => {
    set((state) => ({
      linkChoices: withHomeLinkStartPoint(
        homeLinkChoicesFor(state.linkChoices, referenceKey),
        startPoint,
      ),
      linkRetryGeneration: state.linkRetryGeneration + 1,
      ...withoutLinkSendError(state),
    }));
  },

  decideLinkProject: (project, referenceKey): void => {
    set((state) => ({
      linkChoices: {
        ...homeLinkChoicesFor(state.linkChoices, referenceKey),
        project,
      },
      linkRetryGeneration: state.linkRetryGeneration + 1,
      ...withoutLinkSendError(state),
    }));
  },

  setLinkSendError: (error, { retryable = false, ...cause } = {}): void => {
    const failure: InlineFailure = { error };
    const { linkTarget } = get();
    set({
      sendError: failure,
      sendErrorRetryable: retryable,
      sendErrorMissingFolder: null,
      sendErrorLink: {
        ...cause,
        ...(linkTarget.status === 'idle' ? {} : { linkKey: linkTarget.key }),
        failure,
      },
    });
  },

  clearLinkSendError: (isOver): void => {
    const cleared = withoutLinkSendError(get(), isOver);
    if (cleared.sendErrorLink === null) set(cleared);
  },

  retryLinkTarget: (): void => {
    set((state) => ({ linkRetryGeneration: state.linkRetryGeneration + 1 }));
  },

  setPickedIssue: (issue): void => set({ pickedIssue: issue }),

  setBranchTarget: (target): void => {
    if (
      get().selectedWorkflow !== null &&
      !isSameBranchTarget(get().branchTarget, target)
    )
      get().detachWorkflow();
    set((state) => ({
      branchTarget: target,
      pendingAttachmentImportIds: [],
      draftGeneration: state.draftGeneration + 1,
      ...(state.sendError &&
      (sourceNoCommitsFailures.has(state.sendError) ||
        state.sendError.error === MISSING_HOME_WORKTREE_BASE_MESSAGE)
        ? { sendError: null }
        : {}),
    }));
  },

  setNewWorktreeBaseTarget: (target): void => {
    set((state) => ({
      newWorktreeBaseTarget: captureWorktreeBaseTarget(
        target,
        state.branchTargets,
      ),
      draftGeneration: state.draftGeneration + 1,
      ...(state.sendError &&
      (sourceNoCommitsFailures.has(state.sendError) ||
        state.sendError.error === MISSING_HOME_WORKTREE_BASE_MESSAGE)
        ? { sendError: null }
        : {}),
    }));
  },

  setSelectedRepoId: (selectedRepoId): void => {
    set({
      selectedRepoId:
        selectedRepoId === WORKSPACE_ROOT_REPO_ID ? undefined : selectedRepoId,
    });
  },

  setMode: (mode): void => {
    if (get().mode !== mode)
      set((state) => ({ linkDraftRevision: state.linkDraftRevision + 1 }));
    set(
      mode === 'pipeline'
        ? {
            mode,
            scheduledSendDraft: null,
            executionHarness: undefined,
            linkTarget: IDLE_HOME_LINK_TARGET,
          }
        : { mode, pendingTaskPlanPreset: null, selectedWorkflow: null },
    );
  },

  setModelSelectionMode: (mode): void => {
    set(
      mode === 'auto'
        ? { modelSelectionMode: 'auto', executionHarness: undefined }
        : { modelSelectionMode: undefined },
    );
  },

  setModel: (model, billingFramework, executionHarness): void => {
    if (billingFramework)
      useChatStore.getState().rememberBillingFramework(billingFramework);
    const previous = get();
    const { model: previousModel, sendErrorChooseModel } = previous;
    const defaults = resolveHomeEffectiveDefaults(previous.workspaceId);
    const previousEffective = pinInheritingAgentModel(
      previousModel ?? defaults.model,
      defaults.model,
    );
    const nextEffective = pinInheritingAgentModel(
      model ?? defaults.model,
      defaults.model,
    );
    const previousProvider = getProviderForChatModel(
      previousEffective,
      previous.executionHarness,
    );
    const candidateHarness =
      executionHarness ??
      (model === previousModel ? previous.executionHarness : undefined);
    const nextHarness =
      candidateHarness &&
      getChatHarnessOptions(nextEffective).includes(candidateHarness)
        ? candidateHarness
        : undefined;
    const nextProvider = getProviderForChatModel(nextEffective, nextHarness);
    const agentProviderChanged =
      (isAgentModel(previousEffective) || isAgentModel(nextEffective)) &&
      previousProvider !== nextProvider &&
      nextProvider !== undefined;
    set({
      model,
      executionHarness: nextHarness,
      modelSelectionMode: undefined,
      ...(agentProviderChanged && nextProvider
        ? {
            thinkingLevel: previous.workspaceId
              ? resolveProviderDefaults(
                  previous.workspaceId,
                  useChatStore.getState().modelDefaults,
                  nextProvider,
                ).thinkingLevel
              : undefined,
            speed: undefined,
            fastMode: undefined,
          }
        : {}),
      ...(sendErrorChooseModel && model !== previousModel
        ? {
            sendError: null,
            sendErrorChooseModel: null,
            sendErrorMissingFolder: null,
          }
        : {}),
      ...(isCursorModel(model)
        ? { discovery: null, discoveryLoading: false }
        : {}),
    });
  },

  setExecutionHarness: (executionHarness): void => {
    const state = get();
    const model =
      state.model ?? resolveHomeEffectiveDefaults(state.workspaceId).model;
    if (getChatHarnessOptions(model).includes(executionHarness))
      set({ model, executionHarness });
  },

  setThinkingLevel: (level): void => {
    set({ thinkingLevel: level });
  },

  cycleThinkingLevel: (): void => {
    const state = get();
    const effective = resolveHomeEffectiveModelSettings(
      state.workspaceId,
      state.model,
      state.thinkingLevel,
      state.executionHarness,
    );
    set({
      thinkingLevel: advanceThinkingControlLevel(
        effective.thinkingLevel,
        effective.supportedThinkingLevels,
        effective.supportedThinkingLevels.includes('low'),
      ),
    });
  },

  togglePlanMode: (): void => {
    set((state) => ({ planMode: !state.planMode }));
  },

  setSpeed: (speed): void => {
    set({ speed, fastMode: codexSpeedFastMode(speed) });
  },

  setFastMode: (enabled): void => {
    get().setSpeed(codexSpeedFromFastMode(enabled));
  },

  setApprovalMode: (mode): void => {
    set({ approvalMode: mode });
  },

  setPluginSelections: (rawSelections): void => {
    if (!homeDraftAcceptsPluginSelections(get().workspaceId, get().model))
      return;
    const currentDefaults = currentWorkspaceDefaultPluginSelections(
      get().workspaceId,
    );
    const manualDelta = subtractPluginSelections(
      rawSelections,
      currentDefaults,
    );
    set({
      pluginSelections: rawSelections,
      pluginSelectionsEdited: true,
      manualPluginSelections: manualDelta,
    });
  },

  syncWorkspaceDefaultPluginSelections: (): void => {
    const { workspaceId, pluginSelectionsEdited, manualPluginSelections } =
      get();
    if (!homeDraftAcceptsPluginSelections(workspaceId, get().model)) return;
    if (!workspaceId || pluginSelectionsEdited) return;
    const merged = unionPluginSelections(
      currentWorkspaceDefaultPluginSelections(workspaceId),
      manualPluginSelections,
    );
    const next = merged;
    const current = get().pluginSelections;
    if (
      current !== null &&
      pluginSelectionsSignature(current) === pluginSelectionsSignature(next)
    ) {
      return;
    }
    set({ pluginSelections: next });
  },

  addAttachments: (attachments, importTarget): void => {
    set((state) => {
      const existingPaths = new Set(
        state.attachments.map((attachment) => attachment.absolutePath),
      );
      const additions = attachments.filter(
        (attachment) => !existingPaths.has(attachment.absolutePath),
      );
      return {
        attachments: [...state.attachments, ...additions],
        ...(importTarget === undefined
          ? {}
          : {
              attachmentImportTargets: {
                ...state.attachmentImportTargets,
                ...Object.fromEntries(
                  additions.map((attachment) => [
                    attachment.absolutePath,
                    { ...importTarget },
                  ]),
                ),
              },
            }),
      };
    });
  },

  removeAttachment: (absolutePath): void => {
    set((state) => ({
      attachments: state.attachments.filter(
        (attachment) => attachment.absolutePath !== absolutePath,
      ),
      attachmentImportTargets: Object.fromEntries(
        Object.entries(state.attachmentImportTargets).filter(
          ([path]) => path !== absolutePath,
        ),
      ),
    }));
  },

  addCloudFiles: (files): string[] => {
    const { accepted, problems } = screenCloudAttachmentFiles(
      files,
      CLOUD_ATTACHMENTS_MAX_PER_MESSAGE - get().cloudFiles.length,
    );
    if (accepted.length > 0)
      set((state) => ({
        cloudFiles: [
          ...state.cloudFiles,
          ...accepted.map(({ file }) => ({ id: crypto.randomUUID(), file })),
        ],
      }));
    return problems;
  },

  removeCloudFile: (id): void => {
    set((state) => ({
      cloudFiles: state.cloudFiles.filter((entry) => entry.id !== id),
    }));
  },

  setText: (text): void => {
    if (get().text !== text)
      set((state) => ({
        text,
        linkDraftRevision: state.linkDraftRevision + 1,
      }));
  },

  setDraft: (draft): void => {
    set((state) => ({
      text: draft.text,
      fileReferences: draft.fileReferences.map((reference) => ({
        ...reference,
      })),
      linkDraftRevision:
        state.linkDraftRevision + (state.text !== draft.text ? 1 : 0),
      ...clearedPromptMentionFailure(state.sendError, draft.fileReferences),
    }));
  },

  restoreDraft: (restored): void => {
    if (restored.workspaceId !== get().workspaceId)
      get().selectWorkspace(restored.workspaceId, { explicit: true });
    set((state) => ({
      mode: restored.mode,
      text: restored.text,
      fileReferences: restored.fileReferences.map((reference) => ({
        ...reference,
      })),
      attachments: [...restored.attachments],
      attachmentImportTargets: {},
      restoreNotice: restored.notice,
      ...(restored.scheduledSendDraft && {
        scheduledSendDraft: { ...restored.scheduledSendDraft },
        executionHarness: undefined,
      }),
      selectedWorkflow: null,
      draftGeneration: state.draftGeneration + 1,
      linkDraftRevision: state.linkDraftRevision + 1,
      ...clearedPromptMentionFailure(state.sendError, restored.fileReferences),
    }));
  },

  setRestoreNotice: (notice): void => {
    set({ restoreNotice: notice });
  },

  setOutboxCard: (card): void => {
    set((state) => ({
      outboxCards: [
        ...state.outboxCards.filter((each) => each.entry.id !== card.entry.id),
        card,
      ],
    }));
  },

  removeOutboxCard: (entryId): void => {
    set((state) => ({
      outboxCards: state.outboxCards.filter(
        (each) => each.entry.id !== entryId,
      ),
    }));
  },

  clearSubmittedDraft: (): void => {
    set((state) => ({
      text: '',
      fileReferences: [],
      attachments: [],
      attachmentImportTargets: {},
      cloudFiles: [],
      scheduledSendDraft: null,
      draftGeneration: state.draftGeneration + 1,
      linkDraftRevision: state.linkDraftRevision + (state.text !== '' ? 1 : 0),
    }));
  },

  setFileReferences: (fileReferences): void => {
    set({ fileReferences });
  },

  beginAttachmentImport: (): HomeAttachmentImportToken => {
    const token = {
      id: nextHomeAttachmentImportId++,
      draftGeneration: get().draftGeneration,
    };
    set((state) => ({
      pendingAttachmentImportIds: [
        ...state.pendingAttachmentImportIds,
        token.id,
      ],
    }));
    return token;
  },

  finishAttachmentImport: (token): void => {
    set((state) => ({
      pendingAttachmentImportIds: state.pendingAttachmentImportIds.filter(
        (id) => id !== token.id,
      ),
    }));
  },

  setScheduledSendDraft: (draft): void => {
    set({
      scheduledSendDraft: draft,
      ...(draft ? { executionHarness: undefined } : {}),
    });
  },

  setPendingCreateFromReference: (reference): void => {
    set({ pendingCreateFromReference: reference });
  },

  requestBranchPickerTab: (tab): void => {
    set((state) => ({
      pendingBranchPickerRequest: {
        tab,
        nonce: (state.pendingBranchPickerRequest?.nonce ?? 0) + 1,
      },
    }));
  },

  setBranchPickerRevealed: (revealed): void => {
    if (get().branchPickerRevealed === revealed) return;
    set({ branchPickerRevealed: revealed });
  },

  consumeBranchPickerRequest: (): void => {
    set({ pendingBranchPickerRequest: null });
  },

  requestGitHubConnectResume: (): void => {
    set((state) => ({
      pendingGitHubConnectResume: {
        nonce: (state.pendingGitHubConnectResume?.nonce ?? 0) + 1,
        requestedAt: Date.now(),
      },
    }));
  },

  consumeGitHubConnectResume: (now = Date.now()): boolean => {
    const pending = get().pendingGitHubConnectResume;
    if (!pending) return false;
    set({ pendingGitHubConnectResume: null });
    return isGitHubConnectResumeFresh(pending, now);
  },

  stageTaskPlanPreset: (preset): void => {
    set({ pendingTaskPlanPreset: preset });
  },

  attachWorkflow: (workflow): void => {
    get().setMode('pipeline');
    set({ selectedWorkflow: workflow });
  },

  detachWorkflow: (): void => {
    get().setMode('chat');
  },

  setSendError: (error): void => {
    set({
      sendError: typeof error === 'string' ? { error } : error,
      sendErrorRetryable: false,
      sendErrorChooseModel: null,
      sendErrorMissingFolder: null,
    });
  },

  retryBranchTargets: (): void => {
    const state = get();
    if (state.branchTargetsStatus === 'error') void state.loadBranchTargets();
  },

  loadBranchTargets: async (): Promise<void> => {
    const request = ++branchTargetsRequest;
    const requestedWorkspaceId = get().workspaceId;
    if (!requestedWorkspaceId || isWebCoreScope(requestedWorkspaceId)) {
      set({ branchTargets: null, branchTargetsStatus: 'idle' });
      return;
    }

    set({ branchTargetsStatus: 'loading' });

    let response: HomeBranchTargetsResponse | undefined;
    try {
      response = await window.api.homeListBranchTargets({
        workspaceId: requestedWorkspaceId,
      });
    } catch (error) {
      reportClientAppError(error);
    }

    if (
      request !== branchTargetsRequest ||
      get().workspaceId !== requestedWorkspaceId
    ) {
      return;
    }

    const project = useProjectsStore
      .getState()
      .projects.find((candidate) => candidate.id === requestedWorkspaceId);
    const { sendError, branchTargets, newWorktreeBaseTarget } = get();
    const catalogue =
      response ??
      (branchTargets?.supported && hasExactWorktreeBaseCatalogue(branchTargets)
        ? { ...branchTargets, headUnborn: undefined }
        : FALLBACK_BRANCH_TARGETS);
    const status = response ? 'ready' : 'error';
    set({
      branchTargets: catalogue,
      branchTargetsStatus: status,
      newWorktreeBaseTarget:
        project?.type === 'single-repo'
          ? (newWorktreeBaseTarget ?? defaultNewWorktreeBaseTarget(catalogue))
          : null,
      ...(sendError &&
      ((catalogue.headUnborn !== true &&
        sourceNoCommitsFailures.has(sendError)) ||
        (sendError.error === MISSING_HOME_WORKTREE_BASE_MESSAGE &&
          !homeWorktreeBaseMissing(newWorktreeBaseTarget, catalogue, status)))
        ? { sendError: null }
        : {}),
    });
  },

  loadDiscovery: async (force?: boolean): Promise<void> => {
    const requestedState = get();
    const requestedWorkspaceId = requestedState.workspaceId;
    if (!requestedWorkspaceId || isWebCoreScope(requestedWorkspaceId)) {
      set({ discovery: null, discoveryLoading: false });
      return;
    }

    const requestedBranchTarget = requestedState.branchTarget;
    const requestedSelectedRepoId = requestedState.selectedRepoId;
    const requestedProviderType = resolveHomeEffectiveProviderType(
      requestedWorkspaceId,
      requestedState.model,
      requestedState.executionHarness,
    );
    if (
      requestedProviderType === undefined ||
      requestedProviderType === 'antigravity' ||
      requestedProviderType === 'cursor' ||
      requestedProviderType === 'copilot' ||
      requestedProviderType === 'opencode'
    ) {
      set({ discovery: null, discoveryLoading: false });
      return;
    }
    const requestedPluginSelections = requestedState.pluginSelections;
    const requestedPluginSelectionsSignature = pluginSelectionsSignature(
      requestedPluginSelections,
    );
    const target = resolveHomeDiscoveryTarget(
      requestedBranchTarget,
      isCoworkWorkspaceId(requestedWorkspaceId),
      requestedSelectedRepoId,
    );

    set({ discoveryLoading: true });

    let discovery: WorktreeDiscovery | null;
    try {
      const response = await window.api.homeDiscoverEnvironment({
        workspaceId: requestedWorkspaceId,
        target,
        providerType: requestedProviderType,
        ...(requestedPluginSelections
          ? { pluginSelections: requestedPluginSelections }
          : {}),
        ...(force ? { force: true } : {}),
      });
      discovery = response.discovery;
    } catch (error) {
      reportClientAppError(error);
      discovery = null;
    }

    const current = get();
    const stillCurrent =
      current.workspaceId === requestedWorkspaceId &&
      homeBranchTargetsEqual(current.branchTarget, requestedBranchTarget) &&
      current.selectedRepoId === requestedSelectedRepoId &&
      resolveHomeEffectiveProviderType(
        current.workspaceId,
        current.model,
        current.executionHarness,
      ) === requestedProviderType &&
      pluginSelectionsSignature(current.pluginSelections) ===
        requestedPluginSelectionsSignature;
    if (!stillCurrent) {
      return;
    }

    set({ discovery, discoveryLoading: false });
  },

  loadFileIndex: async (force?: boolean): Promise<void> => {
    const requestedState = get();
    const requestedWorkspaceId = requestedState.workspaceId;
    if (!requestedWorkspaceId || isWebCoreScope(requestedWorkspaceId)) {
      set({ fileIndex: null, fileIndexLoading: false });
      return;
    }

    const requestedBranchTarget = requestedState.branchTarget;
    const requestedSelectedRepoId = requestedState.selectedRepoId;
    const target = resolveHomeDiscoveryTarget(
      requestedBranchTarget,
      isCoworkWorkspaceId(requestedWorkspaceId),
      requestedSelectedRepoId,
    );

    set({ fileIndexLoading: true });

    let fileIndex: RepoFileIndex[] | null;
    try {
      const response = await window.api.homeFileIndex({
        workspaceId: requestedWorkspaceId,
        target,
        ...(force ? { force: true } : {}),
      });
      fileIndex = response.repos;
    } catch (error) {
      reportClientAppError(error);
      fileIndex = null;
    }

    const current = get();
    const stillCurrent =
      current.workspaceId === requestedWorkspaceId &&
      homeBranchTargetsEqual(current.branchTarget, requestedBranchTarget) &&
      current.selectedRepoId === requestedSelectedRepoId;
    if (!stillCurrent) {
      return;
    }

    set({ fileIndex, fileIndexLoading: false });
  },

  reset: (): void => {
    set((state) => ({
      ...createInitialData(),
      outboxCards: state.outboxCards,
      keptDrafts: state.keptDrafts,
      sendAgainMayDuplicate: state.sendAgainMayDuplicate,
      sendAgainMayDuplicateChats: state.sendAgainMayDuplicateChats,
      botTargetChoice: state.botTargetChoice,
      draftGeneration: state.draftGeneration + 1,
      workspaceSelectionGeneration: state.workspaceSelectionGeneration + 1,
    }));
  },
}));

useWorkspaceContextStore.subscribe((current, previous): void => {
  if (current.accountEpoch !== previous.accountEpoch) {
    useHomeComposerStore.getState().reset();
    useHomeComposerStore.setState({
      botTargetChoice: null,
      outboxCards: [],
      keptDrafts: [],
      sendAgainMayDuplicate: false,
      sendAgainMayDuplicateChats: [],
    });
  }
});

export function sendAgainMayDuplicateTo(
  state: Pick<
    HomeComposerState,
    'sendAgainMayDuplicate' | 'sendAgainMayDuplicateChats'
  >,
  destination: HomeCloudDestination,
): boolean {
  return (
    state.sendAgainMayDuplicate ||
    state.sendAgainMayDuplicateChats.includes(destination.chatId)
  );
}
