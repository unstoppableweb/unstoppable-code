import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { validateChatScopeIds } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import { PrimaryChatProtectedError } from '@canopy/core-runtime/node/chat/host/messaging/primary-chat-protected-error';
import {
  prepareOpenCodeVisibleFork,
  withChatAddressChangedInstruction,
} from '@canopy/core-runtime/node/chat/state/lib/chat-fork-projection';
import {
  adhocArtifactCarry,
  adhocCopyPairs,
  adhocCopySource,
  changedAdhocCopies,
  isUnchangedAdhocCopy,
  markAdhocCopy,
  replacedEditableChat,
} from '@canopy/core-runtime/node/chat/state/lib/adhoc-migration';
import {
  type CopiedChatTab,
  stripPendingBind,
} from '@canopy/core-runtime/node/chat/state/lib/remote-turn-pending-bind';
import {
  ChatScopeChatExistsError,
  type ChatStateV2Repository,
} from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { isInputLedger } from '@canopy/core-runtime/node/chat/state/services/chat-input-delivery-state';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import {
  filePathIdentity,
  pathTailInFolder,
} from '@canopy/core-runtime/node/path-safety';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import { w5WorktreesImagePath } from '@canopy/core-runtime/node/w5/record-image-repositories';
import { readWorktreeList } from '@canopy/core-runtime/node/workspace/read-formats';
import {
  captureWorktreeKeys,
  runWithCapturedWorktreeKeys,
  type CapturedWorktreeKeys,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  evaluateStorageWrite,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  CORE_CHAT_ADHOC_MIGRATE_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_TABS_ADHOC_MIGRATE_ERROR_CODES,
  CoreChatTabsForkWorktreeModelConfigSchema,
  CoreWorkspacePluginSelectionsSchema,
  type CoreChatTabsAdhocMigrateParams,
  type CoreChatTabsAdhocMigrateResult,
} from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_PROJECT_ID,
  BOT_PROJECT_ID_PREFIX,
  CODE_REVIEW_CHAT_PROJECT_ID,
  isBotProjectId,
  isLegacyWorkflowArchiveScopeId,
  isReservedProjectId,
  isWorkflowAssistantScopeId,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import {
  codexSpeedFastMode,
  isCodexSpeed,
  readCodexSpeedRecord,
  withCodexSpeed,
} from '@canopy/protocol/codex-speed';
import { holdsUnopenedMessage } from './chat-host-archive';
import { projectChatAddress } from './chat-host-fork';
import { ChatTurnLaunchAttemptsView } from './chat-host-ports';
import {
  assertDerivedChatStorageConfined,
  translateChatReadError,
} from './chat-host-reads';
import {
  chatScopeDeletingError,
  chatScopeHolderOf,
  type ChatScopeFenceRegistry,
} from './chat-host-scope';
import { daemonChatExecutionUncomposed } from './chat-host-sessions';
import { getProviderForModel } from './chat-repository-port';
import { readNodeW5FileSync } from './chat-workspace-port';

export const DAEMON_CHAT_ADHOC_MIGRATE_MODULE =
  'core.daemon.chat-adhoc-migrate';

export const DAEMON_CHAT_ADHOC_MIGRATE_OPERATIONS = [
  'core.chat.tabs.adhocMigrate',
] as const;

type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type PersistedTab = ChatState['tabsFile']['tabs'][number];
type ChatMutation = Parameters<ChatStateV2Repository['transact']>[1][number];
type ScopeKey = { readonly projectId: string; readonly worktreeId: string };

export interface DaemonChatAdhocMigrateModuleOptions {
  readonly dataRoot: string;
  readonly ownership: readonly StorageOwnershipRow[];
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly getFences: () =>
    | (Pick<ChatScopeFenceRegistry, 'runAdmitted'> &
        Partial<
          Pick<
            ChatScopeFenceRegistry,
            | 'acquireAdmission'
            | 'releaseAdmission'
            | 'releaseHeldAdmission'
            | 'runWithHeldAdmission'
          >
        >)
    | undefined;
  readonly confine?: (scope: {
    readonly workspaceId: string;
    readonly worktreeId: string;
  }) => Promise<void>;
  readonly now?: () => number;
  readonly nextId?: () => string;
}

function denied(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'permission_denied',
    message,
    retry: { kind: 'never' },
  });
}

const ALLOWED_ERROR_CODES: ReadonlySet<string> = new Set(
  CORE_CHAT_TABS_ADHOC_MIGRATE_ERROR_CODES,
);

function sanitizeAdhocMigrateError(
  error: CanopyOperationError,
): CanopyOperationError {
  if (
    error.payload.code === undefined ||
    ALLOWED_ERROR_CODES.has(error.payload.code)
  ) {
    return error;
  }
  return new CanopyOperationError(
    {
      kind: error.payload.kind,
      message: error.payload.message,
      ...(error.payload.details !== undefined
        ? { details: error.payload.details }
        : {}),
      retry: error.payload.retry ?? { kind: 'never' },
    },
    error,
  );
}

function isRepositoryScopeClosedError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message === 'Chat scope is draining' ||
      error.message.includes('Chat scope is being deleted'))
  );
}

function translateAdhocMigrateError(error: unknown): never {
  if (error instanceof PrimaryChatProtectedError) throw primaryProtectedError();
  if (error instanceof CanopyOperationError)
    throw sanitizeAdhocMigrateError(error);
  if (isRepositoryScopeClosedError(error)) throw chatScopeDeletingError();
  if (error instanceof ChatScopeChatExistsError)
    throw new CanopyOperationError(
      {
        kind: 'conflict',
        message:
          'The destination chat scope changed while the migration committed.',
        details: { reason: 'destination_chat_exists' },
        retry: { kind: 'same_request' },
      },
      error,
    );
  try {
    translateChatReadError(error, 'list');
  } catch (translated) {
    if (translated instanceof CanopyOperationError) {
      throw sanitizeAdhocMigrateError(translated);
    }
    throw translated;
  }
}

function admissionLapsedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'deadline_exceeded',
    message: 'The chat migration admission expired before the commit.',
    details: { reason: 'admission_lapsed' },
    retry: { kind: 'same_request' },
  });
}

function heldAdmissionUnservedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'This chat host cannot commit under a held migration admission.',
    details: { reason: 'held_admission_unserved' },
    retry: { kind: 'never' },
  });
}

function admissionReleaseRefused(
  outcome: 'unknown' | 'claimed' | 'not_holder',
): CanopyOperationError {
  return outcome === 'not_holder'
    ? new CanopyOperationError({
        kind: 'permission_denied',
        message: 'The chat migration admission belongs to another caller.',
        details: { reason: 'admission_not_holder' },
        retry: { kind: 'never' },
      })
    : new CanopyOperationError({
        kind: 'not_found',
        message:
          outcome === 'claimed'
            ? 'The chat migration admission is already committing.'
            : 'No such chat migration admission is held.',
        details: {
          reason:
            outcome === 'claimed' ? 'admission_claimed' : 'admission_unknown',
        },
        retry: { kind: 'never' },
      });
}

export function isAdhocMigrationRewriteRoot(root: string): boolean {
  if (root.includes('\0')) return false;
  let separator: '/' | '\\';
  let rest: string;
  let minSegments = 1;
  if (root.startsWith('\\\\')) {
    separator = '\\';
    rest = root.slice(2);
    minSegments = 3;
  } else if (/^[A-Za-z]:[\\/]/.test(root)) {
    separator = root.charAt(2) === '/' ? '/' : '\\';
    rest = root.slice(3);
  } else if (root.startsWith('/')) {
    separator = '/';
    rest = root.slice(1);
  } else {
    return false;
  }
  if (rest.includes(separator === '/' ? '\\' : '/')) return false;
  const segments = rest.split(separator);
  return (
    segments.length >= minSegments &&
    segments.every(
      (segment) => segment.length > 0 && segment !== '.' && segment !== '..',
    )
  );
}

function primaryProtectedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.chat.primaryProtected',
    message: 'A Primary chat cannot be migrated.',
    details: { reason: 'primary_chat_protected', operation: 'move' },
    retry: { kind: 'never' },
  });
}

export function isReservedMigrationScope(
  projectId: string,
  worktreeId: string,
): boolean {
  const project = projectId.toLowerCase();
  const worktree = worktreeId.toLowerCase();
  return (
    [
      PLAN_EXPLORE_CHAT_PROJECT_ID,
      CODE_REVIEW_CHAT_PROJECT_ID,
      PIPELINE_EDITOR_PROJECT_ID,
      STANDALONE_CHAT_PROJECT_ID,
      APP_ADVISOR_PROJECT_ID,
    ].includes(project) ||
    isBotProjectId(projectId) ||
    isBotProjectId(project) ||
    project.startsWith(BOT_PROJECT_ID_PREFIX) ||
    isReservedProjectId(projectId) ||
    isReservedProjectId(project) ||
    [worktreeId, worktree].some(
      (candidate) =>
        isWorkflowAssistantScopeId(candidate) ||
        isLegacyWorkflowArchiveScopeId(candidate),
    )
  );
}

function rewriteFilePathForMigration(
  filePath: string,
  rewrites: readonly { readonly fromRoot: string; readonly toRoot: string }[],
): string | null {
  for (const rewrite of rewrites) {
    const { fromRoot, toRoot } = rewrite;
    if (!fromRoot) continue;
    const tail = pathTailInFolder(fromRoot, filePath);
    if (tail !== null) return `${toRoot}${tail}`;
  }
  return null;
}

function splitFilePathSegments(filePath: string): string[] {
  return filePath.split(/[\\/]+/).filter((segment) => segment.length > 0);
}

function getFilePathSuffix(filePath: string, segmentCount: number): string {
  return splitFilePathSegments(filePath).slice(-segmentCount).join('/');
}

function buildFileTabTitle(
  filePath: string,
  allFilePaths: readonly string[],
): string {
  const segments = splitFilePathSegments(filePath);
  if (segments.length === 0) return filePath;
  for (
    let segmentCount = 1;
    segmentCount <= segments.length;
    segmentCount += 1
  ) {
    const suffix = getFilePathSuffix(filePath, segmentCount);
    const duplicateCount = allFilePaths.filter(
      (candidatePath) =>
        getFilePathSuffix(candidatePath, segmentCount) === suffix,
    ).length;
    if (duplicateCount === 1) return suffix;
  }
  return filePath;
}

function relabelFileTabMutations(
  tabs: readonly PersistedTab[],
): ChatMutation[] {
  const filePaths = tabs.flatMap((tab) =>
    tab.kind === 'file' && tab.filePath ? [tab.filePath] : [],
  );
  const mutations: ChatMutation[] = [];
  for (const tab of tabs) {
    if (tab.kind !== 'file' || !tab.filePath) continue;
    const title = buildFileTabTitle(tab.filePath, filePaths);
    if (tab.title === title) continue;
    mutations.push({
      type: 'tab.metadata_patched',
      tabId: tab.id,
      patch: { title },
    });
  }
  return mutations;
}

function migratedModelSettings(
  source: PersistedTab,
  providerType: PersistedTab['providerType'],
): Pick<
  PersistedTab,
  'modelConfig' | 'codexFastModeEnabled' | 'retainedCodexSpeed'
> {
  const speed = readCodexSpeedRecord(
    source.modelConfig,
    source.codexFastModeEnabled,
  );
  const modelConfig =
    speed === undefined
      ? source.modelConfig && structuredClone(source.modelConfig)
      : withCodexSpeed(structuredClone(source.modelConfig), speed);
  return {
    ...(modelConfig ? { modelConfig } : {}),
    ...(providerType === 'codex' && speed !== undefined
      ? { codexFastModeEnabled: codexSpeedFastMode(speed) }
      : {}),
    ...(isCodexSpeed(source.retainedCodexSpeed)
      ? { retainedCodexSpeed: source.retainedCodexSpeed }
      : {}),
  };
}

function cloneChatTabForMigration(
  source: PersistedTab,
  id: string,
  createdAt: string,
  params: CoreChatTabsAdhocMigrateParams,
  selectedRepoId: string | undefined,
  forkedCodexThreadId: string | undefined,
  streamVersion: string | undefined,
): CopiedChatTab {
  const providerType =
    source.providerType ??
    (source.model ? getProviderForModel(source.model) : 'claude');
  const carriedSdkSessionId =
    providerType === 'claude'
      ? source.sdkSessionId
      : providerType === 'codex'
        ? forkedCodexThreadId
        : undefined;
  const messages = source.transcript ? [] : structuredClone(source.messages);
  const forkAnchorMessageId = source.transcript
    ? source.transcript.lastMessageId
    : messages[messages.length - 1]?.id;
  const agentArtifactCarryByTurn = adhocArtifactCarry(source);
  const cloned: PersistedTab = {
    id,
    title: source.title,
    messages,
    createdAt,
    providerType,
    ...(source.description ? { description: source.description } : {}),
    ...(source.model ? { model: source.model } : {}),
    ...(source.planMode !== undefined ? { planMode: source.planMode } : {}),
    ...(source.proposalMode ? { proposalMode: source.proposalMode } : {}),
    ...(source.thinkingLevel ? { thinkingLevel: source.thinkingLevel } : {}),
    ...migratedModelSettings(source, providerType),
    ...(carriedSdkSessionId
      ? {
          sdkSessionId: carriedSdkSessionId,
          ...(providerType === 'claude'
            ? { claudeForkSessionOnNextSend: true }
            : {}),
        }
      : {}),
    forkedFrom: {
      projectId: params.source.workspaceId,
      worktreeId: params.source.worktreeId,
      chatId: source.id,
      ...(forkAnchorMessageId ? { atMessageId: forkAnchorMessageId } : {}),
      ...(providerType === 'claude' && carriedSdkSessionId
        ? { resumePointRequired: true }
        : {}),
      ...(!(providerType === 'claude' && carriedSdkSessionId) &&
      providerType !== 'opencode' &&
      source.forkedFrom?.modelContext === 'fresh'
        ? { modelContext: 'fresh' }
        : {}),
    },
    adhocMigrationSource: adhocCopySource(
      params.source.workspaceId,
      params.source.worktreeId,
      source,
      streamVersion,
    ),
    ...(source.remoteTurnLatch !== undefined
      ? { remoteTurnLatch: source.remoteTurnLatch }
      : {}),
    ...(source.pluginSelections
      ? { pluginSelections: structuredClone(source.pluginSelections) }
      : {}),
    ...(agentArtifactCarryByTurn ? { agentArtifactCarryByTurn } : {}),
    ...(source.discovery
      ? { discovery: structuredClone(source.discovery) }
      : {}),
    ...(source.usage ? { usage: structuredClone(source.usage) } : {}),
    ...(source.agentUsage
      ? { agentUsage: structuredClone(source.agentUsage) }
      : {}),
    ...(source.turnDiffs
      ? { turnDiffs: structuredClone(source.turnDiffs) }
      : {}),
    ...(source.pendingPlanExit
      ? { pendingPlanExit: structuredClone(source.pendingPlanExit) }
      : {}),
    ...(source.trackedPlanId ? { trackedPlanId: source.trackedPlanId } : {}),
    ...(source.trackedPlanSource
      ? { trackedPlanSource: source.trackedPlanSource }
      : {}),
    ...(source.trackedPlanReviewStatus
      ? { trackedPlanReviewStatus: source.trackedPlanReviewStatus }
      : {}),
    ...(source.hasOutstandingProposal !== undefined
      ? { hasOutstandingProposal: source.hasOutstandingProposal }
      : {}),
    ...(source.latestRevisionNumber !== undefined
      ? { latestRevisionNumber: source.latestRevisionNumber }
      : {}),
    ...(selectedRepoId ? { selectedRepoId } : {}),
    pendingSystemInstructions: withChatAddressChangedInstruction(
      undefined,
      projectChatAddress(
        params.destination.workspaceId,
        params.destination.worktreeId,
        id,
      ),
      projectChatAddress(
        params.source.workspaceId,
        params.source.worktreeId,
        source.id,
      ),
    ),
  };
  if (providerType === 'opencode') prepareOpenCodeVisibleFork(cloned);
  return stripPendingBind(cloned);
}

function readCapturedKeys(value: unknown): CapturedWorktreeKeys | undefined {
  if (!isRecord(value)) return undefined;
  const workspaceId = value.workspaceId;
  const worktreeId = value.worktreeId;
  const storageKey = value.storageKey;
  const checkoutName = value.checkoutName;
  if (
    typeof workspaceId !== 'string' ||
    typeof worktreeId !== 'string' ||
    typeof storageKey !== 'string' ||
    typeof checkoutName !== 'string'
  )
    return undefined;
  return { workspaceId, worktreeId, storageKey, checkoutName };
}

function resolveAdhocMigrationWorktreeKeys(
  params: CoreChatTabsAdhocMigrateParams,
  dataRoot: string,
): {
  readonly source: CapturedWorktreeKeys | undefined;
  readonly destination: CapturedWorktreeKeys | undefined;
} {
  let worktrees: readonly unknown[] = [];
  try {
    const read = readWorktreeList(
      readNodeW5FileSync(
        w5WorktreesImagePath(
          join(resolve(dataRoot), 'workspaces'),
          params.destination.workspaceId,
        ),
      ),
      params.destination.workspaceId,
    );
    if (read.authority !== 'ok')
      return { source: undefined, destination: undefined };
    worktrees = read.worktrees;
  } catch {
    return { source: undefined, destination: undefined };
  }
  const dest = worktrees.find(
    (candidate): candidate is Record<string, unknown> =>
      isRecord(candidate) && candidate.uuid === params.destination.worktreeId,
  );
  if (!dest) return { source: undefined, destination: undefined };
  const transition = isRecord(dest.adhocTransitionSource)
    ? dest.adhocTransitionSource
    : undefined;
  const joined =
    transition && isRecord(transition.joinedWorktreeMigration)
      ? transition.joinedWorktreeMigration
      : undefined;
  const rawSourceKeys =
    transition &&
    transition.sourceWorkspaceId === params.source.workspaceId &&
    transition.sourceWorktreeId === params.source.worktreeId
      ? transition.sourceKeys
      : joined &&
          joined.workspaceId === params.source.workspaceId &&
          joined.worktreeId === params.source.worktreeId
        ? joined.sourceKeys
        : undefined;
  const parsedSource = readCapturedKeys(rawSourceKeys);
  const capturedSource =
    parsedSource?.workspaceId === params.source.workspaceId &&
    parsedSource.worktreeId === params.source.worktreeId
      ? parsedSource
      : undefined;
  const capturedDestination =
    typeof dest.displayName === 'string'
      ? captureWorktreeKeys(params.destination.workspaceId, {
          uuid: params.destination.worktreeId,
          displayName: dest.displayName,
          ...(typeof dest.storageKey === 'string'
            ? { storageKey: dest.storageKey }
            : {}),
        })
      : undefined;
  return { source: capturedSource, destination: capturedDestination };
}

function migrationSourceKey(
  tab: Pick<PersistedTab, 'kind' | 'adhocMigrationSource'>,
): string | null {
  if (tab.kind === 'file' || !tab.adhocMigrationSource) return null;
  return `${tab.adhocMigrationSource.projectId}/${tab.adhocMigrationSource.worktreeId}/${tab.adhocMigrationSource.tabId}`;
}

const TURN_STATUSES: ReadonlySet<string> = new Set([
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

const ENDED_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'failed',
  'cancelled',
  'interrupted',
]);

function isRefusedSend(
  { status, activeTurn }: ChatState['runtimeByChatId'][string],
  unacceptedTurnEnds: PersistedTab['unacceptedTurnEnds'],
): boolean {
  return (
    activeTurn !== undefined &&
    unacceptedTurnEnds !== undefined &&
    ENDED_STATUSES.has(status) &&
    Object.prototype.hasOwnProperty.call(
      unacceptedTurnEnds,
      activeTurn.userMessageId,
    )
  );
}

function isRecordedEnd(
  { status, activeTurn }: ChatState['runtimeByChatId'][string],
  turnEnds: PersistedTab['turnEnds'],
): boolean {
  return (
    activeTurn !== undefined &&
    turnEnds !== undefined &&
    ENDED_STATUSES.has(status) &&
    Object.prototype.hasOwnProperty.call(turnEnds, activeTurn.userMessageId)
  );
}

export function hasRunningTurn(
  chat: Pick<PersistedTab, 'id' | 'unacceptedTurnEnds' | 'turnEnds'> & {
    readonly transcript?: {
      readonly hasActiveSidecar: boolean;
      readonly hasOrdinaryActiveRows?: boolean;
    };
  },
  source: Pick<ChatState, 'runtimeByChatId'>,
  attempts: ChatTurnLaunchAttemptsView,
): boolean {
  const runtime = source.runtimeByChatId[chat.id];
  return (
    (chat.transcript?.hasOrdinaryActiveRows ??
      chat.transcript?.hasActiveSidecar) === true ||
    (runtime !== undefined &&
      (TURN_STATUSES.has(runtime.status) ||
        (runtime.activeTurn !== undefined &&
          !isRefusedSend(runtime, chat.unacceptedTurnEnds) &&
          !isRecordedEnd(runtime, chat.turnEnds)) ||
        runtime.turn?.current !== undefined ||
        runtime.queuedMessages?.some(({ dispatching }) => dispatching) ===
          true)) ||
    attempts
      .toLedger()
      .records.some(
        ({ chatId, state }) =>
          chatId === chat.id && (state === 'claimed' || state === 'accepted'),
      ) ||
    holdsUnopenedMessage(attempts, chat.id)
  );
}

export function hasQueuedMessage(
  chatId: string,
  { runtimeByChatId }: Pick<ChatState, 'runtimeByChatId'>,
): boolean {
  const runtime = runtimeByChatId[chatId];
  return (
    runtime !== undefined &&
    (runtime.queuedMessageIds.length > 0 ||
      (runtime.queuedMessages?.length ?? 0) > 0)
  );
}

export function sourceChatRunningError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message: 'A chat of the source worktree is still running.',
    details: { reason: 'source_chat_running' },
    retry: { kind: 'never' },
  });
}

export function sourceMessageQueuedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message: 'A chat of the source worktree has a queued message.',
    details: { reason: 'source_message_queued' },
    retry: { kind: 'never' },
  });
}

function lastMessageIdOf(
  tab: Pick<PersistedTab, 'transcript' | 'messages'>,
): string | undefined {
  return tab.transcript
    ? tab.transcript.lastMessageId
    : tab.messages[tab.messages.length - 1]?.id;
}

function isCopiedUpTo(
  copy: Pick<PersistedTab, 'forkedFrom'>,
  lastMessageId: string | undefined,
): boolean {
  return (
    copy.forkedFrom === undefined ||
    lastMessageId === undefined ||
    copy.forkedFrom.atMessageId === lastMessageId
  );
}

function isUsedSinceCopy(
  state: ChatState,
  tab: PersistedTab,
  attempts: ChatTurnLaunchAttemptsView | undefined,
  protectedCopies?: ReadonlySet<string>,
): boolean {
  const runtime = state.runtimeByChatId[tab.id];
  return (
    !isUnchangedAdhocCopy(tab, state.tabsFile, protectedCopies) ||
    Boolean(runtime?.activeTurn) ||
    Boolean(runtime?.queuedMessages?.length) ||
    holdsUnopenedMessage(attempts, tab.id) ||
    (tab.inputDelivery !== undefined &&
      (!isInputLedger(tab.inputDelivery) || tab.inputDelivery.rows.length > 0))
  );
}

function supersededCopies(
  state: ChatState,
  migrated: readonly PersistedTab[],
  changed: ReadonlySet<string>,
  attempts?: ChatTurnLaunchAttemptsView,
  protectedCopies?: ReadonlySet<string>,
): Map<string, string> {
  const lastMessageIds = new Map(
    migrated.flatMap((tab) => {
      const key = migrationSourceKey(tab);
      return key !== null ? [[key, tab.forkedFrom?.atMessageId] as const] : [];
    }),
  );
  const current = new Map<string, string>();
  const older: { readonly key: string; readonly tab: PersistedTab }[] = [];
  for (const tab of state.tabsFile.tabs) {
    const key = migrationSourceKey(tab);
    if (key === null || !lastMessageIds.has(key)) continue;
    if (!changed.has(tab.id) && isCopiedUpTo(tab, lastMessageIds.get(key)))
      current.set(key, tab.id);
    else older.push({ key, tab });
  }
  const replacements = new Map<string, string>();
  for (const { key, tab } of older) {
    const replacement = current.get(key);
    if (
      replacement !== undefined &&
      !isUsedSinceCopy(state, tab, attempts, protectedCopies)
    )
      replacements.set(tab.id, replacement);
  }
  return replacements;
}

function undoMigrationMutations(
  state: ChatState,
  source: ScopeKey,
  sourceChatIds: ReadonlySet<string>,
  undoTabIds: ReadonlySet<string>,
  undoMoveIds: ReadonlySet<string> | undefined,
  attempts: ChatTurnLaunchAttemptsView | undefined,
  protectedCopies: ReadonlySet<string>,
): {
  readonly mutations: ChatMutation[];
  readonly keptChatIds: string[];
} {
  const keptChatIds: string[] = [];
  const removed = new Set<string>();
  for (const tab of state.tabsFile.tabs) {
    if (tab.kind === 'file') {
      const from = tab.adhocMigrationSource;
      const owned = undoMoveIds
        ? from?.projectId === source.projectId &&
          from.worktreeId === source.worktreeId &&
          from.moveId !== undefined &&
          undoMoveIds.has(from.moveId)
        : undoTabIds.has(tab.id);
      if (owned) removed.add(tab.id);
    } else if (
      tab.adhocMigrationSource?.projectId === source.projectId &&
      tab.adhocMigrationSource.worktreeId === source.worktreeId
    ) {
      if (
        isUsedSinceCopy(state, tab, attempts, protectedCopies) ||
        !sourceChatIds.has(tab.adhocMigrationSource.tabId)
      )
        keptChatIds.push(tab.id);
      else removed.add(tab.id);
    }
  }
  if (removed.size === 0) return { mutations: [], keptChatIds };
  return {
    mutations: [
      ...[...removed].map((tabId) => ({
        type: 'tab.removed' as const,
        tabId,
      })),
      ...relabelFileTabMutations(
        state.tabsFile.tabs.filter(({ id }) => !removed.has(id)),
      ),
    ],
    keptChatIds,
  };
}

function fileTabsOfMove(
  tabs: readonly Pick<PersistedTab, 'kind' | 'id' | 'adhocMigrationSource'>[],
  { moveId, source }: CoreChatTabsAdhocMigrateParams,
): string[] {
  if (moveId === undefined) return [];
  return tabs.flatMap(({ id, kind, adhocMigrationSource: from }) =>
    kind === 'file' &&
    from?.moveId === moveId &&
    from.projectId === source.workspaceId &&
    from.worktreeId === source.worktreeId
      ? [id]
      : [],
  );
}

function dedupeMigratedTabsAgainstDestination(
  existingTabs: readonly Pick<
    PersistedTab,
    'id' | 'kind' | 'filePath' | 'adhocMigrationSource' | 'forkedFrom'
  >[],
  incomingTabs: readonly CopiedChatTab[],
  changed: ReadonlySet<string>,
  params: CoreChatTabsAdhocMigrateParams,
): { tabsToAdd: CopiedChatTab[]; migratedTabIds: string[] } {
  const seenTabIds = new Set(existingTabs.map((tab) => tab.id));
  const seenFilePaths = new Set(
    existingTabs.flatMap((tab) =>
      tab.kind === 'file' && tab.filePath
        ? [filePathIdentity(tab.filePath)]
        : [],
    ),
  );
  const incomingMessageIds = new Map(
    incomingTabs.map((tab) => [
      migrationSourceKey(tab),
      tab.forkedFrom?.atMessageId,
    ]),
  );
  const seenMigrationSources = new Set(
    existingTabs.flatMap((tab) => {
      const key = migrationSourceKey(tab);
      return key !== null &&
        !changed.has(tab.id) &&
        isCopiedUpTo(tab, incomingMessageIds.get(key))
        ? [key]
        : [];
    }),
  );
  const tabsToAdd: CopiedChatTab[] = [];
  for (const tab of incomingTabs) {
    if (seenTabIds.has(tab.id)) continue;
    if (tab.kind === 'file' && tab.filePath) {
      const identity = filePathIdentity(tab.filePath);
      if (seenFilePaths.has(identity)) continue;
      seenFilePaths.add(identity);
    } else {
      const key = migrationSourceKey(tab);
      if (key !== null) {
        if (seenMigrationSources.has(key)) continue;
        seenMigrationSources.add(key);
      }
    }
    seenTabIds.add(tab.id);
    tabsToAdd.push(tab);
  }
  const migratedTabIds = [
    ...tabsToAdd.map(({ id }) => id),
    ...fileTabsOfMove(existingTabs, params),
  ];
  return { tabsToAdd, migratedTabIds };
}

async function readCommittedTabsMetadata(
  repository: ChatStateV2Repository,
  scope: ScopeKey,
  sourceStreams?: Map<string, string>,
): Promise<ChatState['tabsFile']> {
  const lifecycle = repository.getLifecycle(scope);
  if (lifecycle === 'draining') throw chatScopeDeletingError();
  if (lifecycle === 'disposed')
    return { version: 1, tabs: [], activeTabId: '' };
  if (lifecycle === 'ready') {
    if (repository.isAbsentScope(scope)) {
      return { version: 1, tabs: [], activeTabId: '' };
    }
  } else {
    const legacy = await repository.readLegacyTabsMetadataIfV1(scope);
    if (legacy !== undefined) return legacy;
  }
  return (
    await repository.getCommittedStateAt(scope, 0, {
      chatIds: [],
      adhocMigration: sourceStreams && { sourceStreams },
    })
  ).tabsFile;
}

export function createDaemonChatAdhocMigrateHandler(
  options: DaemonChatAdhocMigrateModuleOptions,
): (
  params: CoreChatTabsAdhocMigrateParams,
  context: CanopyHandlerContext,
) => Promise<CoreChatTabsAdhocMigrateResult> {
  const now = options.now ?? Date.now;
  const nextId = options.nextId ?? ((): string => `chat-${randomUUID()}`);
  const destinationLocks = new Map<string, Promise<void>>();
  const withDestinationLock = async <T>(
    scope: ScopeKey,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const key = `${scope.projectId}\0${scope.worktreeId}`;
    const prev = destinationLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.catch(() => undefined).then(() => next);
    destinationLocks.set(key, chained);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (destinationLocks.get(key) === chained) destinationLocks.delete(key);
    }
  };
  const confine =
    options.confine ??
    ((scope: {
      readonly workspaceId: string;
      readonly worktreeId: string;
    }): Promise<void> =>
      assertDerivedChatStorageConfined(options.dataRoot, scope));

  const migrate = async (
    params: CoreChatTabsAdhocMigrateParams,
    context: CanopyHandlerContext,
  ): Promise<CoreChatTabsAdhocMigrateResult> => {
    const namespace = !evaluateStorageWrite(
      'chat_storage_v2',
      'daemon',
      options.ownership,
    ).allowed
      ? 'chat_storage_v2'
      : !evaluateStorageWrite(
            'chat_storage_manifests',
            'daemon',
            options.ownership,
          ).allowed
        ? 'chat_storage_manifests'
        : null;
    if (namespace)
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message:
          'The daemon does not own chat storage under the current ownership rows.',
        details: { reason: 'ownership', namespace },
        retry: { kind: 'never' },
      });
    if (context.caller.interfaceKind !== 'desktop')
      throw denied('Only this computer can migrate chat tabs.');
    const sourceScope: ScopeKey = {
      projectId: params.source.workspaceId,
      worktreeId: params.source.worktreeId,
    };
    const destScope: ScopeKey = {
      projectId: params.destination.workspaceId,
      worktreeId: params.destination.worktreeId,
    };
    try {
      validateChatScopeIds(sourceScope.projectId, sourceScope.worktreeId);
      validateChatScopeIds(destScope.projectId, destScope.worktreeId);
    } catch {
      throw canopyInvalidArgumentError('Invalid chat scope identifier.');
    }
    const sameScope =
      sourceScope.projectId === destScope.projectId &&
      sourceScope.worktreeId === destScope.worktreeId;
    if (params.checkMoveSupport) {
      if (
        !sameScope ||
        !params.admitOnly ||
        params.holdAdmission ||
        params.admissionId !== undefined ||
        params.releaseAdmission ||
        params.undoTabIds !== undefined ||
        params.undoMoveIds !== undefined
      )
        throw canopyInvalidArgumentError(
          'Expected a read-only move support check.',
        );
      return { migratedTabIds: [] };
    }
    if (sameScope)
      throw canopyInvalidArgumentError(
        'Source and destination chat scopes must differ.',
      );
    if (
      sourceScope.projectId.toLowerCase() ===
        SHARED_CONTAINER_VIEWER_PROJECT_ID ||
      destScope.projectId.toLowerCase() === SHARED_CONTAINER_VIEWER_PROJECT_ID
    )
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.chat.scopeReadOnly',
        message: 'This chat is read-only.',
        retry: { kind: 'never' },
      });
    if (
      isReservedMigrationScope(sourceScope.projectId, sourceScope.worktreeId) ||
      isReservedMigrationScope(destScope.projectId, destScope.worktreeId)
    )
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message: 'The daemon does not migrate tabs for reserved chat scopes.',
        details: { reason: 'surface_unserved' },
        retry: { kind: 'never' },
      });
    if (
      params.sourceRootRepoIdRewrite !== undefined &&
      !isValidId(params.sourceRootRepoIdRewrite)
    )
      throw canopyInvalidArgumentError('Invalid sourceRootRepoIdRewrite.');
    const repoRewriteMap = new Map<string, string>();
    for (const entry of params.selectedRepoIdRewrites) {
      if (!isValidId(entry.sourceRepoId) || !isValidId(entry.destinationRepoId))
        throw canopyInvalidArgumentError('Invalid repository rewrite ID.');
      repoRewriteMap.set(entry.sourceRepoId, entry.destinationRepoId);
    }
    for (const rewrite of params.filePathRewrites) {
      if (
        !isAdhocMigrationRewriteRoot(rewrite.fromRoot) ||
        !isAdhocMigrationRewriteRoot(rewrite.toRoot)
      )
        throw canopyInvalidArgumentError(
          'File path rewrite roots must be absolute paths with one separator kind and no empty, . or .. segment.',
        );
    }
    const overrideBySource = new Map<
      string,
      { destinationTabId: string; codexThreadId?: string }
    >();
    const seenDestIds = new Set<string>();
    for (const override of params.tabOverrides ?? []) {
      if (
        !isValidId(override.sourceTabId) ||
        !isValidId(override.destinationTabId)
      )
        throw canopyInvalidArgumentError('Invalid tab override ID.');
      if (
        overrideBySource.has(override.sourceTabId) ||
        seenDestIds.has(override.destinationTabId)
      )
        throw canopyInvalidArgumentError('Duplicate tab override ID.');
      overrideBySource.set(override.sourceTabId, {
        destinationTabId: override.destinationTabId,
        ...(override.codexThreadId !== undefined
          ? { codexThreadId: override.codexThreadId }
          : {}),
      });
      seenDestIds.add(override.destinationTabId);
    }

    if (
      params.releaseAdmission === true &&
      (params.admissionId === undefined ||
        params.admitOnly === true ||
        params.holdAdmission === true)
    )
      throw canopyInvalidArgumentError(
        'releaseAdmission requires admissionId and cannot combine with admitOnly or holdAdmission.',
      );
    if (
      params.holdAdmission === true &&
      (params.admitOnly !== true || params.admissionId !== undefined)
    )
      throw canopyInvalidArgumentError(
        'holdAdmission requires admitOnly without admissionId.',
      );
    if (params.admissionTtlMs !== undefined && params.holdAdmission !== true)
      throw canopyInvalidArgumentError(
        'admissionTtlMs requires holdAdmission.',
      );
    if (params.admitOnly === true && params.admissionId !== undefined)
      throw canopyInvalidArgumentError(
        'admitOnly cannot combine with admissionId.',
      );
    if (
      params.listCopies === true &&
      (params.admitOnly !== true || params.holdAdmission === true)
    )
      throw canopyInvalidArgumentError(
        'listCopies requires admitOnly without holdAdmission.',
      );
    if (params.undoMoveIds !== undefined && params.undoTabIds === undefined)
      throw canopyInvalidArgumentError('undoMoveIds requires undoTabIds.');
    if (
      params.undoTabIds !== undefined &&
      (params.admitOnly === true ||
        params.admissionId !== undefined ||
        params.tabOverrides !== undefined)
    )
      throw canopyInvalidArgumentError(
        'undoTabIds cannot combine with an admission or tab overrides.',
      );

    const repository = options.getRepository();
    const fences = options.getFences();
    if (!repository || !fences)
      throw daemonChatExecutionUncomposed('The chat host is not composed.');

    const holder = chatScopeHolderOf(context);
    if (params.releaseAdmission === true && params.admissionId !== undefined) {
      if (fences.releaseHeldAdmission) {
        const outcome = fences.releaseHeldAdmission(params.admissionId, holder);
        if (outcome !== 'released') throw admissionReleaseRefused(outcome);
      } else if (
        fences.releaseAdmission?.(params.admissionId, holder) === false
      )
        throw admissionReleaseRefused('not_holder');
      return { migratedTabIds: [] };
    }

    const captured = resolveAdhocMigrationWorktreeKeys(
      params,
      options.dataRoot,
    );
    const run = async (): Promise<CoreChatTabsAdhocMigrateResult> => {
      try {
        await confine(params.source);
        await confine(params.destination);
      } catch (error) {
        translateAdhocMigrateError(error);
      }
      const ordered = [sourceScope, destScope].sort((a, b) =>
        `${a.projectId}\0${a.worktreeId}`.localeCompare(
          `${b.projectId}\0${b.worktreeId}`,
        ),
      );
      const { undoTabIds } = params;
      const sourceStreams = new Map<string, string>();
      const protectedCopies = new Set<string>();
      if (undoTabIds !== undefined)
        return fences.runAdmitted(ordered[0], () =>
          fences.runAdmitted(ordered[1], () =>
            withDestinationLock(destScope, async () => {
              let keptChatIds: string[] = [];
              try {
                const source = await repository.getState(sourceScope, {
                  chatIds: [],
                });
                const sourceChatIds = new Set([
                  ...source.tabsFile.tabs.map(({ id }) => id),
                  ...source.archivesFile.archived.map(({ tab }) => tab.id),
                ]);
                await repository.transactWith(
                  destScope,
                  (latest, _revision, { turnLaunchAttempts }) => {
                    const undone = undoMigrationMutations(
                      latest,
                      sourceScope,
                      sourceChatIds,
                      new Set(undoTabIds),
                      params.undoMoveIds && new Set(params.undoMoveIds),
                      turnLaunchAttempts,
                      protectedCopies,
                    );
                    keptChatIds = undone.keptChatIds;
                    return undone.mutations;
                  },
                  {
                    source: 'migration',
                    adhocMigration: {
                      protectedCopies,
                      removal: { source: sourceScope, undo: true },
                    },
                  },
                );
              } catch (error) {
                translateAdhocMigrateError(error);
              }
              return { migratedTabIds: keptChatIds };
            }),
          ),
        );
      if (params.listCopies === true)
        return fences.runAdmitted(destScope, async () => {
          try {
            const { tabs } = await readCommittedTabsMetadata(
              repository,
              destScope,
            );
            return {
              migratedTabIds: [],
              copies: adhocCopyPairs(sourceScope, tabs),
            };
          } catch (error) {
            translateAdhocMigrateError(error);
          }
        });
      if (params.admitOnly === true) {
        const readMetadata = async (): Promise<{
          readonly sourceRevision: number;
          readonly destinationRevision: number;
          readonly hasSourceTabs: boolean;
          readonly codexCandidates: NonNullable<
            CoreChatTabsAdhocMigrateResult['codexCandidates']
          >;
        }> => {
          const sourceTabs = await readCommittedTabsMetadata(
            repository,
            sourceScope,
            sourceStreams,
          );
          if (sourceTabs.tabs.some((tab) => tab.role === 'primary'))
            throw primaryProtectedError();
          const destTabs = await readCommittedTabsMetadata(
            repository,
            destScope,
          );
          const changed = changedAdhocCopies(
            sourceScope,
            sourceTabs.tabs,
            destTabs.tabs,
            sourceStreams,
          );
          const lastMessageIds = new Map(
            sourceTabs.tabs.map((tab) => [tab.id, lastMessageIdOf(tab)]),
          );
          const existingMigrationSources = new Set(
            destTabs.tabs.flatMap((tab) => {
              const key = migrationSourceKey(tab);
              const from = tab.adhocMigrationSource?.tabId ?? '';
              return key !== null &&
                !changed.has(tab.id) &&
                isCopiedUpTo(tab, lastMessageIds.get(from))
                ? [key]
                : [];
            }),
          );
          const codexCandidates: NonNullable<
            CoreChatTabsAdhocMigrateResult['codexCandidates']
          > = [];
          for (const tab of sourceTabs.tabs) {
            if (tab.kind === 'file') continue;
            const provider =
              tab.providerType ??
              (tab.model ? getProviderForModel(tab.model) : 'claude');
            if (provider !== 'codex' || !tab.sdkSessionId) continue;
            const key = `${sourceScope.projectId}/${sourceScope.worktreeId}/${tab.id}`;
            if (existingMigrationSources.has(key)) continue;
            const parsedModelConfig =
              tab.modelConfig !== undefined
                ? CoreChatTabsForkWorktreeModelConfigSchema.safeParse(
                    tab.modelConfig,
                  )
                : undefined;
            const parsedPlugins =
              tab.pluginSelections !== undefined
                ? CoreWorkspacePluginSelectionsSchema.safeParse(
                    tab.pluginSelections,
                  )
                : undefined;
            codexCandidates.push({
              sourceTabId: tab.id,
              codexThreadId: tab.sdkSessionId,
              ...(tab.selectedRepoId !== undefined
                ? { selectedRepoId: tab.selectedRepoId }
                : {}),
              ...(parsedModelConfig?.success
                ? { modelConfig: parsedModelConfig.data }
                : {}),
              ...(tab.codexFastModeEnabled !== undefined
                ? { codexFastModeEnabled: tab.codexFastModeEnabled }
                : {}),
              ...(parsedPlugins?.success
                ? { pluginSelections: parsedPlugins.data }
                : {}),
            });
          }
          return {
            sourceRevision: sourceTabs.revision ?? 0,
            destinationRevision: destTabs.revision ?? 0,
            hasSourceTabs: sourceTabs.tabs.length > 0,
            codexCandidates,
          };
        };
        if (params.holdAdmission === true && fences.acquireAdmission) {
          let held:
            | { readonly admissionId: string; readonly expiresAtMs: number }
            | undefined;
          try {
            held = fences.acquireAdmission(ordered, {
              holder,
              leaseId: context.lease?.leaseId,
              ...(params.admissionTtlMs !== undefined
                ? { ttlMs: params.admissionTtlMs }
                : {}),
            });
            const metadata = await readMetadata();
            return {
              migratedTabIds: [],
              sourceRevision: metadata.sourceRevision,
              destinationRevision: metadata.destinationRevision,
              hasSourceTabs: metadata.hasSourceTabs,
              codexCandidates: metadata.codexCandidates,
              admissionId: held.admissionId,
              admissionExpiresAtMs: held.expiresAtMs,
            };
          } catch (error) {
            if (held) fences.releaseAdmission?.(held.admissionId, holder);
            translateAdhocMigrateError(error);
          }
        }
        return fences.runAdmitted(ordered[0], () =>
          fences.runAdmitted(ordered[1], async () => {
            try {
              const metadata = await readMetadata();
              return {
                migratedTabIds: [],
                sourceRevision: metadata.sourceRevision,
                destinationRevision: metadata.destinationRevision,
                hasSourceTabs: metadata.hasSourceTabs,
                codexCandidates: metadata.codexCandidates,
              };
            } catch (error) {
              translateAdhocMigrateError(error);
            }
          }),
        );
      }

      const commitMigration =
        async (): Promise<CoreChatTabsAdhocMigrateResult> => {
          let sourceState: ChatState;
          try {
            sourceState = await repository.getState(sourceScope, {
              adhocMigration: { sourceStreams, destination: destScope },
            });
          } catch (error) {
            translateAdhocMigrateError(error);
          }
          const source = sourceState.tabsFile;
          if (source.tabs.some((tab) => tab.role === 'primary'))
            throw primaryProtectedError();
          if (params.requireIdleSource && source.tabs.length > 0) {
            let running: boolean;
            try {
              const attempts = new ChatTurnLaunchAttemptsView(
                await repository.getTurnLaunchAttempts(sourceScope),
                0,
              );
              running = source.tabs.some((tab) =>
                hasRunningTurn(tab, sourceState, attempts),
              );
            } catch (error) {
              translateAdhocMigrateError(error);
            }
            if (running) throw sourceChatRunningError();
            if (source.tabs.some(({ id }) => hasQueuedMessage(id, sourceState)))
              throw sourceMessageQueuedError();
          }

          const rewrites = [...params.filePathRewrites].sort(
            (a, b) => b.fromRoot.length - a.fromRoot.length,
          );
          const createdAt = new Date(now()).toISOString();
          const idMap = new Map<string, string>();
          const migratedTabs: CopiedChatTab[] = [];

          for (const sourceTab of source.tabs) {
            const override = overrideBySource.get(sourceTab.id);
            const targetId = override?.destinationTabId ?? nextId();
            if (sourceTab.kind === 'file') {
              if (!sourceTab.filePath) continue;
              const nextPath = rewriteFilePathForMigration(
                sourceTab.filePath,
                rewrites,
              );
              if (nextPath === null) continue;
              const clonedFile: CopiedChatTab = {
                ...stripPendingBind(structuredClone(sourceTab)),
                id: targetId,
                filePath: nextPath,
                description: nextPath,
                title: nextPath,
                messages: [],
              };
              delete clonedFile.role;
              if (params.moveId)
                clonedFile.adhocMigrationSource = {
                  ...sourceScope,
                  tabId: sourceTab.id,
                  moveId: params.moveId,
                };
              else delete clonedFile.adhocMigrationSource;
              idMap.set(sourceTab.id, clonedFile.id);
              migratedTabs.push(clonedFile);
              continue;
            }
            const remappedSelectedRepoId =
              sourceTab.selectedRepoId !== undefined
                ? (repoRewriteMap.get(sourceTab.selectedRepoId) ??
                  sourceTab.selectedRepoId)
                : params.sourceRootRepoIdRewrite;
            const cloned = cloneChatTabForMigration(
              sourceTab,
              targetId,
              createdAt,
              params,
              remappedSelectedRepoId,
              override?.codexThreadId,
              sourceStreams.get(sourceTab.id),
            );
            markAdhocCopy(cloned, !!sourceTab.transcript);
            idMap.set(sourceTab.id, cloned.id);
            migratedTabs.push(cloned);
          }

          if (migratedTabs.length === 0) {
            if (!params.moveId) return { migratedTabIds: [] };
            const destination = await readCommittedTabsMetadata(
              repository,
              destScope,
            );
            return { migratedTabIds: fileTabsOfMove(destination.tabs, params) };
          }

          const migratedActiveTabId = source.activeTabId
            ? idMap.get(source.activeTabId)
            : undefined;
          try {
            if (
              source.tabs.some((tab) => tab.kind !== 'file' && tab.transcript)
            ) {
              const sourceChatIds = Object.fromEntries(
                Array.from(idMap.entries())
                  .filter(([, to]) => migratedTabs.some((tab) => tab.id === to))
                  .map(([from, to]) => [to, from]),
              );
              return await withDestinationLock(destScope, async () => {
                let committedTabIds: string[] = [];
                let holdsSuperseded = false;
                let changed = new Set<string>();
                for (let attempt = 0; attempt < 3; attempt++) {
                  const destinationState = await repository.getState(
                    destScope,
                    { chatIds: [] },
                  );
                  changed = changedAdhocCopies(
                    sourceScope,
                    source.tabs,
                    destinationState.tabsFile.tabs,
                    sourceStreams,
                  );
                  const { tabsToAdd, migratedTabIds } =
                    dedupeMigratedTabsAgainstDestination(
                      destinationState.tabsFile.tabs,
                      migratedTabs,
                      changed,
                      params,
                    );
                  holdsSuperseded =
                    supersededCopies(destinationState, migratedTabs, changed)
                      .size > 0;
                  if (tabsToAdd.length === 0) {
                    committedTabIds = migratedTabIds;
                    break;
                  }
                  const keptIds = new Set(tabsToAdd.map((tab) => tab.id));
                  const effectiveSourceChatIds = Object.fromEntries(
                    Object.entries(sourceChatIds).filter(([targetId]) =>
                      keptIds.has(targetId),
                    ),
                  );
                  const effectiveActiveTabId =
                    (migratedActiveTabId && keptIds.has(migratedActiveTabId)
                      ? migratedActiveTabId
                      : undefined) ?? tabsToAdd[0].id;
                  try {
                    await repository.copyChats(
                      sourceScope,
                      destScope,
                      {
                        tabsFile: {
                          version: 1,
                          tabs: tabsToAdd,
                          activeTabId: effectiveActiveTabId,
                        },
                        archivesFile: { version: 1, archived: [] },
                      },
                      effectiveSourceChatIds,
                      undefined,
                      undefined,
                      params.requireIdleSource &&
                        ((chats, state): void => {
                          const attempts = new ChatTurnLaunchAttemptsView(
                            state.turnLaunchAttempts,
                            0,
                          );
                          if (
                            chats.some((chat) =>
                              hasRunningTurn(chat, state, attempts),
                            )
                          )
                            throw sourceChatRunningError();
                          if (
                            chats.some(({ id }) => hasQueuedMessage(id, state))
                          )
                            throw sourceMessageQueuedError();
                        }),
                      undefined,
                      'move',
                      {
                        refuseExistingIds: true,
                        keepDestinationActivation: 'prefer-existing',
                        format4Destination: 'any',
                      },
                    );
                    committedTabIds = migratedTabIds;
                    break;
                  } catch (error) {
                    if (
                      error instanceof ChatScopeChatExistsError &&
                      attempt < 2
                    ) {
                      continue;
                    }
                    throw error;
                  }
                }
                if (
                  committedTabIds.length > 0 ||
                  holdsSuperseded ||
                  migratedTabs.some((tab) => tab.kind === 'file')
                ) {
                  await repository.transactWith(
                    destScope,
                    (latest, _revision, { turnLaunchAttempts }) => {
                      const superseded = supersededCopies(
                        latest,
                        migratedTabs,
                        changed,
                        turnLaunchAttempts,
                        protectedCopies,
                      );
                      const replacement = superseded.get(
                        latest.tabsFile.activeTabId,
                      );
                      const remembered = replacedEditableChat(
                        latest.tabsFile.lastActiveEditableChatId,
                        superseded,
                        latest.tabsFile.tabs,
                      );
                      const mutations: ChatMutation[] = [
                        ...superseded.keys(),
                      ].map((tabId) => ({
                        type: 'tab.removed' as const,
                        tabId,
                      }));
                      if (
                        replacement !== undefined ||
                        remembered !== undefined
                      ) {
                        mutations.push({
                          type: 'tab.active_changed',
                          activeTabId:
                            replacement ?? latest.tabsFile.activeTabId,
                          ...(remembered !== undefined
                            ? { lastActiveEditableChatId: remembered }
                            : {}),
                        });
                      }
                      return [
                        ...mutations,
                        ...relabelFileTabMutations(latest.tabsFile.tabs),
                      ];
                    },
                    {
                      source: 'migration',
                      adhocMigration: {
                        protectedCopies,
                        removal: { source: sourceScope, undo: false },
                      },
                    },
                  );
                }
                return { migratedTabIds: committedTabIds };
              });
            }

            let committedTabIds: string[] = [];
            await repository.transactWith(
              destScope,
              (latest, _revision, { turnLaunchAttempts }) => {
                const latestTabs = latest.tabsFile.tabs;
                const changed = changedAdhocCopies(
                  sourceScope,
                  source.tabs,
                  latestTabs,
                  sourceStreams,
                );
                const { tabsToAdd, migratedTabIds } =
                  dedupeMigratedTabsAgainstDestination(
                    latestTabs,
                    migratedTabs,
                    changed,
                    params,
                  );
                committedTabIds = migratedTabIds;
                const superseded = supersededCopies(
                  {
                    ...latest,
                    tabsFile: {
                      ...latest.tabsFile,
                      tabs: [...latestTabs, ...tabsToAdd],
                    },
                  },
                  migratedTabs,
                  changed,
                  turnLaunchAttempts,
                  protectedCopies,
                );
                if (tabsToAdd.length === 0 && superseded.size === 0)
                  return relabelFileTabMutations(latestTabs);
                const mergedTabs = [...latestTabs, ...tabsToAdd].filter(
                  ({ id }) => !superseded.has(id),
                );
                const activeTabId =
                  [
                    superseded.get(latest.tabsFile.activeTabId) ??
                      latest.tabsFile.activeTabId,
                    migratedActiveTabId,
                    tabsToAdd[tabsToAdd.length - 1]?.id,
                    mergedTabs[0]?.id,
                  ].find(
                    (candidateId) =>
                      candidateId !== undefined &&
                      candidateId !== '' &&
                      mergedTabs.some((tab) => tab.id === candidateId),
                  ) ?? '';
                const lastActiveEditableChatId = replacedEditableChat(
                  latest.tabsFile.lastActiveEditableChatId,
                  superseded,
                  mergedTabs,
                );
                const lastActiveChatProvider =
                  latest.tabsFile.lastActiveChatProvider ??
                  source.lastActiveChatProvider;
                const mutations: ChatMutation[] = [
                  ...tabsToAdd.map((tab) => ({
                    type: 'tab.created' as const,
                    tab,
                  })),
                  ...[...superseded.keys()].map((tabId) => ({
                    type: 'tab.removed' as const,
                    tabId,
                  })),
                  ...relabelFileTabMutations(mergedTabs),
                  ...(activeTabId !== ''
                    ? [
                        {
                          type: 'tab.active_changed' as const,
                          activeTabId,
                          ...(lastActiveEditableChatId !== undefined
                            ? { lastActiveEditableChatId }
                            : {}),
                          ...(lastActiveChatProvider !== undefined
                            ? { lastActiveChatProvider }
                            : {}),
                        },
                      ]
                    : []),
                ];
                return mutations;
              },
              {
                source: 'migration',
                adhocMigration: {
                  protectedCopies,
                  removal: { source: sourceScope, undo: false },
                },
              },
            );
            return { migratedTabIds: committedTabIds };
          } catch (error) {
            translateAdhocMigrateError(error);
          }
        };

      if (params.admissionId !== undefined) {
        if (!fences.runWithHeldAdmission) throw heldAdmissionUnservedError();
        let heldRun: Promise<CoreChatTabsAdhocMigrateResult> | undefined;
        try {
          heldRun = fences.runWithHeldAdmission(
            params.admissionId,
            holder,
            ordered,
            commitMigration,
          );
        } catch (error) {
          translateAdhocMigrateError(error);
        }
        if (heldRun === undefined) throw admissionLapsedError();
        return heldRun;
      }
      return fences.runAdmitted(ordered[0], () =>
        fences.runAdmitted(ordered[1], commitMigration),
      );
    };

    return runWithCapturedWorktreeKeys(captured.source, () =>
      runWithCapturedWorktreeKeys(captured.destination, run),
    );
  };

  return migrate;
}

export function createDaemonChatAdhocMigrateModule(
  options: DaemonChatAdhocMigrateModuleOptions,
): RuntimeModule {
  const migrate = createDaemonChatAdhocMigrateHandler(options);
  return defineRuntimeModule({
    name: DAEMON_CHAT_ADHOC_MIGRATE_MODULE,
    plane: 'core',
    definitions: {
      queries: {},
      instructions: {
        'core.chat.tabs.adhocMigrate':
          CORE_CHAT_ADHOC_MIGRATE_INSTRUCTION_DEFINITIONS[
            'core.chat.tabs.adhocMigrate'
          ],
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.chat.tabs.adhocMigrate': migrate,
      },
      streams: {},
    },
  });
}
