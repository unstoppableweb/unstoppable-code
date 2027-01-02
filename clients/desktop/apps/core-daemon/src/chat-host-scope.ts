import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  unlink,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { createLabsChoicesBotsGate } from '@canopy/core-runtime/node/bots/labs-gate';
import {
  WORKTREE_REMOVAL_HELD_MESSAGE,
  type WorktreeRemovalSlots,
} from './worktree-removal-slots';
import { createWatcherBotFenceLock } from './watcher-bot-fence';
import { expireAppAdvisorArchives } from '@canopy/core-runtime/node/app-advisor';
import { PrimaryChatProtectedError } from '@canopy/core-runtime/node/chat/host/messaging/primary-chat-protected-error';
import { validateChatScopeIds } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import { pathTailInFolder } from '@canopy/core-runtime/node/path-safety';
import { parseWorkEntryRegistry } from '@canopy/core-runtime/node/work-entries/codec';
import {
  isSavedWorktreeReference,
  readEveryWorktreeRow,
  worktreeIdForSavedReference,
  worktreeIdOfRow,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { CHAT_SCOPE_DELETING_REASON } from '@canopy/core-runtime/node/chat/state/lib/chat-set-model-reducer';
import { stripPendingBind } from '@canopy/core-runtime/node/chat/state/lib/remote-turn-pending-bind';
import type { DaemonWorkflowRecordSealerFactory } from '@canopy/core-runtime/node/vault/workflow-vault-keys';
import type { PinnedChatScopeKey } from '@canopy/core-runtime/node/chat/state/services/chat-state-contracts';
import {
  ChatArchiveAppendPublishedError,
  ChatScopeChatExistsError,
  type ChatStateV2Repository,
} from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  evaluateDaemonStorageWrite,
  evaluateStorageWrite,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  CORE_CHAT_ADHOC_MIGRATE_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_SCOPE_FENCE_TTL_MS,
  CORE_CHAT_SCOPE_GRANTS,
  CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_SCOPE_MAX_ENTRIES,
  CORE_CHAT_SCOPE_READ_ONLY_CODE,
  CORE_CHAT_WORKTREE_FORK_INSTRUCTION_DEFINITIONS,
  CoreWorktreeResidueArchiveManifestSchema,
  CoreChatScopeCaptureParamsSchema,
  CoreChatScopeCopyParamsSchema,
  CoreChatScopeDeletionAbortParamsSchema,
  CoreChatScopeDeletionBeginParamsSchema,
  CoreChatScopeDeletionCompleteParamsSchema,
  CoreChatScopeFlatSplitParamsSchema,
  CoreChatScopeFlushParamsSchema,
  CoreChatScopeImportParamsSchema,
  CoreChatScopeImportTabsParamsSchema,
  CoreChatScopeSetExecutionContextParamsSchema,
  CoreChatScopeSplitParamsSchema,
  CoreChatScopeSplitResultSchema,
  CoreChatScopeSplitUndoParamsSchema,
  CoreChatScopeWorkflowArchiveParamsSchema,
  CoreChatScopeSplitUndoResultSchema,
  CoreChatTabsAdhocMigrateParamsSchema,
  CoreChatTabsForkWorktreeParamsSchema,
  type CanopyCallerDescriptor,
  type CanopyOperationCode,
  type CanopySchemaOutput,
  type CoreChatStorageLocation,
} from '@canopy/protocol/canopy-core';
import {
  classifyChatScopeProject,
  botIdForProjectId,
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  isLegacyWorkflowArchiveScopeId,
  isWorkflowAssistantScopeId,
  PIPELINE_EDITOR_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import { stableStringify } from '@canopy/protocol/plans';
import {
  createDaemonChatAdhocMigrateHandler,
  hasQueuedMessage,
  hasRunningTurn,
  sourceChatRunningError,
  sourceMessageQueuedError,
} from './chat-host-adhoc-migrate';
import {
  REASON_CLOSE_WAITING_MESSAGE,
  holdsUnopenedMessage,
} from './chat-host-archive';
import {
  removeOldBotCopy,
  runFlatChatSplit,
  type FlatSplitParams,
  type FlatSplitResult,
} from './chat-host-flat-split';
import { scopeHoldsStoredQueue } from './chat-host-queue';
import type {
  DaemonWorktreeClosing,
  DaemonWorktreeClosingRequest,
} from './agent-worktree-closing';
import { endDaemonChatCodexBackgroundScope } from './chat-codex-background-work';
import { createDaemonChatWorktreeForkHandler } from './chat-host-worktree-fork';
import { returningChatFiles } from './chat-host-returning-chats';
import {
  CHAT_SCOPE_WRITER_LOCKS_DIRECTORY,
  ChatTurnLaunchAttemptsUnreadableError,
  ChatTurnLaunchAttemptsView,
  StreamClosureCopyRefusalError,
  chatImportStaging,
  confineDaemonChatStagingParent,
  ensureChatWriterLockDirectory,
  guardDaemonChatBotStorage,
  readChatScopeDeletionRecord,
  readChatScopeDeletionRecords,
  removeChatScopeDeletionRecord,
  resolveDaemonChatStorageDirectory,
  withArchiveCaptureWriter,
  type ChatScopeDeletionRecord,
} from './chat-host-ports';
import {
  archivedLibraryChats,
  runWorkflowArchive,
  type WorkflowArchiveParams,
  type WorkflowArchiveResult,
} from './chat-host-workflow-archive';
import {
  assertNoSymlinkChain,
  assertDerivedChatStorageConfined,
  translateChatReadError,
} from './chat-host-reads';
import { chatStorageRefusalError } from './chat-storage-refusals';
import { stopWaitLimit } from './stop-wait-limit';
import {
  createDaemonRepositoryPortS4Members,
  daemonBotStorageAuthority,
  DaemonRepositoryPortRefusalError,
} from './chat-repository-port';

export const DAEMON_CHAT_SCOPE_OPERATIONS = [
  'core.chat.scope.capture',
  'core.chat.scope.copy',
  'core.chat.scope.deletion.abort',
  'core.chat.scope.deletion.begin',
  'core.chat.scope.deletion.complete',
  'core.chat.scope.flatSplit',
  'core.chat.scope.flush',
  'core.chat.scope.import',
  'core.chat.scope.importTabs',
  'core.chat.scope.setExecutionContext',
  'core.chat.scope.split',
  'core.chat.scope.split.undo',
  'core.chat.scope.workflowArchive',
  'core.chat.tabs.adhocMigrate',
  'core.chat.tabs.forkWorktree',
] as const;

export const DAEMON_CHAT_SCOPE_MODULE = 'core.daemon.chat-scope';

export const DAEMON_CHAT_SCOPE_PEER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [CORE_CHAT_SCOPE_GRANTS.host, CORE_CHAT_SCOPE_GRANTS.flush];

export const DAEMON_CHAT_SCOPE_STAGED_ID = 'staged';

const MAX_SOURCE_DEPTH = 32;

export const DAEMON_CHAT_SCOPE_MAX_FENCES = 256;

const MAX_REMEMBERED = 4_096;

type ScopeKey = { readonly projectId: string; readonly worktreeId: string };
type FenceKind = 'service' | 'storage';

type ScopeDefinitions = typeof CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS;
type ScopeParams<Name extends keyof ScopeDefinitions> = CanopySchemaOutput<
  ScopeDefinitions[Name]['params']
>;
type ScopeResult<Name extends keyof ScopeDefinitions> = CanopySchemaOutput<
  ScopeDefinitions[Name]['result']
>;
type FlushParams = ScopeParams<'core.chat.scope.flush'>;
type BeginParams = ScopeParams<'core.chat.scope.deletion.begin'>;
type CompleteParams = ScopeParams<'core.chat.scope.deletion.complete'>;
type AbortParams = ScopeParams<'core.chat.scope.deletion.abort'>;
type FlushResult = ScopeResult<'core.chat.scope.flush'>;
type BeginResult = ScopeResult<'core.chat.scope.deletion.begin'>;
type CompleteResult = ScopeResult<'core.chat.scope.deletion.complete'>;
type AbortResult = ScopeResult<'core.chat.scope.deletion.abort'>;
type CaptureParams = ScopeParams<'core.chat.scope.capture'>;
type ImportParams = ScopeParams<'core.chat.scope.import'>;
type ReturningParams = NonNullable<ImportParams['returning']>;
type CopyParams = ScopeParams<'core.chat.scope.copy'>;
type CaptureResult = ScopeResult<'core.chat.scope.capture'>;
type ImportResult = ScopeResult<'core.chat.scope.import'>;
type CopyResult = ScopeResult<'core.chat.scope.copy'>;
type ImportTabsParams = ScopeParams<'core.chat.scope.importTabs'>;
type ImportTabsResult = ScopeResult<'core.chat.scope.importTabs'>;
type SplitParams = ScopeParams<'core.chat.scope.split'>;
type SplitResult = ScopeResult<'core.chat.scope.split'>;
type SplitUndoParams = ScopeParams<'core.chat.scope.split.undo'>;
type SplitUndoResult = ScopeResult<'core.chat.scope.split.undo'>;
type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type CopiedChatFiles = Parameters<ChatStateV2Repository['copyChats']>[2];
type CopiedChatTab = CopiedChatFiles['tabsFile']['tabs'][number];

function lifecycleKey(scope: ScopeKey): string {
  return `${scope.projectId}\u0000${scope.worktreeId}`;
}

export function chatScopeStorageIdentity(scope: ScopeKey): string {
  try {
    return resolveDaemonChatStorageDirectory(scope.projectId, scope.worktreeId);
  } catch (error) {
    throw chatScopeStorageUnresolvedError(error);
  }
}

export function sameChatScope(a: ScopeKey, b: ScopeKey): boolean {
  if (a.projectId === b.projectId && a.worktreeId === b.worktreeId) return true;
  try {
    return chatScopeStorageIdentity(a) === chatScopeStorageIdentity(b);
  } catch {
    return false;
  }
}

export function chatScopeStorageUnresolvedError(
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: 'core.chat.scope.storageUnresolved',
      message: 'The chat scope storage could not be resolved.',
      retry: { kind: 'never' },
    },
    cause,
  );
}

class ImportTabsHeldError extends Error {
  public constructor(
    public readonly chatIds: readonly string[],
    public readonly heldAs: Readonly<Record<string, string>>,
  ) {
    super('The chat scope already holds a chat the operation names.');
    this.name = 'ImportTabsHeldError';
  }
}

function scopeError(
  kind: 'failed_precondition' | 'not_found' | 'resource_exhausted',
  code: `core.${string}.${string}`,
  message: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    code,
    message,
    retry: { kind: 'never' },
  });
}

export function chatScopeDeletingError(
  message = 'The chat scope is being deleted.',
): CanopyOperationError {
  return scopeError('failed_precondition', 'core.chat.scope.deleting', message);
}

function fenceNotFound(): CanopyOperationError {
  return scopeError(
    'not_found',
    'core.chat.scope.fenceNotFound',
    'No such deletion fence is held.',
  );
}

function leaseExpired(): CanopyOperationError {
  return scopeError(
    'failed_precondition',
    'core.chat.scope.leaseExpired',
    'The deletion fence expired before this call.',
  );
}

function tooLarge(): CanopyOperationError {
  return scopeError(
    'resource_exhausted',
    'core.chat.scope.tooLarge',
    `The chat scope holds more than ${CORE_CHAT_SCOPE_MAX_ENTRIES} chats and archive entries.`,
  );
}

function unavailable(
  reason: string,
  message: string,
  details: Record<string, string> = {},
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message,
    details: { reason, ...details },
    retry: { kind: 'never' },
  });
}

function invalid(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    message,
    retry: { kind: 'never' },
  });
}

function isRepositoryDeletingError(error: unknown): boolean {
  return (
    error instanceof Error && error.message === 'Chat scope is being deleted'
  );
}

function callerOf(caller: CanopyCallerDescriptor): string {
  return JSON.stringify([
    caller.principalId,
    caller.clientInstanceId,
    caller.authorityId,
  ]);
}

export function chatScopeHolderOf(context: CanopyHandlerContext): string {
  return JSON.stringify([
    callerOf(context.caller),
    context.lease?.leaseId ?? null,
  ]);
}

function holderOf(context: CanopyHandlerContext): string {
  return chatScopeHolderOf(context);
}

function turnLive(stopped: boolean): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message: stopped
      ? 'A chat turn here was told to stop but is still running. Try again once it has stopped.'
      : 'A chat turn is still running in this scope.',
    details: { reason: 'turn_live' },
    retry: { kind: 'never' },
  });
}

function agentsLeft(programs: readonly string[]): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: `An agent process here was told to stop but is still running: ${programs.join(', ')}. Quit it, then try again.`,
    details: { reason: 'agent_process_left' },
    retry: { kind: 'same_request' },
  });
}

function fencesClosed(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: 'The chat scope fences are closed.',
    retry: { kind: 'never' },
  });
}

export const DELETION_REPLAY_RETRY_BASE_MS = 1_000;
export const DELETION_REPLAY_RETRY_MAX_MS = 60_000;
const DELETION_REPLAY_CONCURRENCY = 2;
const DELETION_REPLAY_WAIT_MS = 2_000;

function logScopeError(message: string, error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}: ${detail}\n`);
}

interface LiveTurn {
  readonly chatId: string;
  readonly settled: Promise<unknown>;
  readonly stop: () => unknown;
  readonly withdraw?: () => boolean;
}

interface StoppableRun<Run> extends Pick<LiveTurn, 'chatId' | 'withdraw'> {
  readonly stop: (run: Run) => unknown;
}

interface AdmittedCommand {
  readonly key: string | undefined;
  readonly outer: AdmittedCommand | undefined;
  open: boolean;
}

export const DAEMON_CHAT_SCOPE_TURN_TEARDOWN_MS = 20_000;

interface Fence {
  readonly id: string;
  readonly scope: ScopeKey;
  readonly key: string;
  readonly kind: FenceKind;
  readonly holder: string;
  readonly leaseId: string | undefined;
  readonly ttlMs: number;
  expiresAtMs: number;
  readonly revision: number;
  timer?: ReturnType<typeof setTimeout>;
  releaseStorage?: () => void;
  storageEnded?: Promise<void>;
  renewed?: boolean;
  releaseHold?: () => void;
  reopenToAgents?: () => void;
}

export interface ChatScopeFenceRegistryOptions {
  readonly closeAgents?: (
    scope: ScopeKey,
    options: Pick<DaemonWorktreeClosingRequest, 'stopsWork' | 'stopTurns'>,
  ) => Promise<DaemonWorktreeClosing>;
  readonly now?: () => number;
  readonly onError?: (error: unknown, context: string) => void;
  readonly storageIdentity?: (scope: ScopeKey) => string;
  readonly queueDeletion?: (
    scope: ScopeKey,
    storageIdentity: string,
  ) => ChatScopeQueueDeletion;
}

export interface ChatScopeQueueDeletion {
  commit(outcome: { readonly chatsRemoved: boolean }): void | Promise<void>;
  rollback(): void;
}

export interface ChatScopeFenceEnding {
  readonly chatsRemoved?: boolean;
}

interface QueueDeletionRecord {
  readonly deletion: ChatScopeQueueDeletion;
  fences: number;
  completed: boolean;
  chatsRemoved: boolean;
  settling?: Promise<void>;
}

function queueDiscardFailed(cause: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'internal',
      code: 'core.chat.scope.queueNotDiscarded',
      message: "The chat scope's queued messages were not discarded.",
      retry: { kind: 'never' },
    },
    cause,
  );
}

export class ChatScopeQueueDiscardUncertainError extends Error {
  constructor(readonly failure: unknown) {
    super('The chat scope queue discard may have applied.');
    this.name = 'ChatScopeQueueDiscardUncertainError';
  }
}

function queueDiscardUncertain(cause: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'internal',
      message: "The chat scope's queued messages may not have been discarded.",
      retry: { kind: 'never' },
    },
    cause,
  );
}

interface HeldAdmission {
  readonly id: string;
  readonly holder: string;
  readonly leaseId: string | undefined;
  readonly scopes: readonly ScopeKey[];
  readonly slots: readonly (string | undefined)[];
  claimed: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

const DEFAULT_HELD_ADMISSION_TTL_MS = 60_000;
const MAX_HELD_ADMISSION_TTL_MS = 120_000;
const MAX_HELD_ADMISSIONS = 256;

function sameAdmissionScopes(
  expected: readonly ScopeKey[],
  actual: readonly ScopeKey[],
): boolean {
  if (expected.length !== actual.length) return false;
  return expected.every(
    (scope, index) =>
      scope.projectId === actual[index]?.projectId &&
      scope.worktreeId === actual[index]?.worktreeId,
  );
}

export class ChatScopeFenceRegistry {
  private readonly now: () => number;
  private readonly onError: (error: unknown, context: string) => void;
  private readonly keyOf: (scope: ScopeKey) => string;
  private readonly beginQueueDeletion:
    | ((scope: ScopeKey, storageIdentity: string) => ChatScopeQueueDeletion)
    | undefined;
  private readonly closeAgents: ChatScopeFenceRegistryOptions['closeAgents'];
  private readonly queueDeletions = new Map<string, QueueDeletionRecord>();
  private readonly settlings = new Set<Promise<void>>();
  private readonly claimEnds = new Map<
    string,
    { readonly ended: Promise<void>; readonly resolve: () => void }
  >();
  private readonly fences = new Map<string, Fence>();
  private readonly captures = new Map<
    string,
    { fence: Fence; done: Promise<void> }
  >();
  private readonly held = new Map<string, number>();
  private readonly admitted = new Map<string, number>();
  private readonly drainWaiters = new Map<string, Set<() => void>>();
  private readonly command = new AsyncLocalStorage<AdmittedCommand>();
  private readonly heldAdmissions = new Map<string, HeldAdmission>();
  private readonly expired = new Map<string, string>();
  private readonly claimed = new Set<string>();
  private readonly liveTurns = new Map<string, number>();
  private readonly liveRuns = new Map<string, Set<LiveTurn>>();
  private unresolvedAdmitted = 0;
  private unresolvedTurns = 0;
  private readonly unresolvedDrainWaiters = new Set<() => void>();
  private disposed = false;
  private opening = 0;
  private readonly replayClosed = new Set<string>();
  private readonly disposers = new Set<() => void>();

  constructor(options: ChatScopeFenceRegistryOptions = {}) {
    this.now = options.now ?? Date.now;
    this.onError = options.onError ?? ((): void => undefined);
    this.keyOf = options.storageIdentity ?? lifecycleKey;
    this.pinsStorage = options.storageIdentity !== undefined;
    this.beginQueueDeletion = options.queueDeletion;
    this.closeAgents = options.closeAgents;
  }

  private readonly pinsStorage: boolean;

  pinnedScope(fence: Fence): PinnedChatScopeKey {
    return this.pinsStorage
      ? { ...fence.scope, storageDirectory: fence.key }
      : fence.scope;
  }

  private tryKey(scope: ScopeKey): string | undefined {
    try {
      return this.keyOf(scope);
    } catch {
      return undefined;
    }
  }

  isFenced(scope: ScopeKey): boolean {
    const key = this.tryKey(scope);
    if (key === undefined) return this.held.size > 0;
    return (this.held.get(key) ?? 0) > 0;
  }

  refusesCommand(scope: ScopeKey): boolean {
    return this.isFenced(scope) && !this.runsAdmitted(this.tryKey(scope));
  }

  isStorageFenced(scope: ScopeKey): boolean {
    const key = this.tryKey(scope);
    for (const fence of this.fences.values())
      if ((key === undefined || fence.key === key) && fence.kind === 'storage')
        return true;
    return false;
  }

  size(): number {
    return this.fences.size;
  }

  fencedRevision(scope: ScopeKey): number {
    const key = this.keyOf(scope);
    let revision = 0;
    for (const fence of this.fences.values())
      if (fence.key === key) revision = Math.max(revision, fence.revision);
    return revision;
  }

  private heldByOther(key: string, holder: string): boolean {
    let own = 0;
    for (const fence of this.fences.values())
      if (fence.key === key && fence.holder === holder) own += 1;
    return (this.held.get(key) ?? 0) > own;
  }

  closeForReplay(key: string): void {
    if (this.disposed || this.replayClosed.has(key)) return;
    this.replayClosed.add(key);
    this.held.set(key, (this.held.get(key) ?? 0) + 1);
  }

  reopenAfterReplay(key: string): void {
    if (this.replayClosed.delete(key)) this.release(key);
  }

  private closedTo(key: string): boolean {
    return (this.held.get(key) ?? 0) > 0;
  }

  private anyClosed(): boolean {
    return this.held.size > 0;
  }

  private runsAdmitted(key: string | undefined): boolean {
    for (
      let command = this.command.getStore();
      command;
      command = command.outer
    )
      if (command.open && command.key === key) return true;
    return false;
  }

  private async asCommand<T>(
    key: string | undefined,
    run: () => Promise<T>,
  ): Promise<T> {
    const command: AdmittedCommand = {
      key,
      outer: this.command.getStore(),
      open: true,
    };
    try {
      return await this.command.run(command, run);
    } finally {
      command.open = false;
    }
  }

  onDispose(dispose: () => void): void {
    if (this.disposed) dispose();
    else this.disposers.add(dispose);
  }

  async admitTurn<Run extends { readonly settled: Promise<unknown> }>(
    scope: ScopeKey,
    start: () => Promise<Run>,
    live?: StoppableRun<Run>,
  ): Promise<Run> {
    const key = this.tryKey(scope);
    if (key === undefined) {
      if (this.anyClosed()) throw chatScopeStorageUnresolvedError();
    } else if (this.closedTo(key)) throw chatScopeDeletingError();
    return this.countTurn(key, start, live);
  }

  private async countTurn<Run extends { readonly settled: Promise<unknown> }>(
    key: string | undefined,
    start: () => Promise<Run>,
    stoppable?: StoppableRun<Run>,
  ): Promise<Run> {
    let settle: () => void;
    if (key === undefined) {
      this.unresolvedTurns += 1;
      settle = (): void => {
        this.unresolvedTurns -= 1;
      };
    } else {
      this.liveTurns.set(key, (this.liveTurns.get(key) ?? 0) + 1);
      settle = (): void => {
        const remaining = (this.liveTurns.get(key) ?? 1) - 1;
        if (remaining > 0) this.liveTurns.set(key, remaining);
        else this.liveTurns.delete(key);
      };
    }
    let run: Run;
    try {
      run = await start();
    } catch (error) {
      settle();
      throw error;
    }
    if (key !== undefined && stoppable) {
      const { chatId, stop, withdraw } = stoppable;
      const live: LiveTurn = {
        chatId,
        settled: run.settled,
        stop: () => stop(run),
        ...(withdraw && { withdraw }),
      };
      const runs = this.liveRuns.get(key) ?? new Set<LiveTurn>();
      runs.add(live);
      this.liveRuns.set(key, runs);
      const forget = (): void => {
        runs.delete(live);
        if (runs.size === 0 && this.liveRuns.get(key) === runs)
          this.liveRuns.delete(key);
      };
      void run.settled.then(forget, forget);
    }
    void run.settled.then(settle, settle);
    return run;
  }

  trackTurn(scope: ScopeKey, turn: LiveTurn): boolean {
    const key = this.tryKey(scope);
    const closed = key === undefined ? this.anyClosed() : this.closedTo(key);
    if (closed && !this.runsAdmitted(key)) return false;
    void this.countTurn(key, () => Promise.resolve(turn), {
      ...turn,
      stop: (run) => run.stop(),
    });
    return true;
  }

  private async teardownLiveTurns(
    key: string,
    boundMs: number,
    chatIds?: ReadonlySet<string>,
  ): Promise<boolean> {
    const live = [...(this.liveRuns.get(key) ?? [])].filter(
      ({ chatId }) => chatIds?.has(chatId) !== false,
    );
    if (live.length === 0) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, boundMs);
      timer.unref?.();
    });
    let failed = 0;
    for (const turn of live)
      void Promise.resolve()
        .then(() => turn.stop())
        .catch((error: unknown) => {
          failed += 1;
          this.onError(error, 'chat-scope:turn-teardown');
        });
    try {
      await Promise.race([
        Promise.allSettled(live.map((turn) => turn.settled)),
        bound,
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    return failed < live.length;
  }

  private arm(fence: Fence): void {
    if (fence.timer) clearTimeout(fence.timer);
    fence.expiresAtMs = this.now() + fence.ttlMs;
    const timer = setTimeout(() => {
      void this.end(fence.id, 'expired').catch((error: unknown) => {
        this.onError(error, 'chat-scope:expire');
      });
    }, fence.ttlMs);
    timer.unref?.();
    fence.timer = timer;
  }

  leaseEnded(leaseId: string): void {
    for (const admission of [...this.heldAdmissions.values()]) {
      if (admission.leaseId === leaseId && !admission.claimed) {
        this.releaseAdmission(admission.id);
      }
    }
    for (const fence of [...this.fences.values()])
      if (
        fence.leaseId === leaseId &&
        !this.claimed.has(fence.id) &&
        fence.renewed !== true
      )
        void this.end(fence.id, 'aborted').catch((error: unknown) => {
          this.onError(error, 'chat-scope:lease-ended');
        });
  }

  acquireAdmission(
    scopes: readonly ScopeKey[],
    options: {
      readonly holder: string;
      readonly leaseId?: string | undefined;
      readonly ttlMs?: number;
    },
  ): { readonly admissionId: string; readonly expiresAtMs: number } {
    if (this.disposed) throw fencesClosed();
    if (this.heldAdmissions.size >= MAX_HELD_ADMISSIONS) {
      throw new CanopyOperationError({
        kind: 'resource_exhausted',
        message: 'Too many chat migration admissions are held.',
        retry: {
          kind: 'after_refresh',
          resource: 'core.chat.tabs.adhocMigrate',
        },
      });
    }
    const rawTtl = options.ttlMs ?? DEFAULT_HELD_ADMISSION_TTL_MS;
    const ttlMs = Math.min(
      MAX_HELD_ADMISSION_TTL_MS,
      Math.max(10, Math.trunc(rawTtl)),
    );
    const acquiredSlots: Array<string | undefined> = [];
    try {
      for (const scope of scopes) {
        const key = this.tryKey(scope);
        if (key === undefined) {
          if (this.anyClosed()) throw chatScopeStorageUnresolvedError();
          this.unresolvedAdmitted += 1;
          acquiredSlots.push(undefined);
        } else {
          if (this.closedTo(key)) throw chatScopeDeletingError();
          this.admitted.set(key, (this.admitted.get(key) ?? 0) + 1);
          acquiredSlots.push(key);
        }
      }
    } catch (error) {
      this.releaseAdmissionSlots(acquiredSlots);
      throw error;
    }
    const id = randomUUID();
    const expiresAtMs = this.now() + ttlMs;
    const timer = setTimeout(() => {
      this.releaseAdmission(id);
    }, ttlMs);
    timer.unref?.();
    this.heldAdmissions.set(id, {
      id,
      holder: options.holder,
      leaseId: options.leaseId,
      scopes: scopes.map(({ projectId, worktreeId }) => ({
        projectId,
        worktreeId,
      })),
      slots: acquiredSlots,
      claimed: false,
      timer,
    });
    return { admissionId: id, expiresAtMs };
  }

  releaseHeldAdmission(
    admissionId: string,
    holder: string,
  ): 'released' | 'unknown' | 'claimed' | 'not_holder' {
    const entry = this.heldAdmissions.get(admissionId);
    if (!entry) return 'unknown';
    if (entry.holder !== holder) return 'not_holder';
    if (entry.claimed) return 'claimed';
    return this.releaseAdmission(admissionId, holder) ? 'released' : 'unknown';
  }

  releaseAdmission(admissionId: string, holder?: string): boolean {
    const entry = this.heldAdmissions.get(admissionId);
    if (!entry || entry.claimed) return false;
    if (holder !== undefined && entry.holder !== holder) return false;
    this.heldAdmissions.delete(admissionId);
    if (entry.timer) clearTimeout(entry.timer);
    delete entry.timer;
    this.releaseAdmissionSlots(entry.slots);
    return true;
  }

  runWithHeldAdmission<T>(
    admissionId: string,
    holder: string,
    scopes: readonly ScopeKey[],
    run: () => Promise<T>,
  ): Promise<T> | undefined {
    const entry = this.heldAdmissions.get(admissionId);
    if (!entry) return undefined;
    if (entry.holder !== holder) {
      throw new CanopyOperationError({
        kind: 'permission_denied',
        message: 'The chat migration admission belongs to another caller.',
        retry: { kind: 'never' },
      });
    }
    if (entry.claimed || !sameAdmissionScopes(entry.scopes, scopes)) {
      throw invalid(
        'The chat migration admission does not match this migration.',
      );
    }
    entry.claimed = true;
    if (entry.timer) clearTimeout(entry.timer);
    delete entry.timer;
    return (async (): Promise<T> => {
      try {
        return await run();
      } finally {
        this.heldAdmissions.delete(admissionId);
        this.releaseAdmissionSlots(entry.slots);
      }
    })();
  }

  private releaseAdmissionSlots(slots: readonly (string | undefined)[]): void {
    for (const key of slots) {
      if (key === undefined) {
        this.unresolvedAdmitted = Math.max(0, this.unresolvedAdmitted - 1);
        if (this.unresolvedAdmitted === 0) {
          const waiters = [...this.unresolvedDrainWaiters];
          this.unresolvedDrainWaiters.clear();
          waiters.forEach((resolve) => resolve());
        }
      } else {
        const remaining = (this.admitted.get(key) ?? 1) - 1;
        if (remaining > 0) this.admitted.set(key, remaining);
        else {
          this.admitted.delete(key);
          const waiters = this.drainWaiters.get(key);
          this.drainWaiters.delete(key);
          waiters?.forEach((resolve) => resolve());
        }
      }
    }
  }

  async runAdmitted<T>(scope: ScopeKey, run: () => Promise<T>): Promise<T> {
    const key = this.tryKey(scope);
    if (key === undefined) {
      if (this.anyClosed() && !this.runsAdmitted(key))
        throw chatScopeStorageUnresolvedError();
      this.unresolvedAdmitted += 1;
      try {
        return await this.asCommand(key, run);
      } finally {
        this.unresolvedAdmitted -= 1;
        if (this.unresolvedAdmitted === 0) {
          const waiters = [...this.unresolvedDrainWaiters];
          this.unresolvedDrainWaiters.clear();
          waiters.forEach((resolve) => resolve());
        }
      }
    }
    return this.runAdmittedUnder(key, run);
  }

  private async runAdmittedUnder<T>(
    key: string,
    run: () => Promise<T>,
  ): Promise<T> {
    if (this.closedTo(key) && !this.runsAdmitted(key))
      throw chatScopeDeletingError();
    this.admitted.set(key, (this.admitted.get(key) ?? 0) + 1);
    try {
      return await this.asCommand(key, run);
    } finally {
      const remaining = (this.admitted.get(key) ?? 1) - 1;
      if (remaining > 0) this.admitted.set(key, remaining);
      else {
        this.admitted.delete(key);
        const waiters = this.drainWaiters.get(key);
        this.drainWaiters.delete(key);
        waiters?.forEach((resolve) => resolve());
      }
    }
  }

  private async waitForDrain(key: string): Promise<void> {
    if (this.admitted.has(key))
      await new Promise<void>((resolve) => {
        const waiters = this.drainWaiters.get(key) ?? new Set<() => void>();
        waiters.add(resolve);
        this.drainWaiters.set(key, waiters);
      });
    if (this.unresolvedAdmitted > 0)
      await new Promise<void>((resolve) => {
        this.unresolvedDrainWaiters.add(resolve);
      });
  }

  private release(key: string): void {
    const remaining = (this.held.get(key) ?? 1) - 1;
    if (remaining > 0) this.held.set(key, remaining);
    else this.held.delete(key);
  }

  private rememberExpired(fence: Fence): void {
    this.expired.set(fence.id, fence.holder);
    for (const oldest of this.expired.keys()) {
      if (this.expired.size <= MAX_REMEMBERED) break;
      this.expired.delete(oldest);
    }
  }

  async begin(
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    kind: FenceKind,
    ttlMs: number,
    holder: string,
    admission: {
      readonly leaseId?: string | undefined;
      readonly signal?: AbortSignal;
      readonly teardownLiveTurns?: boolean;
    } = {},
  ): Promise<{ fenceId: string; expiresAtMs: number }> {
    if (this.disposed) throw fencesClosed();
    if (
      !Number.isInteger(ttlMs) ||
      ttlMs < CORE_CHAT_SCOPE_FENCE_TTL_MS.min ||
      ttlMs > CORE_CHAT_SCOPE_FENCE_TTL_MS.max
    )
      throw invalid('The fence lifetime is out of range.');
    if (this.fences.size + this.opening >= DAEMON_CHAT_SCOPE_MAX_FENCES)
      throw new CanopyOperationError({
        kind: 'resource_exhausted',
        message: 'Too many chat scope deletion fences are held.',
        retry: { kind: 'never' },
      });
    const key = this.keyOf(scope);
    const turnIsLive = (): boolean =>
      (this.liveTurns.get(key) ?? 0) > 0 || this.unresolvedTurns > 0;
    if (admission.teardownLiveTurns !== true && turnIsLive())
      throw turnLive(false);
    this.held.set(key, (this.held.get(key) ?? 0) + 1);
    this.opening += 1;
    const fence: {
      -readonly [K in keyof Fence]: Fence[K];
    } = {
      id: randomUUID(),
      scope: { projectId: scope.projectId, worktreeId: scope.worktreeId },
      key,
      kind,
      holder,
      leaseId: admission.leaseId,
      ttlMs,
      expiresAtMs: 0,
      revision: 0,
    };
    const stillWanted = (): void => {
      if (this.disposed) throw fencesClosed();
      admission.signal?.throwIfAborted();
    };
    try {
      await this.waitForDrain(key);
      await this.captures.get(key)?.done;
      stillWanted();
      let stopped = false;
      if (admission.teardownLiveTurns === true) {
        stopped = await this.teardownLiveTurns(
          key,
          Math.min(ttlMs, DAEMON_CHAT_SCOPE_TURN_TEARDOWN_MS),
        );
        stillWanted();
      }
      if (turnIsLive()) throw turnLive(stopped);
      if (admission.teardownLiveTurns === true) {
        await endDaemonChatCodexBackgroundScope(scope);
        stillWanted();
      }
      if (kind === 'service') {
        const closing = await this.closeAgents?.(scope, {
          stopsWork: admission.teardownLiveTurns === true,
          stopTurns: (other, chatIds) =>
            this.teardownLiveTurns(
              this.keyOf(other),
              DAEMON_CHAT_SCOPE_TURN_TEARDOWN_MS,
              chatIds,
            ),
        });
        if (closing?.state === 'working')
          throw turnLive(admission.teardownLiveTurns === true);
        if (closing?.state === 'left') throw agentsLeft(closing.programs);
        fence.reopenToAgents = closing?.release;
        stillWanted();
      }
      const fenced = await Promise.resolve()
        .then(() => repository.holdFencedRevision(scope))
        .catch(() => ({ revision: 0, release: undefined }));
      fence.revision = fenced.revision;
      fence.releaseHold = fenced.release;
      if (kind === 'storage') {
        let releaseStorage!: () => void;
        const released = new Promise<void>((resolve) => {
          releaseStorage = resolve;
        });
        let entered!: () => void;
        const inside = new Promise<void>((resolve) => {
          entered = resolve;
        });
        if (this.keyOf(scope) !== key) throw chatScopeStorageUnresolvedError();
        const storageEnded = repository.runWithScopeDeletion(
          this.pinnedScope(fence),
          () => {
            entered();
            return released;
          },
        );
        fence.releaseStorage = releaseStorage;
        fence.storageEnded = storageEnded.catch((error: unknown) => {
          this.onError(error, 'chat-scope:storage-fence');
        });
        await Promise.race([inside, storageEnded]);
      }
      stillWanted();
      for (
        let settling = this.queueDeletions.get(key)?.settling;
        settling;
        settling = this.queueDeletions.get(key)?.settling
      ) {
        await settling;
        stillWanted();
      }
      const queued = this.queueDeletions.get(key);
      if (queued) queued.fences += 1;
      else if (this.beginQueueDeletion)
        this.queueDeletions.set(key, {
          deletion: this.beginQueueDeletion(fence.scope, key),
          fences: 1,
          completed: true,
          chatsRemoved: false,
        });
    } catch (error) {
      try {
        fence.releaseStorage?.();
        await fence.storageEnded;
      } finally {
        fence.releaseHold?.();
        fence.reopenToAgents?.();
        this.release(key);
      }
      throw error;
    } finally {
      this.opening -= 1;
    }
    this.arm(fence);
    this.fences.set(fence.id, fence);
    return { fenceId: fence.id, expiresAtMs: fence.expiresAtMs };
  }

  async get(
    fenceId: string,
    holder: string,
    expiredCode: boolean,
  ): Promise<Fence> {
    const fence = this.fences.get(fenceId);
    if (fence && fence.holder === holder) {
      if (this.claimed.has(fenceId) || this.now() < fence.expiresAtMs)
        return fence;
      await this.end(fenceId, 'expired').catch(() => undefined);
    }
    if (expiredCode && this.expired.get(fenceId) === holder)
      throw leaseExpired();
    throw fenceNotFound();
  }

  async take(
    fenceId: string,
    holder: string,
    expiredCode: boolean,
  ): Promise<Fence> {
    const fence = await this.get(fenceId, holder, expiredCode);
    if (
      this.disposed ||
      this.fences.get(fenceId) !== fence ||
      this.claimed.has(fenceId)
    )
      throw fenceNotFound();
    if (expiredCode && this.captures.has(fence.key))
      throw chatScopeDeletingError();
    this.claimed.add(fenceId);
    let resolve!: () => void;
    const ended = new Promise<void>((done) => {
      resolve = done;
    });
    this.claimEnds.set(fenceId, { ended, resolve });
    if (fence.timer) clearTimeout(fence.timer);
    delete fence.timer;
    return fence;
  }

  assertWipeStorage(fence: Fence): void {
    if (this.keyOf(fence.scope) !== fence.key)
      throw chatScopeStorageUnresolvedError();
    for (const other of this.fences.values())
      if (
        other.key !== fence.key &&
        other.scope.projectId === fence.scope.projectId &&
        other.scope.worktreeId === fence.scope.worktreeId
      )
        throw chatScopeStorageUnresolvedError();
  }

  async flushAdmission(
    scope: ScopeKey,
    holder: string,
    fenceId: string | undefined,
  ): Promise<{ allowDuringScopeDeletion: boolean }> {
    const key = this.keyOf(scope);
    if (fenceId === undefined) {
      if (this.closedTo(key)) throw chatScopeDeletingError();
      return { allowDuringScopeDeletion: false };
    }
    const fence = await this.proveHeld(scope, holder, fenceId);
    if (fence.key !== key) throw fenceNotFound();
    return { allowDuringScopeDeletion: true };
  }

  private async proveHeld(
    scope: ScopeKey,
    holder: string,
    fenceId: string,
  ): Promise<Fence> {
    const fence = await this.get(fenceId, holder, true);
    if (
      fence.scope.projectId !== scope.projectId ||
      fence.scope.worktreeId !== scope.worktreeId
    )
      throw fenceNotFound();
    if (this.heldByOther(fence.key, holder)) throw chatScopeDeletingError();
    return fence;
  }

  async renewHeld(
    scope: ScopeKey,
    holder: string,
    fenceId: string,
  ): Promise<Fence> {
    const fence = await this.proveHeld(scope, holder, fenceId);
    if (!this.claimed.has(fence.id) && this.fences.get(fence.id) === fence) {
      this.arm(fence);
      fence.renewed = true;
    }
    return fence;
  }

  resolvesToPinned(fence: Fence): boolean {
    return this.tryKey(fence.scope) === fence.key;
  }

  async withArchiveCapture<T>(
    fence: Fence,
    run: (guard: {
      readonly check: () => void;
      readonly beforePublish: () => void;
    }) => Promise<T>,
  ): Promise<T> {
    let selected = false;
    const check = (): void => {
      if (selected) return;
      if (
        this.disposed ||
        this.fences.get(fence.id) !== fence ||
        this.claimed.has(fence.id)
      )
        throw fenceNotFound();
      if (this.now() >= fence.expiresAtMs) throw leaseExpired();
      if (this.heldByOther(fence.key, fence.holder))
        throw chatScopeDeletingError();
      this.assertWipeStorage(fence);
    };
    const beforePublish = (): void => {
      check();
      selected = true;
    };
    check();
    if (this.captures.has(fence.key)) throw chatScopeDeletingError();
    let release!: () => void;
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.captures.set(fence.key, { fence, done });
    try {
      const result = await run({ check, beforePublish });
      check();
      return result;
    } finally {
      this.captures.delete(fence.key);
      release();
    }
  }

  async admitScopeWrite<T>(
    scope: ScopeKey,
    holder: string,
    fenceId: string | undefined,
    run: (admission: { allowDuringScopeDeletion: boolean }) => Promise<T>,
  ): Promise<T> {
    const key = this.keyOf(scope);
    if (fenceId !== undefined)
      return run(await this.flushAdmission(scope, holder, fenceId));
    return this.runAdmittedUnder(key, () =>
      run({ allowDuringScopeDeletion: false }),
    );
  }

  async end(
    fenceId: string,
    why: 'completed' | 'failed' | 'aborted' | 'expired' | 'closed',
    ending: ChatScopeFenceEnding = {},
  ): Promise<void> {
    const fence = this.fences.get(fenceId);
    if (!fence) {
      this.resolveClaim(fenceId);
      return;
    }
    if ((why === 'expired' || why === 'closed') && this.claimed.has(fenceId))
      return;
    this.fences.delete(fenceId);
    this.claimed.delete(fenceId);
    if (fence.timer) clearTimeout(fence.timer);
    if (why === 'expired') this.rememberExpired(fence);
    const capture = this.captures.get(fence.key);
    if (capture?.fence === fence) {
      this.settlings.add(capture.done);
      await capture.done;
      this.settlings.delete(capture.done);
    }
    try {
      await this.settleQueueDeletion(fence.key, why === 'completed', ending);
    } finally {
      try {
        fence.releaseStorage?.();
        await fence.storageEnded;
      } finally {
        fence.releaseHold?.();
        fence.reopenToAgents?.();
        this.release(fence.key);
        this.resolveClaim(fenceId);
      }
    }
  }

  private resolveClaim(fenceId: string): void {
    const claim = this.claimEnds.get(fenceId);
    this.claimEnds.delete(fenceId);
    claim?.resolve();
  }

  private async settleQueueDeletion(
    key: string,
    completed: boolean,
    ending: ChatScopeFenceEnding,
  ): Promise<void> {
    const queued = this.queueDeletions.get(key);
    if (!queued || queued.settling) return;
    if (!completed) queued.completed = false;
    if (ending.chatsRemoved) queued.chatsRemoved = true;
    queued.fences -= 1;
    if (queued.fences > 0) {
      if (ending.chatsRemoved)
        try {
          await queued.deletion.commit({ chatsRemoved: true });
        } catch (error) {
          this.onError(error, 'chat-scope:queue-deletion');
        }
      return;
    }
    const settle = async (): Promise<void> => {
      try {
        if (queued.completed || queued.chatsRemoved)
          await queued.deletion.commit({
            chatsRemoved: queued.chatsRemoved,
          });
        else queued.deletion.rollback();
      } finally {
        if (this.queueDeletions.get(key) === queued)
          this.queueDeletions.delete(key);
      }
    };
    const settling = settle();
    const settled = settling.then(
      () => undefined,
      () => undefined,
    );
    queued.settling = settled;
    this.settlings.add(settled);
    void settled.then(() => this.settlings.delete(settled));
    try {
      await settling;
    } catch (error) {
      this.onError(error, 'chat-scope:queue-deletion');
      throw error instanceof ChatScopeQueueDiscardUncertainError
        ? queueDiscardUncertain(error)
        : queueDiscardFailed(error);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const admissionId of [...this.heldAdmissions.keys()]) {
      this.releaseAdmission(admissionId);
    }
    const disposers = [...this.disposers];
    this.disposers.clear();
    for (const dispose of disposers)
      try {
        dispose();
      } catch (error) {
        this.onError(error, 'chat-scope:dispose');
      }
    await Promise.all(
      [...this.fences.keys()]
        .filter((id) => !this.claimed.has(id))
        .map((id) =>
          this.end(id, 'closed').catch((error: unknown) => {
            this.onError(error, 'chat-scope:dispose');
          }),
        ),
    );
    while (this.claimEnds.size > 0 || this.settlings.size > 0)
      await Promise.all([
        ...[...this.claimEnds.values()].map(({ ended }) => ended),
        ...this.settlings,
      ]);
  }

  async runExclusiveRollback<T>(
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    operation: (pinned: PinnedChatScopeKey) => Promise<T>,
  ): Promise<T> {
    if (this.disposed) throw fencesClosed();
    const key = this.keyOf(scope);
    if (this.closedTo(key)) throw chatScopeDeletingError();
    this.held.set(key, (this.held.get(key) ?? 0) + 1);
    const run = (async (): Promise<T> => {
      try {
        await this.waitForDrain(key);
        await this.captures.get(key)?.done;
        await Promise.all(
          [...(this.liveRuns.get(key) ?? [])].map(
            async ({ withdraw, settled }) => {
              if (withdraw?.() === true) await settled;
            },
          ),
        );
        if (this.disposed) throw fencesClosed();
        if (this.keyOf(scope) !== key) throw chatScopeStorageUnresolvedError();
        const pinned: PinnedChatScopeKey = this.pinsStorage
          ? {
              projectId: scope.projectId,
              worktreeId: scope.worktreeId,
              storageDirectory: key,
            }
          : { projectId: scope.projectId, worktreeId: scope.worktreeId };
        return await repository.runWithScopeDeletion(pinned, () =>
          operation(pinned),
        );
      } finally {
        this.release(key);
      }
    })();
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.settlings.add(settled);
    try {
      return await run;
    } finally {
      this.settlings.delete(settled);
    }
  }
}

export async function discardScopeQueue(
  dataRoot: string,
  ownership: readonly StorageOwnershipRow[],
  fences: ChatScopeFenceRegistry,
  repository: ChatStateV2Repository,
  scope: ScopeKey,
  assertWanted: () => Promise<void>,
): Promise<void> {
  requireDaemonChatWriter(ownership);
  await preflightScope(scope, guardDaemonChatBotStorage);
  await assertDerivedChatStorageConfined(dataRoot, {
    workspaceId: scope.projectId,
    worktreeId: scope.worktreeId,
  });
  await assertWanted();
  const holder = `queue-discard:${randomUUID()}`;
  const { fenceId } = await fences.begin(
    repository,
    scope,
    'service',
    CORE_CHAT_SCOPE_FENCE_TTL_MS.max,
    holder,
  );
  await assertWanted().catch(async (error: unknown) => {
    await fences.end(fenceId, 'aborted');
    throw error;
  });
  await fences.take(fenceId, holder, true);
  await fences.end(fenceId, 'completed');
  if (await scopeHoldsStoredQueue(repository, scope))
    throw new CanopyOperationError({
      kind: 'unavailable',
      message:
        'The queued messages could not be cleared: another operation holds these chats. Try again.',
      details: { reason: 'queue_still_held' },
      retry: { kind: 'same_request' },
    });
}

export async function expireAdvisorScope(
  dataRoot: string,
  ownership: readonly StorageOwnershipRow[],
  fences: ChatScopeFenceRegistry,
  repository: ChatStateV2Repository,
  worktreeId: string,
  beforeMs: number,
  checkActive: () => void,
): Promise<void> {
  requireDaemonChatWriter(ownership);
  const scope = { projectId: APP_ADVISOR_PROJECT_ID, worktreeId };
  await preflightScope(scope, guardDaemonChatBotStorage);
  await fences.runAdmitted(scope, async () => {
    await assertDerivedChatStorageConfined(dataRoot, {
      workspaceId: scope.projectId,
      worktreeId,
    });
    checkActive();
    await expireAppAdvisorArchives(
      repository,
      worktreeId,
      beforeMs,
      checkActive,
    );
  });
}

export function requireDaemonChatWriter(
  ownership: readonly StorageOwnershipRow[],
): void {
  refuseUnlessAllowed(
    evaluateStorageWrite('chat_storage_v2', 'daemon', ownership),
    'chat_storage_v2',
  );
  refuseUnlessAllowed(
    evaluateStorageWrite('chat_storage_manifests', 'daemon', ownership),
    'chat_storage_manifests',
  );
}

export function isDaemonChatWriter(
  ownership: readonly StorageOwnershipRow[],
): boolean {
  return evaluateStorageWrite('chat_storage_v2', 'daemon', ownership).allowed;
}

function requireDaemonNamespaceWriter(
  ownership: readonly StorageOwnershipRow[],
  namespace: UnservedLocationNamespace,
): void {
  refuseUnlessAllowed(
    evaluateStorageWrite(namespace, 'daemon', ownership),
    namespace,
  );
}

function refuseUnlessAllowed(
  decision: { readonly allowed: boolean },
  namespace: string,
): void {
  if (!decision.allowed)
    throw unavailable(
      'ownership',
      'The daemon does not write chat storage under the current ownership rows.',
      { namespace },
    );
}

function refusal(
  kind: 'not_found' | 'permission_denied',
  code: CanopyOperationCode | undefined,
  message: string,
  details?: Record<string, string>,
): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    ...(code && { code }),
    message,
    ...(details && { details }),
    retry: { kind: 'never' },
  });
}

function importInvalid(cause?: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'invalid_argument',
      code: 'core.chat.scope.importInvalid',
      message: 'The import source is not a valid chat storage.',
      retry: { kind: 'never' },
    },
    cause,
  );
}

function returningChatsRefused(
  cause: StreamClosureCopyRefusalError,
): CanopyOperationError {
  if (cause.code !== 'unsupported_destination') return importInvalid(cause);
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      code: CORE_CHAT_SCOPE_READ_ONLY_CODE,
      message:
        'The archived chats need chat storage format 4, which their destination does not have. The archive is unchanged; restore it again.',
      details: { reason: 'format_pending', retryable: true },
      retry: { kind: 'never' },
    },
    cause,
  );
}

function assertLocationProject(
  scope: ScopeKey,
  location: { readonly projectId: string },
): void {
  if (location.projectId !== scope.projectId)
    throw refusal(
      'permission_denied',
      undefined,
      "The storage location belongs to another project than the chat scope's.",
      { reason: 'location_project_mismatch' },
    );
}

const UNSERVED_LOCATION_NAMESPACES = {
  archivedContainer: 'archived_containers',
  standaloneHistory: 'standalone_chat_legacy',
} as const satisfies Record<
  Exclude<CoreChatStorageLocation['kind'], 'staging' | 'splitRecovery'>,
  string
>;
type UnservedLocationNamespace =
  (typeof UNSERVED_LOCATION_NAMESPACES)[keyof typeof UNSERVED_LOCATION_NAMESPACES];

function requireDaemonSplitRecoveryWriter(
  ownership: readonly StorageOwnershipRow[],
): void {
  refuseUnlessAllowed(
    evaluateDaemonStorageWrite('split_recovery', ownership),
    'split_recovery',
  );
}

function requireDaemonStagingWriter<
  L extends { readonly kind: CoreChatStorageLocation['kind'] },
>(
  ownership: readonly StorageOwnershipRow[],
  location: L,
): asserts location is Extract<
  L,
  { readonly kind: 'staging' | 'splitRecovery' }
> {
  const kind: CoreChatStorageLocation['kind'] = location.kind;
  if (kind === 'staging') {
    refuseUnlessAllowed(
      evaluateStorageWrite('chat_import_staging', 'daemon', ownership),
      'chat_import_staging',
    );
    return;
  }
  if (kind === 'splitRecovery') {
    requireDaemonSplitRecoveryWriter(ownership);
    return;
  }
  requireDaemonNamespaceWriter(ownership, UNSERVED_LOCATION_NAMESPACES[kind]);
  throw unavailable(
    'location_unserved',
    'The daemon does not serve this storage location.',
  );
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return (
    rel !== '' &&
    rel !== '..' &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

async function assertNoLinks(directory: string, depth: number): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    const stats = await lstat(path);
    if (stats.isSymbolicLink()) throw importInvalid();
    if (stats.isDirectory()) {
      if (depth <= 0) throw importInvalid();
      await assertNoLinks(path, depth - 1);
    } else if (!stats.isFile()) throw importInvalid();
  }
}

export async function confineDaemonSplitRecoveryParent(
  dataRoot: string,
  projectId: string,
  create = true,
): Promise<string | undefined> {
  const unconfined = (cause?: unknown): CanopyOperationError =>
    new CanopyOperationError(
      {
        kind: 'failed_precondition',
        message:
          'The split recovery location is not confined to the data root.',
        details: { reason: 'staging_unconfined' },
        retry: { kind: 'never' },
      },
      cause,
    );
  const root = resolve(dataRoot);
  let parent = root;
  for (const part of ['workspaces', projectId, 'split-recovery']) {
    parent = join(parent, part);
    let stats: Awaited<ReturnType<typeof lstat>> | undefined;
    try {
      stats = await lstat(parent);
    } catch (error) {
      if (Reflect.get(Object(error), 'code') !== 'ENOENT')
        throw unconfined(error);
    }
    if (stats === undefined) {
      if (!create) return undefined;
      try {
        await mkdir(parent);
      } catch (error) {
        if (Reflect.get(Object(error), 'code') !== 'EEXIST')
          throw unconfined(error);
      }
      stats = await lstat(parent);
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) throw unconfined();
  }
  const [realParent, realData] = await Promise.all([
    realpath(parent),
    realpath(root),
  ]);
  if (!isInside(realData, realParent)) throw unconfined();
  return parent;
}

function normalizeRewritePrefix(prefix: string): {
  readonly base: string;
  readonly sep: '/' | '\\';
} {
  const separator: '/' | '\\' =
    prefix.includes('\\') && !prefix.includes('/') ? '\\' : '/';
  let end = prefix.length;
  while (end > 1 && (prefix[end - 1] === '/' || prefix[end - 1] === '\\')) {
    if (end === 3 && prefix[1] === ':') break;
    end -= 1;
  }
  return { base: prefix.slice(0, end), sep: separator };
}

export function rewritePathPrefix(
  candidate: string,
  fromPrefix: string,
  toPrefix: string,
): string {
  const { base: fromBase, sep: fromSep } = normalizeRewritePrefix(fromPrefix);
  const { base: toBase, sep: toSep } = normalizeRewritePrefix(toPrefix);
  const tail = pathTailInFolder(fromBase, candidate);
  if (tail === null) return candidate;
  if (toSep === '\\') return `${toBase}${tail.split('/').join('\\')}`;
  return `${toBase}${fromSep === toSep ? tail : tail.split('\\').join('/')}`;
}

function rewriteAttachmentPath(
  candidate: string,
  attachmentNames: ReadonlySet<string>,
  fromDir: string,
  toDir: string,
): string {
  const lastSlash = Math.max(
    candidate.lastIndexOf('/'),
    candidate.lastIndexOf('\\'),
  );
  const name = lastSlash >= 0 ? candidate.slice(lastSlash + 1) : candidate;
  if (!attachmentNames.has(name)) return candidate;
  const { base: fromBase } = normalizeRewritePrefix(fromDir);
  const { base: toBase, sep: toSep } = normalizeRewritePrefix(toDir);
  if (
    candidate === `${fromBase}/${name}` ||
    candidate === `${fromBase}\\${name}`
  )
    return `${toBase}${toSep}${name}`;
  return candidate;
}

function sha256Stable(value: unknown): string {
  return createHash('sha256')
    .update(stableStringify(value) ?? 'null')
    .digest('hex');
}

export function daemonChatScopeRepositoryRefusal(
  error: unknown,
): CanopyOperationError | undefined {
  for (
    let current: unknown = error, depth = 0;
    current instanceof Error && depth < 8;
    current = Reflect.get(current, 'cause'), depth += 1
  ) {
    if (current instanceof CanopyOperationError) return current;
    if (current instanceof ChatArchiveAppendPublishedError) {
      if (current.durable) {
        return new CanopyOperationError(
          {
            kind: 'unavailable',
            message:
              'The archived chat append was durably journaled, but finalization did not finish; refresh and retry without wiping live chats.',
            details: {
              reason: 'append_published_apply_incomplete',
              published: true,
              durable: true,
              ...(current.counts
                ? {
                    chatCount: current.counts.chatCount,
                    archivedChatCount: current.counts.archivedChatCount,
                  }
                : {}),
            },
            retry: {
              kind: 'after_refresh',
              resource: 'archivedContainer',
            },
          },
          error,
        );
      }
      return new CanopyOperationError(
        {
          kind: 'unavailable',
          message:
            'The archived chat append reached the journal rename boundary, but directory sync failed so durability is unconfirmed; refresh and retry without wiping live chats.',
          details: {
            reason: 'append_publication_uncertain',
            published: false,
            durable: false,
            uncertain: true,
          },
          retry: {
            kind: 'after_refresh',
            resource: 'archivedContainer',
          },
        },
        error,
      );
    }
    if (
      current instanceof ChatScopeChatExistsError ||
      current.message === 'Import would overwrite an existing chat'
    )
      return new CanopyOperationError(
        {
          kind: 'already_exists',
          message: 'The chat scope already holds a chat the operation names.',
          details: { reason: 'chat_exists' },
          retry: { kind: 'never' },
        },
        error,
      );
    if (current.message === 'Restore destination contains existing chat data')
      return new CanopyOperationError(
        {
          kind: 'failed_precondition',
          message:
            'An import without merge needs a scope with no chat history; import with merge instead.',
          details: { reason: 'scope_not_empty' },
          retry: { kind: 'never' },
        },
        error,
      );
    if (isRepositoryDeletingError(current))
      return new CanopyOperationError(chatScopeDeletingError().payload, error);
  }
  return undefined;
}

function translateScopeWriteError(error: unknown): CanopyOperationError {
  let translated = daemonChatScopeRepositoryRefusal(error);
  if (!translated) {
    try {
      translateChatReadError(error, 'list');
    } catch (thrown) {
      if (thrown instanceof CanopyOperationError) translated = thrown;
    }
  }
  translated ??= new CanopyOperationError(
    {
      kind: 'internal',
      message: 'The chat scope operation failed.',
      retry: { kind: 'never' },
    },
    error,
  );
  const { code } = translated.payload;
  if (code === undefined || SCOPE_WRITE_CODES.has(code)) return translated;
  const payload = { ...translated.payload };
  delete payload.code;
  return new CanopyOperationError(payload, translated.runtimeCause);
}

function workflowArchiveRefusal(
  refusal: CanopyOperationError,
  archivedChats: 'none' | 'some' | 'all' | undefined,
): CanopyOperationError {
  const { payload, runtimeCause } = refusal;
  if (archivedChats === undefined || payload.code !== undefined) return refusal;
  if (payload.kind === 'already_exists')
    return new CanopyOperationError(
      { ...payload, details: { reason: 'chat_exists', archivedChats } },
      runtimeCause,
    );
  if (payload.kind !== 'internal') return refusal;
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      message: 'The workflow Library could not be archived.',
      details: { archivedChats },
      retry: { kind: 'never' },
    },
    runtimeCause,
  );
}

const SCOPE_WRITE_CODES = new Set<CanopyOperationCode>([
  'core.chat.scopeReadOnly',
  'core.chat.scope.deleting',
  'core.chat.scope.fenceNotFound',
  'core.chat.scope.leaseExpired',
  'core.chat.scope.locationNotFound',
  'core.chat.scope.importInvalid',
  'core.chat.scope.tooLarge',
  'core.chat.notFound',
  'core.chat.scope.storageUnresolved',
  'core.chat.scope.queueNotDiscarded',
]);

function writtenTabsFile(
  source: ChatState['tabsFile'],
  tabs: CopiedChatTab[],
  destinationIdOf: (sourceChatId: string) => string | undefined,
): CopiedChatFiles['tabsFile'] {
  const live = new Set(tabs.map((tab) => tab.id));
  const written = (sourceChatId: string | undefined): string | undefined => {
    if (sourceChatId === undefined || sourceChatId === '') return undefined;
    const id = destinationIdOf(sourceChatId);
    return id !== undefined && live.has(id) ? id : undefined;
  };
  const activeTabId = written(source.activeTabId) ?? tabs[0]?.id ?? '';
  const lastActiveEditableChatId = written(source.lastActiveEditableChatId);
  const pendingQuestions = (source.pendingQuestions ?? []).flatMap(
    (question) => {
      const chatId = written(question.chatId);
      return chatId === undefined ? [] : [{ ...question, chatId }];
    },
  );
  return {
    version: source.version,
    tabs,
    activeTabId,
    ...(lastActiveEditableChatId !== undefined && { lastActiveEditableChatId }),
    ...(activeTabId !== '' &&
      source.lastActiveChatProvider !== undefined && {
        lastActiveChatProvider: source.lastActiveChatProvider,
      }),
    ...(pendingQuestions.length > 0 && { pendingQuestions }),
  };
}

function idsOf(state: Pick<ChatState, 'tabsFile' | 'archivesFile'>): {
  chats: string[];
  archives: string[];
} {
  return {
    chats: state.tabsFile.tabs.map((tab) => tab.id),
    archives: state.archivesFile.archived.map((entry) => entry.tab.id),
  };
}

async function preflightScope(
  scope: ScopeKey,
  botGuard: (projectId: string, paths: readonly string[]) => Promise<void>,
): Promise<void> {
  try {
    validateChatScopeIds(scope.projectId, scope.worktreeId);
  } catch {
    throw invalid('Invalid chat scope identifier.');
  }
  const project = scope.projectId.toLowerCase();
  const worktree = scope.worktreeId.toLowerCase();
  if (
    project === PIPELINE_EDITOR_PROJECT_ID ||
    isWorkflowAssistantScopeId(scope.worktreeId) ||
    isWorkflowAssistantScopeId(worktree) ||
    isLegacyWorkflowArchiveScopeId(scope.worktreeId) ||
    isLegacyWorkflowArchiveScopeId(worktree)
  )
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'Workflow assistant chats are not managed here.',
      retry: { kind: 'never' },
    });
  try {
    await botGuard(scope.projectId, []);
  } catch (error) {
    if (
      error instanceof DaemonRepositoryPortRefusalError &&
      error.code === 'bot_storage_unavailable'
    )
      throw unavailable('bot_storage_unavailable', error.message);
    throw unavailable(
      'surface_unserved',
      'The daemon does not manage chat scopes on this surface.',
    );
  }
}

class SplitCompensationResume extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SplitCompensationResume';
  }
}

function splitSourceRunningError(
  recoveryId: string,
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      ...sourceChatRunningError().payload,
      details: {
        reason: 'source_chat_running',
        splitOutcome: 'compensated',
        recoveryId,
      },
    },
    cause,
  );
}

function splitMessageQueuedError(recoveryId: string): CanopyOperationError {
  return new CanopyOperationError({
    ...sourceMessageQueuedError().payload,
    details: {
      reason: 'source_message_queued',
      splitOutcome: 'compensated',
      recoveryId,
    },
  });
}

function splitSourceUnreadableError(cause: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      message:
        "Couldn't check whether chats are still running in this worktree. Try again.",
      details: {
        reason: 'source_chats_unreadable',
        splitOutcome: 'compensated',
      },
      retry: { kind: 'never' },
    },
    cause,
  );
}

function splitEntryMissingError(message: string): CanopyOperationError {
  return refusal('not_found', 'core.chat.notFound', message, {
    splitOutcome: 'compensated',
  });
}

class SplitDivergenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SplitDivergenceError';
  }
}

export interface DaemonChatScopeModuleOptions {
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly getFences: () => ChatScopeFenceRegistry | undefined;
  readonly dataRoot: string;
  readonly ownership: readonly StorageOwnershipRow[];
  readonly onScopeRemoved?: (scope: PinnedChatScopeKey) => Promise<void>;
  readonly endWaitingMessages?: (
    scope: ScopeKey,
    refusedOnly: boolean,
  ) => Promise<void>;
  readonly endCheckoutWaits?: (scope: PinnedChatScopeKey) => Promise<void>;
  readonly onAuthorityRemoved?: (scope: PinnedChatScopeKey) => void;
  readonly storageIdentity?: (scope: ScopeKey) => string;
  readonly deletionReplayRetryMs?: {
    readonly baseMs: number;
    readonly maxMs: number;
  };
  readonly deletionReplayWaitMs?: number;
  readonly removeSplitRecoveryDir?: (path: string) => Promise<void>;
  readonly onSplitJournalWrite?: (event: {
    readonly kind: 'split_progress' | 'undo_progress';
    readonly phase: string;
    readonly path: string;
  }) => Promise<void> | void;
  readonly flushSplitDirectory?: (dirPath: string) => Promise<void>;
  readonly removalSlots?: Pick<WorktreeRemovalSlots, 'settled' | 'holds'>;
  readonly workflowRecordSealer?: DaemonWorkflowRecordSealerFactory;
}

type KeyedResult =
  | ScopeResult<'core.chat.scope.setExecutionContext'>
  | BeginResult
  | CompleteResult
  | AbortResult
  | CaptureResult
  | ImportResult
  | CopyResult
  | ImportTabsResult
  | SplitResult
  | SplitUndoResult
  | WorkflowArchiveResult
  | FlatSplitResult;

interface WorkEntryWipeProgressRecord {
  readonly version: 1;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly createdAt: string;
}

function parseWorkEntryWipeProgress(
  value: unknown,
): WorkEntryWipeProgressRecord {
  if (typeof value !== 'object' || value === null)
    throw invalid('The retired Work Entry marker changed.');
  const version: unknown = Reflect.get(value, 'version');
  const projectId: unknown = Reflect.get(value, 'projectId');
  const worktreeId: unknown = Reflect.get(value, 'worktreeId');
  const createdAt: unknown = Reflect.get(value, 'createdAt');
  if (
    version !== 1 ||
    typeof projectId !== 'string' ||
    projectId.length === 0 ||
    typeof worktreeId !== 'string' ||
    worktreeId.length === 0 ||
    typeof createdAt !== 'string' ||
    createdAt.length === 0
  )
    throw invalid('The retired Work Entry marker changed.');
  return { version, projectId, worktreeId, createdAt };
}

function workEntryWipeMarkerParts(
  workspace: readonly string[],
  worktreeId: string,
): readonly string[] {
  return [
    ...workspace,
    CHAT_SCOPE_WRITER_LOCKS_DIRECTORY,
    `${worktreeId}.retiring.json`,
  ];
}

async function recordWorkEntryWipeProgress(
  dataRoot: string,
  scope: ScopeKey,
  botGuard: (projectId: string, paths: readonly string[]) => Promise<void>,
  onCreated?: (createdAt: string) => void,
): Promise<void> {
  const { projectId, worktreeId } = scope;
  const kind = classifyChatScopeProject(projectId);
  if (kind !== 'workspace' && kind !== 'bot') return;
  validateChatScopeIds(projectId, worktreeId);
  const workspace = [
    kind === 'bot' ? 'app-workspaces' : 'workspaces',
    projectId,
  ];
  const root = await realpath(dataRoot);
  const registry = [...workspace, 'work-entries.json'];
  if (!(await assertNoSymlinkChain(dataRoot, registry, 'file', root))) return;
  const rows = parseWorkEntryRegistry(
    await readFile(join(dataRoot, ...registry), 'utf8'),
  ).entries.filter((row) => row.id === worktreeId);
  if (rows.length !== 1) return;
  const createdAt = rows[0].createdAt;
  const dirParts = [...workspace, CHAT_SCOPE_WRITER_LOCKS_DIRECTORY];
  const dirPath = join(dataRoot, ...dirParts);
  const markerParts = workEntryWipeMarkerParts(workspace, worktreeId);
  const markerPath = join(dataRoot, ...markerParts);
  await botGuard(projectId, [dirPath, markerPath]);
  let createdDir = false;
  if (await assertNoSymlinkChain(dataRoot, dirParts, 'directory', root)) {
    await ensureChatWriterLockDirectory(dirPath);
    if (await assertNoSymlinkChain(dataRoot, markerParts, 'file', root)) {
      let raw: string | undefined;
      try {
        raw = await readFile(markerPath, 'utf8');
      } catch (error) {
        if (Reflect.get(Object(error), 'code') !== 'ENOENT') throw error;
      }
      let existing: WorkEntryWipeProgressRecord | undefined;
      if (raw !== undefined) {
        try {
          existing = parseWorkEntryWipeProgress(JSON.parse(raw));
        } catch {}
      }
      if (
        existing?.projectId === projectId &&
        existing.worktreeId === worktreeId &&
        existing.createdAt === createdAt
      ) {
        await flushDirectory(dirPath);
        await flushDirectory(join(dataRoot, ...workspace));
        return;
      }
    }
  } else {
    if (!(await assertNoSymlinkChain(dataRoot, workspace, 'directory', root)))
      return;
    await ensureChatWriterLockDirectory(dirPath);
    if (!(await assertNoSymlinkChain(dataRoot, dirParts, 'directory', root)))
      throw invalid('The Work Entry wipe marker directory is invalid.');
    createdDir = true;
  }
  const tmpPath = join(dirPath, `.${worktreeId}.retiring-${randomUUID()}.tmp`);
  let renamed = false;
  try {
    const handle = await open(tmpPath, 'wx');
    try {
      await handle.writeFile(
        `${JSON.stringify({ version: 1, projectId, worktreeId, createdAt })}\n`,
        'utf8',
      );
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmpPath, markerPath);
    renamed = true;
    onCreated?.(createdAt);
    await flushDirectory(dirPath);
    if (createdDir) {
      await flushDirectory(join(dataRoot, ...workspace));
    }
  } finally {
    if (!renamed) await rm(tmpPath, { force: true }).catch(() => undefined);
  }
}

async function clearWorkEntryWipeProgress(
  dataRoot: string,
  scope: ScopeKey,
  expectedCreatedAt: string,
  botGuard: (projectId: string, paths: readonly string[]) => Promise<void>,
): Promise<void> {
  const { projectId, worktreeId } = scope;
  const kind = classifyChatScopeProject(projectId);
  if (kind !== 'workspace' && kind !== 'bot') return;
  validateChatScopeIds(projectId, worktreeId);
  const workspace = [
    kind === 'bot' ? 'app-workspaces' : 'workspaces',
    projectId,
  ];
  const root = await realpath(dataRoot);
  const dirParts = [...workspace, CHAT_SCOPE_WRITER_LOCKS_DIRECTORY];
  const dirPath = join(dataRoot, ...dirParts);
  const markerParts = workEntryWipeMarkerParts(workspace, worktreeId);
  const markerPath = join(dataRoot, ...markerParts);
  await botGuard(projectId, [dirPath, markerPath]);
  if (!(await assertNoSymlinkChain(dataRoot, markerParts, 'file', root)))
    return;
  const existing = parseWorkEntryWipeProgress(
    JSON.parse(await readFile(markerPath, 'utf8')),
  );
  if (
    existing.projectId !== projectId ||
    existing.worktreeId !== worktreeId ||
    existing.createdAt !== expectedCreatedAt
  ) {
    return;
  }
  try {
    await unlink(markerPath);
  } catch (error) {
    if (Reflect.get(Object(error), 'code') !== 'ENOENT') throw error;
  }
  await flushDirectory(dirPath);
}

export async function isRetiringWorkEntry(
  dataRoot: string,
  scope: ScopeKey,
): Promise<boolean> {
  const { projectId, worktreeId } = scope;
  const kind = classifyChatScopeProject(projectId);
  if (kind !== 'workspace' && kind !== 'bot') return false;
  validateChatScopeIds(projectId, worktreeId);
  const workspace = [
    kind === 'bot' ? 'app-workspaces' : 'workspaces',
    projectId,
  ];
  const markerParts = workEntryWipeMarkerParts(workspace, worktreeId);
  const root = await realpath(dataRoot);
  if (!(await assertNoSymlinkChain(dataRoot, markerParts, 'file', root)))
    return false;
  const markerPath = join(dataRoot, ...markerParts);
  const marker = parseWorkEntryWipeProgress(
    JSON.parse(await readFile(markerPath, 'utf8')),
  );
  if (marker.projectId !== projectId || marker.worktreeId !== worktreeId)
    throw invalid('The retired Work Entry marker changed.');
  const registry = [...workspace, 'work-entries.json'];
  if (!(await assertNoSymlinkChain(dataRoot, registry, 'file', root)))
    return true;
  const rows = parseWorkEntryRegistry(
    await readFile(join(dataRoot, ...registry), 'utf8'),
  ).entries.filter((row) => row.id === worktreeId);
  if (rows.length === 1 && rows[0].createdAt !== marker.createdAt) {
    return false;
  }
  return rows.length !== 1 || rows[0].createdAt === marker.createdAt;
}

export interface DaemonChatScopeModule extends RuntimeModule {
  replayDeletionRecords(fences: ChatScopeFenceRegistry): Promise<void>;
}

export function createDaemonChatScopeModule(
  options: DaemonChatScopeModuleOptions,
): DaemonChatScopeModule {
  const { guardBotStorage: botGuard, isRegistryPrimaryChat } =
    createDaemonRepositoryPortS4Members({
      bots: daemonBotStorageAuthority(options.dataRoot),
    });
  interface KeyedBinding {
    fingerprint: string;
    inFlight?: Promise<KeyedResult>;
    settled?: KeyedResult;
    failed?: { readonly error: unknown };
    final?: boolean;
  }
  const bindings = new Map<string, KeyedBinding>();

  const requireDaemonWriter = (): void => {
    requireDaemonChatWriter(options.ownership);
  };

  const requireHost = (): {
    repository: ChatStateV2Repository;
    fences: ChatScopeFenceRegistry;
  } => {
    const repository = options.getRepository();
    const fences = options.getFences();
    if (!repository || !fences)
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'The daemon chat state host is not ready.',
        retry: { kind: 'never' },
      });
    return { repository, fences };
  };

  const requireFormat4 = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
  ): Promise<void> => {
    const reason = await repository.scopeReadOnlyReason(scope);
    if (reason === undefined) return;
    throw new CanopyOperationError({
      kind: 'failed_precondition',
      code: CORE_CHAT_SCOPE_READ_ONLY_CODE,
      message: 'The chat scope is read-only until its storage is format 4.',
      details: { reason, retryable: reason === 'format_pending' },
      retry: { kind: 'never' },
    });
  };

  const requireReadableScope = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
  ): Promise<void> => {
    if ((await repository.scopeReadOnlyReason(scope)) === 'unreadable')
      await requireFormat4(repository, scope);
  };

  const requireSplitRecoveryCopy = async (
    repository: ChatStateV2Repository,
    recoveryRoot: string,
  ): Promise<void> => {
    const format = await repository.stagedScopeFormat(
      recoveryRoot,
      DAEMON_CHAT_SCOPE_STAGED_ID,
    );
    if (format !== 'v2' && format !== 'v4') throw importInvalid();
  };

  const staging = chatImportStaging(options.dataRoot, options.ownership);

  const splitRecoveryRoot = (projectId: string, recoveryId: string): string =>
    join(
      resolve(options.dataRoot),
      'workspaces',
      projectId,
      'split-recovery',
      `transcripts-${recoveryId}`,
    );

  const resolveLocation = (location: CoreChatStorageLocation): string => {
    requireDaemonStagingWriter(options.ownership, location);
    return location.kind === 'splitRecovery'
      ? splitRecoveryRoot(location.projectId, location.recoveryId)
      : staging.resolve(location.projectId, location.stagingId);
  };

  const assertSourceConfined = async (
    root: string,
    projectId: string,
    namespace: 'chat_import_staging' | 'split_recovery',
  ): Promise<BigIntStats> => {
    let stats: BigIntStats;
    try {
      stats = await lstat(root, { bigint: true });
    } catch {
      throw refusal(
        'not_found',
        'core.chat.scope.locationNotFound',
        'The storage location was not found.',
      );
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) throw importInvalid();
    const [realRoot, realData] = await Promise.all([
      realpath(root),
      realpath(resolve(options.dataRoot)),
    ]);
    if (!isInside(realData, realRoot)) throw importInvalid();
    try {
      await confineDaemonChatStagingParent(
        options.dataRoot,
        projectId,
        options.ownership,
        'existing',
        namespace,
      );
    } catch (error) {
      if (
        error instanceof CanopyOperationError &&
        error.payload.kind === 'failed_precondition'
      ) {
        const details = error.payload.details;
        if (
          typeof details === 'object' &&
          details !== null &&
          'reason' in details &&
          details.reason === 'staging_unconfined'
        )
          throw importInvalid(error);
      }
      throw error;
    }
    await assertNoLinks(root, MAX_SOURCE_DEPTH);
    return stats;
  };

  const requestKeyOf = (
    context: CanopyHandlerContext,
    idempotencyKey: string,
  ): string =>
    createHash('sha256')
      .update(JSON.stringify([callerOf(context.caller), idempotencyKey]))
      .digest('hex');

  const confine = async (
    scope: ScopeKey,
    checked?: 'whole folder',
  ): Promise<void> => {
    await preflightScope(scope, botGuard);
    try {
      await assertDerivedChatStorageConfined(
        options.dataRoot,
        { workspaceId: scope.projectId, worktreeId: scope.worktreeId },
        checked,
      );
    } catch (error) {
      translateChatReadError(error, 'list');
    }
  };

  const once = async <R extends KeyedResult>(
    operation: string,
    params: { readonly _meta: { readonly idempotencyKey: string } },
    context: CanopyHandlerContext,
    start: (final: () => void, fingerprint: string) => Promise<R>,
  ): Promise<R> => {
    const key = JSON.stringify([
      operation,
      callerOf(context.caller),
      params._meta.idempotencyKey,
    ]);
    const { _meta: _ignored, ...canonical } = params;
    void _ignored;
    const fingerprint = createHash('sha256')
      .update(stableStringify(canonical) ?? 'null')
      .digest('hex');
    const bound = bindings.get(key);
    if (bound && bound.fingerprint !== fingerprint)
      throw new CanopyOperationError({
        kind: 'conflict',
        message: 'This idempotency key was used with other parameters.',
        retry: { kind: 'never' },
      });
    if (bound?.settled) return bound.settled as R;
    if (bound?.failed) throw bound.failed.error;
    if (bound?.inFlight) return (await bound.inFlight) as R;
    const binding: KeyedBinding = { fingerprint };
    bindings.set(key, binding);
    for (const oldest of bindings.keys()) {
      if (bindings.size <= MAX_REMEMBERED) break;
      bindings.delete(oldest);
    }
    const attempt = start(() => {
      binding.final = true;
    }, fingerprint);
    binding.inFlight = attempt;
    try {
      const result = await attempt;
      binding.settled = result;
      return result;
    } catch (error) {
      if (binding.final) binding.failed = { error };
      else if (bindings.get(key) === binding) bindings.delete(key);
      throw error;
    } finally {
      delete binding.inFlight;
    }
  };

  const wipe = async (
    repository: ChatStateV2Repository,
    scope: PinnedChatScopeKey,
    progress: { chatsRemoved: boolean },
    assertStorage: () => void,
  ): Promise<CompleteResult> => {
    const removed: string[] = [];
    let createdMarkerGeneration: string | undefined;
    let removalPublished = false;
    try {
      assertStorage();
      await repository.getRevision(scope);
      if (!repository.isAbsentScope(scope)) {
        assertStorage();
        await repository.transactWith(
          scope,
          (current) => {
            const { tabs } = current.tabsFile;
            const { archived } = current.archivesFile;
            if (tabs.length + archived.length > CORE_CHAT_SCOPE_MAX_ENTRIES)
              throw tooLarge();
            if (
              tabs.some((tab) =>
                isRegistryPrimaryChat(
                  scope.projectId,
                  scope.worktreeId,
                  tab.id,
                ),
              )
            )
              throw new PrimaryChatProtectedError('delete');
            for (const tab of tabs) removed.push(tab.id);
            return [
              ...tabs.map((tab) => ({
                type: 'tab.removed' as const,
                tabId: tab.id,
              })),
              ...archived.map((entry) => ({
                type: 'archive.removed' as const,
                archiveEntryId: entry.tab.id,
                chatId: entry.tab.id,
              })),
            ];
          },
          {
            source: 'migration',
            mutationId: `scope-delete:${scope.projectId}:${scope.worktreeId}:${randomUUID()}`,
            checkpoint: true,
            allowDuringScopeDeletion: true,
            allowPrimaryScopeDeletion: true,
            preparePublish: async (): Promise<void> => {
              assertStorage();
              await recordWorkEntryWipeProgress(
                options.dataRoot,
                scope,
                botGuard,
                (createdAt) => {
                  createdMarkerGeneration ??= createdAt;
                },
              );
            },
            beforePublish: (): void => {
              assertStorage();
            },
            onPublished: (): void => {
              removalPublished = true;
              progress.chatsRemoved = true;
            },
          },
        );
      }
      await recordWorkEntryWipeProgress(
        options.dataRoot,
        scope,
        botGuard,
        (createdAt) => {
          createdMarkerGeneration ??= createdAt;
        },
      );
      await repository.deleteEmptyScope(scope, {
        onAuthorityRemoved: (): void => {
          removalPublished = true;
          options.onAuthorityRemoved?.(scope);
        },
      });
    } catch (error) {
      if (!removalPublished && createdMarkerGeneration !== undefined) {
        await clearWorkEntryWipeProgress(
          options.dataRoot,
          scope,
          createdMarkerGeneration,
          botGuard,
        ).catch(() => undefined);
      }
      if (error instanceof PrimaryChatProtectedError) {
        progress.chatsRemoved = false;
        return {
          outcome: 'rejected',
          refusal: error.refusal,
          removedChatIds: [],
        };
      }
      if (error instanceof CanopyOperationError) throw error;
      const refusal = chatStorageRefusalError(error, {
        ...CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS[
          'core.chat.scope.deletion.complete'
        ],
        idempotency: 'none',
      });
      if (refusal) throw refusal;
      throw new CanopyOperationError(
        {
          kind: 'internal',
          message: 'The chat scope was not deleted.',
          retry: { kind: 'never' },
        },
        error,
      );
    }
    await options.onScopeRemoved?.(scope);
    return { outcome: 'applied', removedChatIds: removed };
  };

  const removeOldCopy = async (
    repository: ChatStateV2Repository,
    fences: ChatScopeFenceRegistry,
    { scope, holder }: Fence,
  ): Promise<void> => {
    try {
      await removeOldBotCopy(
        {
          repository,
          admit: (scopes, run) => admitScopes(fences, scopes, holder, run),
          onChatFailure: (error) =>
            logScopeError(
              '[chat-scope] Checking for an old copy failed',
              error,
            ),
        },
        scope,
      );
    } catch (error) {
      throw translateScopeWriteError(error);
    }
  };

  const flush = async (
    params: FlushParams,
    context: CanopyHandlerContext,
  ): Promise<FlushResult> => {
    requireDaemonWriter();
    const { repository, fences } = requireHost();
    const scope = params.scope;
    if (params.fenceId !== undefined) {
      await preflightScope(scope, botGuard);
      const fence = await fences.renewHeld(
        scope,
        holderOf(context),
        params.fenceId,
      );
      if (!fences.resolvesToPinned(fence)) return { flushed: true };
      await confine(scope);
      try {
        await repository.flushScope(fences.pinnedScope(fence), {
          allowDuringScopeDeletion: true,
        });
      } catch (error) {
        if (isRepositoryDeletingError(error)) throw chatScopeDeletingError();
        translateChatReadError(error, 'list');
      }
      return { flushed: true };
    }
    await confine(scope);
    const { allowDuringScopeDeletion } = await fences.flushAdmission(
      scope,
      holderOf(context),
      undefined,
    );
    try {
      await repository.flushScope(scope, { allowDuringScopeDeletion });
    } catch (error) {
      if (isRepositoryDeletingError(error)) throw chatScopeDeletingError();
      translateChatReadError(error, 'list');
    }
    return { flushed: true };
  };

  interface ReplayState {
    readonly locks: Map<string, Promise<void>>;
    readonly retries: Map<
      string,
      { attempts: number; timer?: ReturnType<typeof setTimeout> }
    >;
    scanRetry?: { attempts: number; timer?: ReturnType<typeof setTimeout> };
    readonly waiting: Map<string, string | undefined>;
    readonly removals: Map<string, Promise<void>>;
    workers: number;
    serving: boolean;
    disposed: boolean;
  }
  const replayStates = new WeakMap<ChatScopeFenceRegistry, ReplayState>();
  const replayStateOf = (fences: ChatScopeFenceRegistry): ReplayState => {
    let state = replayStates.get(fences);
    if (!state) {
      const created: ReplayState = {
        locks: new Map(),
        retries: new Map(),
        waiting: new Map(),
        removals: new Map(),
        workers: 0,
        serving: false,
        disposed: false,
      };
      state = created;
      replayStates.set(fences, created);
      fences.onDispose(() => {
        created.disposed = true;
        for (const retry of created.retries.values())
          if (retry.timer) clearTimeout(retry.timer);
        created.retries.clear();
        if (created.scanRetry?.timer) clearTimeout(created.scanRetry.timer);
        delete created.scanRetry;
      });
    }
    return state;
  };
  const retryDelayMs = (attempts: number): number => {
    const { baseMs, maxMs } = options.deletionReplayRetryMs ?? {
      baseMs: DELETION_REPLAY_RETRY_BASE_MS,
      maxMs: DELETION_REPLAY_RETRY_MAX_MS,
    };
    return Math.min(baseMs * 2 ** Math.min(attempts - 1, 30), maxMs);
  };

  const underStorageLock = async <T>(
    fences: ChatScopeFenceRegistry,
    identity: string,
    run: () => Promise<T>,
  ): Promise<T> => {
    const { locks } = replayStateOf(fences);
    const previous = locks.get(identity) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => mine);
    locks.set(identity, tail);
    await previous;
    try {
      return await run();
    } finally {
      release();
      if (locks.get(identity) === tail) locks.delete(identity);
    }
  };

  const endsInTime = async (work: Promise<void>): Promise<boolean> => {
    const limit = stopWaitLimit(
      options.deletionReplayWaitMs ?? DELETION_REPLAY_WAIT_MS,
      new AbortController().signal,
    );
    try {
      return await Promise.race([
        work.then(() => true),
        limit.over.then(() => false),
      ]);
    } finally {
      limit.clear();
    }
  };

  const removeRecord = async (
    fences: ChatScopeFenceRegistry,
    identity: string,
    recordedAt: string | undefined,
  ): Promise<void> => {
    const state = replayStateOf(fences);
    try {
      const isListed =
        recordedAt === undefined ||
        (await readChatScopeDeletionRecord(options.dataRoot, identity))
          ?.recordedAt === recordedAt;
      if (state.disposed) return;
      if (isListed)
        await removeChatScopeDeletionRecord(
          options.dataRoot,
          options.ownership,
          identity,
        );
      const retry = state.retries.get(identity);
      if (retry?.timer) clearTimeout(retry.timer);
      state.retries.delete(identity);
    } catch (error) {
      if (!state.retries.has(identity))
        logScopeError('[chat-scope] Removing a deletion record failed', error);
      scheduleReplayRetry(fences, identity, recordedAt);
    } finally {
      state.removals.delete(identity);
      fences.reopenAfterReplay(identity);
    }
  };

  const replayIdentity = (
    fences: ChatScopeFenceRegistry,
    identity: string,
    recordedAt?: string,
  ): Promise<boolean> =>
    underStorageLock(fences, identity, async () => {
      const { disposed, removals } = replayStateOf(fences);
      if (disposed) return true;
      let removal = removals.get(identity);
      if (!removal) {
        removal = removeRecord(fences, identity, recordedAt);
        removals.set(identity, removal);
      }
      return endsInTime(removal);
    });

  const removeWaitingRecords = async (
    fences: ChatScopeFenceRegistry,
  ): Promise<void> => {
    const state = replayStateOf(fences);
    const worker = async (): Promise<void> => {
      state.workers += 1;
      for (const [identity, recordedAt] of state.waiting) {
        state.waiting.delete(identity);
        await replayIdentity(fences, identity, recordedAt);
        await state.removals.get(identity);
      }
      state.workers -= 1;
    };
    await Promise.all(
      Array.from(
        {
          length: Math.min(
            DELETION_REPLAY_CONCURRENCY - state.workers,
            state.waiting.size,
          ),
        },
        worker,
      ),
    );
  };

  const scheduleReplayRetry = (
    fences: ChatScopeFenceRegistry,
    identity: string,
    recordedAt: string | undefined,
  ): void => {
    const state = replayStateOf(fences);
    if (state.disposed) return;
    const retry = state.retries.get(identity) ?? { attempts: 0 };
    if (retry.timer) return;
    retry.attempts += 1;
    const timer = setTimeout(() => {
      delete retry.timer;
      state.waiting.set(identity, recordedAt);
      void removeWaitingRecords(fences);
    }, retryDelayMs(retry.attempts));
    timer.unref?.();
    retry.timer = timer;
    state.retries.set(identity, retry);
  };

  const removeListedRecords = async (
    fences: ChatScopeFenceRegistry,
  ): Promise<void> => {
    try {
      requireDaemonWriter();
    } catch {
      return;
    }
    const state = replayStateOf(fences);
    if (state.disposed) return;
    let records: readonly ChatScopeDeletionRecord[];
    try {
      records = await readChatScopeDeletionRecords(options.dataRoot);
    } catch (error) {
      if (state.disposed) return;
      if (!state.scanRetry)
        logScopeError('[chat-scope] Reading deletion records failed', error);
      const retry = state.scanRetry ?? { attempts: 0 };
      state.scanRetry = retry;
      if (!retry.timer) {
        retry.attempts += 1;
        const timer = setTimeout(() => {
          delete retry.timer;
          void removeListedRecords(fences);
        }, retryDelayMs(retry.attempts));
        timer.unref?.();
        retry.timer = timer;
      }
      return;
    }
    if (state.disposed) return;
    if (state.scanRetry?.timer) clearTimeout(state.scanRetry.timer);
    delete state.scanRetry;
    for (const { storageIdentity, recordedAt } of records) {
      state.waiting.set(storageIdentity, recordedAt);
      if (!state.serving) fences.closeForReplay(storageIdentity);
    }
    await removeWaitingRecords(fences);
  };

  const replayDeletionRecords = async (
    fences: ChatScopeFenceRegistry,
  ): Promise<void> => {
    const state = replayStateOf(fences);
    if (!(await endsInTime(removeListedRecords(fences))))
      process.stderr.write(
        '[chat-scope] Removing deletion records takes long; the start goes on\n',
      );
    state.serving = true;
    for (const identity of state.waiting.keys())
      fences.reopenAfterReplay(identity);
  };

  const replayOwnRecord = async (
    fences: ChatScopeFenceRegistry,
    scope: ScopeKey,
  ): Promise<void> => {
    try {
      requireDaemonWriter();
    } catch {
      return;
    }
    let identity: string;
    try {
      identity = (options.storageIdentity ?? chatScopeStorageIdentity)(scope);
    } catch (error) {
      throw error instanceof CanopyOperationError
        ? error
        : chatScopeStorageUnresolvedError(error);
    }
    if (!(await replayIdentity(fences, identity)))
      throw chatScopeDeletingError();
  };

  const refuseUnlessEmpty = async (
    repository: ChatStateV2Repository,
    fences: ChatScopeFenceRegistry,
    fenceId: string,
    holder: string,
  ): Promise<void> => {
    let empty = false;
    try {
      const pinned = fences.pinnedScope(
        await fences.get(fenceId, holder, false),
      );
      await repository.getRevision(pinned);
      if (repository.isAbsentScope(pinned)) empty = true;
      else {
        const state = await repository.getState(pinned);
        empty =
          state.tabsFile.tabs.length === 0 &&
          state.archivesFile.archived.length === 0;
      }
    } catch (error) {
      await fences.end(fenceId, 'aborted');
      throw error;
    }
    if (empty) return;
    await fences.end(fenceId, 'aborted');
    throw new CanopyOperationError({
      kind: 'failed_precondition',
      code: 'core.chat.scope.notEmpty',
      message: 'The chat scope holds a chat, so it was not removed.',
      retry: { kind: 'never' },
    });
  };

  const begin = async (
    params: BeginParams,
    context: CanopyHandlerContext,
  ): Promise<BeginResult> => {
    requireDaemonWriter();
    const { repository, fences } = requireHost();
    await confine(params.scope, 'whole folder');
    return once('core.chat.scope.deletion.begin', params, context, async () => {
      await replayOwnRecord(fences, params.scope);
      const { projectId, worktreeId } = params.scope;
      await options.removalSlots?.settled();
      if (options.removalSlots?.holds(projectId, worktreeId) === true)
        throw chatScopeDeletingError(WORKTREE_REMOVAL_HELD_MESSAGE);
      const { fenceId, expiresAtMs } = await fences.begin(
        repository,
        params.scope,
        params.fence,
        params.ttlMs,
        holderOf(context),
        {
          leaseId: context.lease?.leaseId,
          signal: context.signal,
          teardownLiveTurns: params.teardownLiveTurns === true,
        },
      );
      if (params.fence === 'service')
        await options.endWaitingMessages?.(
          params.scope,
          params.teardownLiveTurns !== true,
        );
      if (params.requireEmpty === true)
        await refuseUnlessEmpty(repository, fences, fenceId, holderOf(context));
      return { fenceId, expiresAt: new Date(expiresAtMs).toISOString() };
    });
  };

  const complete = async (
    params: CompleteParams,
    context: CanopyHandlerContext,
  ): Promise<CompleteResult> => {
    requireDaemonWriter();
    const { repository, fences } = requireHost();
    return once(
      'core.chat.scope.deletion.complete',
      params,
      context,
      async (final) => {
        const fence = await fences.take(
          params.fenceId,
          holderOf(context),
          true,
        );
        final();
        let applied = false;
        const progress = { chatsRemoved: false };
        try {
          if (!params.wipe) {
            applied = true;
            return { outcome: 'applied', removedChatIds: [] };
          }
          const pinned = fences.pinnedScope(fence);
          const assertStorage = (): void => fences.assertWipeStorage(fence);
          assertStorage();
          return await underStorageLock(fences, fence.key, async () => {
            if (replayStateOf(fences).removals.has(fence.key))
              throw chatScopeDeletingError();
            assertStorage();
            await removeOldCopy(repository, fences, fence);
            const result =
              fence.kind === 'storage'
                ? await wipe(repository, pinned, progress, assertStorage)
                : await repository.runWithScopeDeletion(pinned, () =>
                    wipe(repository, pinned, progress, assertStorage),
                  );
            applied = result.outcome === 'applied';
            return result;
          });
        } finally {
          if (applied) await endDaemonChatCodexBackgroundScope(fence.scope);
          await fences.end(fence.id, applied ? 'completed' : 'failed', {
            chatsRemoved: progress.chatsRemoved || (params.wipe && applied),
          });
        }
      },
    );
  };

  const abort = async (
    params: AbortParams,
    context: CanopyHandlerContext,
  ): Promise<AbortResult> => {
    requireDaemonWriter();
    const { fences } = requireHost();
    return once('core.chat.scope.deletion.abort', params, context, async () => {
      const fence = await fences.take(params.fenceId, holderOf(context), false);
      await fences.end(fence.id, 'aborted');
      return { released: true };
    });
  };

  const refuseWaitingMessages = async (
    repository: ChatStateV2Repository,
    pinned: PinnedChatScopeKey,
  ): Promise<void> => {
    let waits = false;
    await repository.transactWith(
      pinned,
      ({ tabsFile }, _revision, { turnLaunchAttempts }) => {
        waits = tabsFile.tabs.some(({ id }) =>
          holdsUnopenedMessage(turnLaunchAttempts, id),
        );
        return [];
      },
      { source: 'migration', chatIds: [], allowDuringScopeDeletion: true },
    );
    if (waits)
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        message: REASON_CLOSE_WAITING_MESSAGE,
        retry: { kind: 'never' },
      });
  };

  const captureWorkEntry = async (
    scope: ScopeKey,
    destination: Extract<
      CoreChatStorageLocation,
      { kind: 'archivedContainer' }
    >,
    fenceId: string,
    holder: string,
    key: string,
    markFinal: () => void,
  ): Promise<CaptureResult> => {
    refuseUnlessAllowed(
      evaluateDaemonStorageWrite('archived_containers', options.ownership),
      'archived_containers',
    );
    const fencedWorktreeId = worktreeIdForSavedReference(
      scope.projectId,
      scope.worktreeId,
    );
    const historical = destination.containerId !== scope.worktreeId;
    if (
      historical &&
      !isSavedWorktreeReference(
        scope.projectId,
        fencedWorktreeId,
        destination.containerId,
      )
    )
      throw refusal(
        'permission_denied',
        undefined,
        'An archive must belong to its own chat scope.',
      );
    const { repository, fences } = requireHost();
    await confine(scope);
    const fence = await fences.get(fenceId, holder, true);
    if (
      fence.scope.projectId !== scope.projectId ||
      fence.scope.worktreeId !== scope.worktreeId
    )
      throw fenceNotFound();
    const worktreeArchive = fence.kind === 'service';
    const pinned = fences.pinnedScope(fence);
    return fences.withArchiveCapture(fence, async (guard) => {
      const { projectId, containerId } = destination;
      const kind = classifyChatScopeProject(projectId);
      if (kind !== 'workspace' && kind !== 'bot')
        throw invalid('Invalid Work Entry project.');
      const workspace = [
        kind === 'bot' ? 'app-workspaces' : 'workspaces',
        projectId,
      ];
      const registry = [...workspace, 'work-entries.json'];
      const dataRoot = await realpath(options.dataRoot);
      const hasRegistry = await assertNoSymlinkChain(
        options.dataRoot,
        registry,
        'file',
        dataRoot,
      );
      if (!hasRegistry && !worktreeArchive)
        throw invalid('The Work Entry registry is missing.');
      const rows = hasRegistry
        ? parseWorkEntryRegistry(
            await readFile(join(options.dataRoot, ...registry), 'utf8'),
          ).entries.filter((row) => row.id === containerId)
        : [];
      if (worktreeArchive && rows.length !== 0) throw chatScopeDeletingError();
      if (
        worktreeArchive &&
        !readEveryWorktreeRow(projectId)?.some(
          (row) => worktreeIdOfRow(row) === fencedWorktreeId,
        )
      )
        throw invalid('The worktree is missing.');
      if (!worktreeArchive && historical)
        throw refusal(
          'permission_denied',
          undefined,
          'An archive must belong to its own chat scope.',
        );
      if (!worktreeArchive && rows.length !== 1)
        throw invalid('The Work Entry is missing or ambiguous.');
      const parts = [...workspace, 'archived-containers', containerId];
      const root = join(options.dataRoot, ...parts);
      if (
        !(await assertNoSymlinkChain(
          options.dataRoot,
          parts,
          'directory',
          dataRoot,
        ))
      )
        throw refusal(
          'not_found',
          'core.chat.scope.locationNotFound',
          'The archive directory is missing.',
        );
      await botGuard(projectId, [root]);
      return withArchiveCaptureWriter(root, key, async () => {
        guard.check();
        const realRoot = await realpath(root);
        for (const name of ['chat-storage-v2', 'chat-storage-manifests']) {
          if (await assertNoSymlinkChain(root, [name], 'directory', realRoot))
            await assertNoLinks(join(root, name), MAX_SOURCE_DEPTH);
        }
        const append = await assertNoSymlinkChain(
          root,
          ['container.json'],
          'file',
          realRoot,
        );
        if (append) {
          const manifest = CoreWorktreeResidueArchiveManifestSchema.parse(
            JSON.parse(await readFile(join(root, 'container.json'), 'utf8')),
          );
          const createdAt = worktreeArchive
            ? readEveryWorktreeRow(projectId)?.find(
                (row) => worktreeIdOfRow(row) === fencedWorktreeId,
              )?.createdAt
            : rows[0].createdAt;
          if (
            manifest.projectId !== projectId ||
            manifest.id !== containerId ||
            manifest.kind !== (worktreeArchive ? 'worktree' : 'work-entry') ||
            createdAt === undefined ||
            manifest.createdAt !== createdAt ||
            manifest.restoredTo
          )
            throw invalid('The archive no longer belongs to this Work Entry.');
        }
        const checkCount = (count: number): void => {
          if (count > CORE_CHAT_SCOPE_MAX_ENTRIES) throw tooLarge();
        };
        const missing = await repository.scopeStorageMissing(pinned);
        let live: ReturnType<typeof idsOf> | undefined;
        if (!missing) {
          const reason = await repository.scopeReadOnlyReason(pinned);
          if (reason === 'unreadable') {
            throw new CanopyOperationError({
              kind: 'failed_precondition',
              code: CORE_CHAT_SCOPE_READ_ONLY_CODE,
              message:
                'The chat scope is read-only because its manifest cannot be read.',
              details: { reason, retryable: false },
              retry: { kind: 'never' },
            });
          }
          live = idsOf(await repository.getState(pinned));
          checkCount(live.chats.length + live.archives.length);
          await refuseWaitingMessages(repository, pinned);
          if (worktreeArchive) await options.endCheckoutWaits?.(pinned);
        }
        const captured = idsOf(
          await repository.captureArchivedScope(
            pinned,
            root,
            append,
            missing,
            {
              check: guard.check,
              beforePublish: guard.beforePublish,
              onPublished: markFinal,
              checkCount,
            },
            containerId,
          ),
        );
        const kept = [...captured.chats, ...captured.archives];
        if (
          append &&
          [...(live?.chats ?? []), ...(live?.archives ?? [])].some(
            (id) =>
              !kept.some((copy) => copy === id || copy.startsWith(`${id}-r`)),
          )
        )
          throw invalid('The archive is missing a chat of this scope.');
        return {
          location: destination,
          capturedChatIds: captured.chats,
          capturedArchiveIds: captured.archives,
        };
      });
    });
  };

  const capture = async (
    params: CaptureParams,
    context: CanopyHandlerContext,
  ): Promise<CaptureResult> =>
    once('core.chat.scope.capture', params, context, async (markFinal) => {
      try {
        assertLocationProject(params.scope, params.destination);
        requireDaemonWriter();
        if (
          params.destination.kind === 'archivedContainer' &&
          params.fenceId !== undefined
        )
          return await captureWorkEntry(
            params.scope,
            params.destination,
            params.fenceId,
            holderOf(context),
            params._meta.idempotencyKey,
            markFinal,
          );
        requireDaemonStagingWriter(options.ownership, params.destination);
        const { repository, fences } = requireHost();
        await confine(params.scope);
        const { projectId } = params.destination;
        return await fences.admitScopeWrite(
          params.scope,
          holderOf(context),
          params.fenceId,
          async ({ allowDuringScopeDeletion }) => {
            await requireFormat4(repository, params.scope);
            const current = idsOf(await repository.getState(params.scope));
            if (
              current.chats.length + current.archives.length >
              CORE_CHAT_SCOPE_MAX_ENTRIES
            )
              throw tooLarge();
            const isRecovery = params.destination.kind === 'splitRecovery';
            let root: string;
            let mintedId: string;
            let identity:
              | Awaited<ReturnType<typeof staging.create>>['identity']
              | undefined;
            if (isRecovery) {
              mintedId = randomUUID();
              await confineSplitRecoveryParentDurably(projectId);
              root = splitRecoveryRoot(projectId, mintedId);
              await mkdir(root);
            } else {
              const created = await staging.create(projectId);
              root = created.root;
              mintedId = created.stagingId;
              identity = created.identity;
            }
            let captured: ReturnType<typeof idsOf>;
            try {
              captured = idsOf(
                await repository.captureScopeToStaging(
                  params.scope,
                  root,
                  DAEMON_CHAT_SCOPE_STAGED_ID,
                  allowDuringScopeDeletion,
                ),
              );
            } catch (error) {
              if (identity !== undefined)
                await staging.discard(projectId, mintedId, identity);
              else
                await rm(root, { recursive: true, force: true }).catch(
                  () => undefined,
                );
              throw error;
            }
            if (isRecovery) await flushSplitDir(dirname(root));
            return {
              location: isRecovery
                ? {
                    kind: 'splitRecovery' as const,
                    projectId,
                    recoveryId: mintedId,
                  }
                : { kind: 'staging' as const, projectId, stagingId: mintedId },
              capturedChatIds: captured.chats,
              capturedArchiveIds: captured.archives,
            };
          },
        );
      } catch (error) {
        throw translateScopeWriteError(error);
      }
    });

  const archivedContainerRoot = async (
    source: Extract<CoreChatStorageLocation, { kind: 'archivedContainer' }>,
  ): Promise<string> => {
    const { projectId, containerId } = source;
    const kind = classifyChatScopeProject(projectId);
    if (kind !== 'workspace' && kind !== 'bot')
      throw invalid('Invalid archive project.');
    const parts = [
      kind === 'bot' ? 'app-workspaces' : 'workspaces',
      projectId,
      'archived-containers',
      containerId,
    ];
    const root = join(options.dataRoot, ...parts);
    if (
      !(await assertNoSymlinkChain(
        options.dataRoot,
        [...parts, 'container.json'],
        'file',
        await realpath(options.dataRoot),
      ))
    )
      throw refusal(
        'not_found',
        'core.chat.scope.locationNotFound',
        'The archive was not found.',
      );
    await botGuard(projectId, [root]);
    const realRoot = await realpath(root);
    for (const name of ['chat-storage-v2', 'chat-storage-manifests'])
      if (await assertNoSymlinkChain(root, [name], 'directory', realRoot))
        await assertNoLinks(join(root, name), MAX_SOURCE_DEPTH);
    const text = await readFile(join(root, 'container.json'), 'utf8');
    let manifest: ReturnType<
      typeof CoreWorktreeResidueArchiveManifestSchema.parse
    >;
    try {
      manifest = CoreWorktreeResidueArchiveManifestSchema.parse(
        JSON.parse(text),
      );
    } catch (error) {
      throw importInvalid(error);
    }
    if (
      manifest.projectId !== projectId ||
      manifest.id !== containerId ||
      manifest.restoredTo
    )
      throw invalid('The archive no longer holds the chats to restore.');
    return root;
  };

  const importArchivedContainer = async (
    params: ImportParams,
    source: Extract<CoreChatStorageLocation, { kind: 'archivedContainer' }>,
    returning: ReturningParams,
    context: CanopyHandlerContext,
  ): Promise<ImportResult> => {
    const { scope } = params;
    const { repository, fences } = requireHost();
    await confine(scope);
    return fences.admitScopeWrite(
      scope,
      holderOf(context),
      undefined,
      async (): Promise<ImportResult> => {
        const root = await archivedContainerRoot(source);
        const { containerId } = source;
        let state: Awaited<
          ReturnType<ChatStateV2Repository['readArchivedScope']>
        >;
        try {
          state = await repository.readArchivedScope(root, containerId);
        } catch (error) {
          throw importInvalid(error);
        }
        if (!state) throw importInvalid();
        const { chats, archives } = idsOf(state);
        if (chats.length + archives.length > CORE_CHAT_SCOPE_MAX_ENTRIES)
          throw tooLarge();
        const files = returningChatFiles(state, returning, {
          projectId: scope.projectId,
          from: containerId,
          to: scope.worktreeId,
        });
        if (!files)
          throw refusal(
            'not_found',
            'core.chat.notFound',
            'The returning chats are not the chats the archive holds.',
          );
        try {
          await repository.importStagedScope(
            scope,
            root,
            containerId,
            files,
            {
              mutationId: `scope-import:${requestKeyOf(
                context,
                params._meta.idempotencyKey,
              )}`,
            },
            { format4Destination: 'unused' },
          );
        } catch (error) {
          if (error instanceof StreamClosureCopyRefusalError)
            throw returningChatsRefused(error);
          if (error instanceof PrimaryChatProtectedError)
            return {
              outcome: 'rejected',
              refusal: error.refusal,
              importedChatIds: [],
              importedArchiveIds: [],
            };
          throw error;
        }
        return {
          outcome: 'applied',
          importedChatIds: chats,
          importedArchiveIds: archives,
        };
      },
    );
  };

  const importScope = async (
    params: ImportParams,
    context: CanopyHandlerContext,
  ): Promise<ImportResult> =>
    once('core.chat.scope.import', params, context, async () => {
      try {
        assertLocationProject(params.scope, params.source);
        requireDaemonWriter();
        const source = params.source;
        if (source.kind === 'archivedContainer' && params.returning)
          return await importArchivedContainer(
            params,
            source,
            params.returning,
            context,
          );
        requireDaemonStagingWriter(options.ownership, source);
        const root = resolveLocation(source);
        if (params.selection !== undefined && params.merge !== true)
          throw unavailable(
            'option_unserved',
            'The daemon imports a selection only with merge.',
            { option: 'selection' },
          );
        for (const option of ['replaceEmptyStarter', 'activateChatId'] as const)
          if (params[option] !== undefined && params[option] !== false)
            throw unavailable(
              'option_unserved',
              'The daemon does not serve this import option yet.',
              { option },
            );
        const { repository, fences } = requireHost();
        await confine(params.scope);
        return await fences.admitScopeWrite(
          params.scope,
          holderOf(context),
          undefined,
          async () => {
            await requireFormat4(repository, params.scope);
            if (source.kind === 'splitRecovery')
              await confineDaemonSplitRecoveryParent(
                options.dataRoot,
                source.projectId,
                false,
              );
            const identity = await assertSourceConfined(
              root,
              source.projectId,
              source.kind === 'splitRecovery'
                ? 'split_recovery'
                : 'chat_import_staging',
            );
            if (
              (await repository.stagedScopeFormat(
                root,
                DAEMON_CHAT_SCOPE_STAGED_ID,
              )) !== 'v4'
            )
              throw importInvalid();
            let state: Awaited<
              ReturnType<ChatStateV2Repository['readStagedScope']>
            >;
            try {
              state = await repository.readStagedScope(
                root,
                DAEMON_CHAT_SCOPE_STAGED_ID,
              );
            } catch (error) {
              throw error instanceof CanopyOperationError
                ? error
                : importInvalid(error);
            }
            if (!state) throw importInvalid();
            const chatSelection = params.selection?.chatIds;
            const archiveSelection = params.selection?.archiveIds;
            const stagedChats = new Set(
              state.tabsFile.tabs.map((tab) => tab.id),
            );
            const stagedArchives = new Set(
              state.archivesFile.archived.map((entry) => entry.tab.id),
            );
            if (
              (chatSelection ?? []).some((id) => !stagedChats.has(id)) ||
              (archiveSelection ?? []).some((id) => !stagedArchives.has(id))
            )
              throw refusal(
                'not_found',
                'core.chat.notFound',
                'A chat the import selects is not in the staging location.',
              );
            const tabs = state.tabsFile.tabs.filter(
              (tab) => !chatSelection || chatSelection.includes(tab.id),
            );
            const archived = state.archivesFile.archived.filter(
              (entry) =>
                !archiveSelection || archiveSelection.includes(entry.tab.id),
            );
            if (tabs.length + archived.length > CORE_CHAT_SCOPE_MAX_ENTRIES)
              throw tooLarge();
            const sanitize = (tab: (typeof tabs)[number]): CopiedChatTab =>
              stripPendingBind(
                params.dropApprovalState
                  ? {
                      ...tab,
                      approvalMode: undefined,
                      sessionApprovalRules: undefined,
                    }
                  : tab,
              );
            const selectedChats = new Set(tabs.map((tab) => tab.id));
            const metadata = {
              tabsFile: writtenTabsFile(
                state.tabsFile,
                tabs.map(sanitize),
                (id) => (selectedChats.has(id) ? id : undefined),
              ),
              archivesFile: {
                ...state.archivesFile,
                archived: archived.map((entry) => ({
                  ...entry,
                  tab: sanitize(entry.tab),
                })),
              },
            };
            const incoming = idsOf(metadata);
            try {
              await repository.importStagedScope(
                params.scope,
                root,
                DAEMON_CHAT_SCOPE_STAGED_ID,
                metadata,
                {
                  merge: params.merge === true,
                  mutationId: `scope-import:${requestKeyOf(
                    context,
                    params._meta.idempotencyKey,
                  )}`,
                },
              );
            } catch (error) {
              if (error instanceof PrimaryChatProtectedError)
                return {
                  outcome: 'rejected' as const,
                  refusal: error.refusal,
                  importedChatIds: [],
                  importedArchiveIds: [],
                };
              throw error;
            }
            if (source.kind === 'splitRecovery')
              return {
                outcome: 'applied' as const,
                importedChatIds: incoming.chats,
                importedArchiveIds: incoming.archives,
              };
            await staging.discard(source.projectId, source.stagingId, identity);
            return {
              outcome: 'applied' as const,
              importedChatIds: incoming.chats,
              importedArchiveIds: incoming.archives,
            };
          },
        );
      } catch (error) {
        throw translateScopeWriteError(error);
      }
    });

  const copyAdmitted = async (
    repository: ChatStateV2Repository,
    params: CopyParams,
    context: CanopyHandlerContext,
  ): Promise<CopyResult> => {
    await requireFormat4(repository, params.source);
    await requireFormat4(repository, params.destination);
    const targetOf = (entry: {
      chatId: string;
      destinationChatId?: string;
    }): string => entry.destinationChatId ?? entry.chatId;
    const requested = {
      chats: params.chats.map(targetOf),
      archives: (params.archives ?? []).map(targetOf),
    };
    if (
      new Set([...requested.chats, ...requested.archives]).size !==
      requested.chats.length + requested.archives.length
    )
      throw invalid('A chat and an archive entry name one destination id.');
    const renamed: Record<string, string> = {};
    for (const entry of [...params.chats, ...(params.archives ?? [])])
      if (targetOf(entry) !== entry.chatId)
        renamed[targetOf(entry)] = entry.chatId;
    const sourceChatIds = Object.keys(renamed).length > 0 ? renamed : undefined;
    const requestKey = requestKeyOf(context, params._meta.idempotencyKey);
    const applied = {
      outcome: 'applied' as const,
      copiedChatIds: requested.chats,
      copiedArchiveIds: requested.archives,
    };
    if (
      await repository.hasMutation(
        params.destination,
        repository.copyRequestMutationId(
          params.source,
          params.destination,
          [...requested.chats, ...requested.archives],
          requestKey,
          sourceChatIds,
        ),
      )
    )
      return applied;
    const state = await repository.getState(params.source);
    const pick = <T, Copied>(
      entries: readonly { chatId: string; destinationChatId?: string }[],
      find: (id: string) => T | undefined,
      rename: (item: T, id: string) => Copied,
    ): Copied[] =>
      entries.map(({ chatId, destinationChatId }) => {
        const item = find(chatId);
        if (item === undefined)
          throw refusal(
            'not_found',
            'core.chat.notFound',
            'A chat the copy names was not found.',
          );
        return rename(item, destinationChatId ?? chatId);
      });
    const strip = (
      tab: (typeof state.tabsFile.tabs)[number],
      id: string,
    ): CopiedChatTab => {
      const copied: CopiedChatTab = { ...stripPendingBind(tab), id };
      delete copied.role;
      return copied;
    };
    const tabs = pick(
      params.chats,
      (id) => state.tabsFile.tabs.find((tab) => tab.id === id),
      strip,
    );
    const archived = pick(
      params.archives ?? [],
      (id) => state.archivesFile.archived.find((entry) => entry.tab.id === id),
      (entry, id) => ({ ...entry, tab: strip(entry.tab, id) }),
    );
    const liveTargets = new Map(
      params.chats.map((entry) => [entry.chatId, targetOf(entry)]),
    );
    const metadata = {
      tabsFile: writtenTabsFile(state.tabsFile, tabs, (id) =>
        liveTargets.get(id),
      ),
      archivesFile: { ...state.archivesFile, archived },
    };
    try {
      await repository.copyChats(
        params.source,
        params.destination,
        metadata,
        sourceChatIds,
        undefined,
        undefined,
        undefined,
        undefined,
        'move',
        {
          refuseExistingIds: true,
          keepDestinationActivation: true,
          requestKey,
        },
      );
    } catch (error) {
      if (error instanceof PrimaryChatProtectedError)
        return {
          outcome: 'rejected',
          refusal: error.refusal,
          copiedChatIds: [],
          copiedArchiveIds: [],
        };
      throw error;
    }
    return applied;
  };

  const copy = async (
    params: CopyParams,
    context: CanopyHandlerContext,
  ): Promise<CopyResult> =>
    once('core.chat.scope.copy', params, context, async () => {
      try {
        requireDaemonWriter();
        for (const option of ['removeFromSource', 'activateChatId'] as const)
          if (params[option] !== undefined && params[option] !== false)
            throw unavailable(
              'option_unserved',
              'The daemon does not serve this copy option yet.',
              { option },
            );
        const { repository, fences } = requireHost();
        await confine(params.source);
        await confine(params.destination);
        const holder = holderOf(context);
        return await fences.admitScopeWrite(
          params.source,
          holder,
          undefined,
          () =>
            fences.admitScopeWrite(params.destination, holder, undefined, () =>
              copyAdmitted(repository, params, context),
            ),
        );
      } catch (error) {
        throw translateScopeWriteError(error);
      }
    });

  const watcherGate = createLabsChoicesBotsGate(options.dataRoot);

  const setExecutionContext = async (
    params: ScopeParams<'core.chat.scope.setExecutionContext'>,
    context: CanopyHandlerContext,
  ): Promise<ScopeResult<'core.chat.scope.setExecutionContext'>> => {
    if (!context.caller.grants.includes(CORE_CHAT_SCOPE_GRANTS.host))
      throw new CanopyOperationError({
        kind: 'permission_denied',
        message: 'Only the launching desktop may set the chat context.',
        retry: { kind: 'never' },
      });
    return once(
      'core.chat.scope.setExecutionContext',
      params,
      context,
      async () => {
        const { scope, chatId, executionContext } = params;
        requireDaemonWriter();
        const { repository, fences } = requireHost();
        await confine(scope);
        const until = Math.min(
          Date.parse(params._meta.deadlineAt),
          context.metadata.deadlineAt
            ? Date.parse(context.metadata.deadlineAt)
            : Infinity,
          Date.now() + 10000,
        );
        const expired = (): CanopyOperationError =>
          new CanopyOperationError({
            kind: 'deadline_exceeded',
            message: 'The chat context write expired.',
            retry: { kind: 'never' },
          });
        let abandoned = false;
        const checkDeadline = (): void => {
          if (abandoned || context.signal.aborted || !(Date.now() < until))
            throw expired();
        };
        const bounded = async <T>(run: () => Promise<T>): Promise<T> => {
          checkDeadline();
          let cancel: () => void = () => undefined;
          const stop = new Promise<never>((_, reject) => {
            cancel = (): void => {
              abandoned = true;
              reject(expired());
            };
          });
          const timer = setTimeout(cancel, Math.max(0, until - Date.now()));
          context.signal.addEventListener('abort', cancel, { once: true });
          try {
            return await Promise.race([stop, run()]);
          } finally {
            clearTimeout(timer);
            context.signal.removeEventListener('abort', cancel);
          }
        };
        checkDeadline();
        return fences.admitScopeWrite(
          scope,
          holderOf(context),
          undefined,
          async () => {
            const write = async (): Promise<{ stored: true }> => {
              checkDeadline();
              try {
                await repository.transactWith(
                  scope,
                  (state) => {
                    const tab = state.tabsFile.tabs.find(
                      (tab) => tab.id === chatId,
                    );
                    if (!tab || tab.kind === 'file' || tab.readOnly)
                      throw scopeError(
                        'failed_precondition',
                        'core.chat.notFound',
                        'The destination chat is unavailable.',
                      );
                    if (tab.executionContext === executionContext) return [];
                    if (params.hookStart && tab.executionContext !== undefined)
                      throw new CanopyOperationError({
                        kind: 'failed_precondition',
                        message: 'The chat is bound to another account.',
                        retry: { kind: 'never' },
                      });
                    return [
                      {
                        type: 'tab.metadata_patched',
                        tabId: chatId,
                        patch: { executionContext },
                      },
                    ];
                  },
                  { source: 'migration', beforePublish: checkDeadline },
                );
              } catch (error) {
                throw translateScopeWriteError(error);
              }
              return { stored: true };
            };
            const checks = [...(params.botFences ?? [])];
            const botId = botIdForProjectId(scope.projectId);
            if (
              botId &&
              botId !== APP_ADVISOR_BOT_ID &&
              !checks.some((check) => check.botId === botId)
            )
              checks.push({ botId });
            if (!checks.length) return bounded(write);
            const withBotFenceLock = createWatcherBotFenceLock(
              options.dataRoot,
              watcherGate,
              bounded,
            );
            return withBotFenceLock(checks, async (check) => {
              if (check.status !== 'ok')
                throw new CanopyOperationError({
                  kind:
                    check.status === 'mismatch'
                      ? 'permission_denied'
                      : 'unavailable',
                  message: 'The watcher Bot could not be confirmed.',
                  retry: { kind: 'never' },
                });
              return write();
            });
          },
        );
      },
    );
  };

  const importTabs = async (
    params: ImportTabsParams,
    context: CanopyHandlerContext,
  ): Promise<ImportTabsResult> =>
    once(
      'core.chat.scope.importTabs',
      params,
      context,
      async (_final, fingerprint) => {
        try {
          requireDaemonWriter();
          const { repository, fences } = requireHost();
          await confine(params.scope);
          const mutationId = `scope-import-tabs:${requestKeyOf(
            context,
            params._meta.idempotencyKey,
          )}:${fingerprint}`;
          const tabs = params.tabs.map((incoming) => {
            const { role: _role, ...tab } = incoming;
            void _role;
            return tab as unknown as ChatState['tabsFile']['tabs'][number];
          });
          const tabIds = tabs.map((tab) => tab.id);
          return await fences.admitScopeWrite(
            params.scope,
            holderOf(context),
            undefined,
            async () => {
              if (await repository.hasMutation(params.scope, mutationId))
                return { outcome: 'applied' as const, importedChatIds: tabIds };
              try {
                await repository.transactWith(
                  params.scope,
                  (current, _revision, transaction) => {
                    const held = idsOf(current);
                    const existing = new Set([...held.chats, ...held.archives]);
                    const isHeld = (candidate: string): boolean =>
                      existing.has(candidate) ||
                      transaction.hasRemovedTab(candidate);
                    const clashes: string[] = [];
                    const heldAs: Record<string, string> = Object.create(
                      null,
                    ) as Record<string, string>;
                    const claimedBy = new Map<string, string>();
                    const claim = (held: string, tabId: string): void => {
                      const other = claimedBy.get(held);
                      if (other !== undefined && other !== tabId)
                        throw new CanopyOperationError({
                          kind: 'invalid_argument',
                          message: `Tabs ${other} and ${tabId} both resolve to the held chat ${held}.`,
                          details: {
                            reason: 'alias_claimed_twice',
                            chatIds: [other, tabId],
                          },
                          retry: { kind: 'never' },
                        });
                      claimedBy.set(held, tabId);
                    };
                    for (const tabId of tabIds) {
                      if (isHeld(tabId)) {
                        claim(tabId, tabId);
                        clashes.push(tabId);
                        continue;
                      }
                      const aliases =
                        params.aliasIdsByTabId !== undefined &&
                        Object.prototype.hasOwnProperty.call(
                          params.aliasIdsByTabId,
                          tabId,
                        )
                          ? params.aliasIdsByTabId[tabId]
                          : undefined;
                      const alias = aliases?.find(isHeld);
                      if (alias !== undefined) {
                        claim(alias, tabId);
                        clashes.push(tabId);
                        heldAs[tabId] = alias;
                      }
                    }
                    if (clashes.length > 0)
                      throw new ImportTabsHeldError(clashes.sort(), heldAs);
                    if (
                      existing.size + tabs.length >
                      CORE_CHAT_SCOPE_MAX_ENTRIES
                    )
                      throw tooLarge();
                    const { activeTabId: currentActive } = current.tabsFile;
                    const activeTabId =
                      params.activeTabId ??
                      (currentActive !== '' &&
                      held.chats.includes(currentActive)
                        ? undefined
                        : tabIds[0]);
                    return [
                      ...tabs.map((tab) => ({
                        type: 'tab.created' as const,
                        tab,
                      })),
                      ...(activeTabId === undefined
                        ? []
                        : [
                            {
                              type: 'tab.active_changed' as const,
                              activeTabId,
                              lastActiveEditableChatId:
                                current.tabsFile.lastActiveEditableChatId,
                              lastActiveChatProvider:
                                current.tabsFile.lastActiveChatProvider,
                            },
                          ]),
                    ];
                  },
                  { source: 'import', mutationId },
                );
              } catch (error) {
                if (error instanceof PrimaryChatProtectedError)
                  return {
                    outcome: 'rejected' as const,
                    refusal: error.refusal,
                    importedChatIds: [],
                  };
                if (
                  error instanceof ImportTabsHeldError ||
                  error instanceof ChatScopeChatExistsError
                ) {
                  const heldAs =
                    error instanceof ImportTabsHeldError &&
                    Object.keys(error.heldAs).length > 0
                      ? error.heldAs
                      : undefined;
                  throw new CanopyOperationError(
                    {
                      kind: 'already_exists',
                      message:
                        'The chat scope already holds a chat the operation names.',
                      details: {
                        reason: 'chat_exists',
                        chatIds: [...error.chatIds],
                        ...(heldAs ? { heldAs } : {}),
                      },
                      retry: { kind: 'never' },
                    },
                    error,
                  );
                }
                throw error;
              }
              return { outcome: 'applied' as const, importedChatIds: tabIds };
            },
          );
        } catch (error) {
          throw translateScopeWriteError(error);
        }
      },
    );

  const admitScopes = <T>(
    fences: ChatScopeFenceRegistry,
    scopes: readonly ScopeKey[],
    holder: string,
    run: () => Promise<T>,
  ): Promise<T> => {
    const unique = new Map<string, ScopeKey>();
    for (const scope of scopes) unique.set(lifecycleKey(scope), scope);
    const ordered = [...unique.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, scope]) => scope);
    const enter = (index: number): Promise<T> =>
      index >= ordered.length
        ? run()
        : fences.admitScopeWrite(ordered[index], holder, undefined, () =>
            enter(index + 1),
          );
    return enter(0);
  };

  type TabEntry = ChatState['tabsFile']['tabs'][number];
  type MessageEntry = TabEntry['messages'][number];

  const rewriteSplitMessage = (
    message: MessageEntry,
    attachmentNames: ReadonlySet<string>,
    attachmentDirs: { readonly fromDir: string; readonly toDir: string },
  ): MessageEntry => {
    const rewrite = (path: string): string =>
      rewriteAttachmentPath(
        path,
        attachmentNames,
        attachmentDirs.fromDir,
        attachmentDirs.toDir,
      );
    return {
      ...message,
      ...(message.attachmentPaths
        ? { attachmentPaths: message.attachmentPaths.map(rewrite) }
        : {}),
      ...(message.attachmentPromptContexts
        ? {
            attachmentPromptContexts: message.attachmentPromptContexts.map(
              (ctx) => ({
                ...ctx,
                attachmentPath: rewrite(ctx.attachmentPath),
              }),
            ),
          }
        : {}),
      blocks: message.blocks.map((block) =>
        block.type === 'revert_info' && block.attachmentPath
          ? { ...block, attachmentPath: rewrite(block.attachmentPath) }
          : block,
      ),
    };
  };

  const rewriteSplitTab = (
    tab: TabEntry,
    checkoutRewrite:
      | { readonly fromPrefix: string; readonly toPrefix: string }
      | undefined,
    attachmentNames: ReadonlySet<string>,
    attachmentDirs:
      | { readonly fromDir: string; readonly toDir: string }
      | undefined,
  ): CopiedChatTab => {
    const next: CopiedChatTab = { ...stripPendingBind(tab) };
    delete next.selectedRepoId;
    delete next.role;
    if (next.kind === 'file' && next.filePath && checkoutRewrite)
      next.filePath = rewritePathPrefix(
        next.filePath,
        checkoutRewrite.fromPrefix,
        checkoutRewrite.toPrefix,
      );
    if (attachmentDirs && attachmentNames.size > 0) {
      if (next.pendingRevertAttachmentPath)
        next.pendingRevertAttachmentPath = rewriteAttachmentPath(
          next.pendingRevertAttachmentPath,
          attachmentNames,
          attachmentDirs.fromDir,
          attachmentDirs.toDir,
        );
      next.messages = (tab.transcript ? [] : tab.messages).map((message) =>
        rewriteSplitMessage(message, attachmentNames, attachmentDirs),
      );
    } else if (tab.transcript) {
      next.messages = [];
    }
    return next;
  };

  const computeChatBaselines = (
    state: Pick<ChatState, 'tabsFile' | 'archivesFile'>,
    migratedChatIds: readonly string[],
  ): SplitResult['destinations'][number]['chatBaselines'] => {
    const tabById = new Map(state.tabsFile.tabs.map((tab) => [tab.id, tab]));
    const questions = state.tabsFile.pendingQuestions ?? [];
    return migratedChatIds.flatMap((chatId) => {
      const tab = tabById.get(chatId);
      if (!tab) return [];
      return [
        {
          chatId,
          tabSha256: sha256Stable(tab),
          questionsSha256: sha256Stable(
            questions.filter((q) => q.chatId === chatId),
          ),
        },
      ];
    });
  };

  const computeArchiveBaselines = (
    state: Pick<ChatState, 'tabsFile' | 'archivesFile'>,
    migratedArchiveIds: readonly string[],
  ): NonNullable<SplitResult['destinations'][number]['archiveBaselines']> => {
    const archiveById = new Map(
      state.archivesFile.archived.map((entry) => [entry.tab.id, entry]),
    );
    return migratedArchiveIds.flatMap((chatId) => {
      const entry = archiveById.get(chatId);
      if (!entry) return [];
      return [{ chatId, entrySha256: sha256Stable(entry) }];
    });
  };

  type SplitProgressDestStatus =
    | 'pending'
    | 'copying'
    | 'copied'
    | 'baselined'
    | 'compensating'
    | 'compensated';
  type SplitProgressPhase =
    | 'captured'
    | 'copying'
    | 'removing_source'
    | 'applied'
    | 'compensating'
    | 'compensated_failed'
    | 'uncertain';
  type SplitArchiveBaselines = NonNullable<
    SplitResult['destinations'][number]['archiveBaselines']
  >;
  interface SplitPreCopyChatMeta {
    readonly chatId: string;
    readonly metaSha256: string;
    readonly questionsSha256: string;
  }
  interface SplitPreCopyArchiveMeta {
    readonly chatId: string;
    readonly metaSha256: string;
  }
  interface SplitProgressDestination {
    readonly index: number;
    readonly destination: ScopeKey;
    readonly migratedChatIds: string[];
    readonly migratedArchiveIds: string[];
    status: SplitProgressDestStatus;
    copyAttempt: number;
    copyMutationId?: string;
    rollbackMutationId?: string;
    expectedRevisionAfterCopy?: number;
    preCopyChatMetas?: SplitPreCopyChatMeta[];
    preCopyArchiveMetas?: SplitPreCopyArchiveMeta[];
    chatBaselines?: SplitResult['destinations'][number]['chatBaselines'];
    archiveBaselines?: SplitArchiveBaselines;
  }
  interface SplitProgressRecord {
    readonly version: 1;
    readonly requestKey: string;
    readonly fingerprint: string;
    readonly source: ScopeKey;
    readonly recoveryLocation: {
      readonly kind: 'splitRecovery';
      readonly projectId: string;
      readonly recoveryId: string;
    };
    readonly removedSourceChatIds: string[];
    readonly removedSourceArchiveIds: string[];
    readonly sourceChatBaselines: SplitResult['destinations'][number]['chatBaselines'];
    readonly sourceArchiveBaselines: SplitArchiveBaselines;
    phase: SplitProgressPhase;
    compensationBegun?: boolean;
    sourceRemoveAttempt: number;
    sourceRemoveMutationId?: string;
    destinations: SplitProgressDestination[];
    result?: SplitResult;
    errorMessage?: string;
  }

  type SplitUndoProgressPhase =
    | 'restoring_source'
    | 'pruning_destinations'
    | 'discarding'
    | 'applied'
    | 'rejected';
  interface SplitUndoProgressRecord {
    readonly version: 1;
    readonly requestKey: string;
    readonly fingerprint: string;
    readonly source: ScopeKey;
    readonly recoveryLocation: {
      readonly kind: 'splitRecovery';
      readonly projectId: string;
      readonly recoveryId: string;
    };
    readonly mode: 'restore' | 'discard';
    phase: SplitUndoProgressPhase;
    restoredChatIds: string[];
    restoredArchiveIds: string[];
    prunedDestinations: SplitUndoResult['prunedDestinations'];
    preservedDestinations: ScopeKey[];
    result?: SplitUndoResult;
  }

  const SPLIT_PROGRESS_FILE = 'split-progress.json';
  const splitRecoveryIdForRequest = (requestKey: string): string =>
    `split-${requestKey.slice(0, 32)}`;
  const splitUndoProgressFileName = (requestKey: string): string =>
    `undo-${requestKey}.json`;

  const preCopyTabDigest = (tab: TabEntry): string => {
    const plain: Record<string, unknown> = { ...tab };
    delete plain.messages;
    delete plain.transcriptLoaded;
    delete plain.transcriptWindow;
    delete plain.transcript;
    return sha256Stable({
      ...plain,
      ...(tab.transcript
        ? {
            transcriptCount:
              tab.transcript.messageCount ??
              tab.transcript.committedMessageCount,
          }
        : {}),
    });
  };

  const preCopyArchiveDigest = (
    entry: ChatState['archivesFile']['archived'][number],
  ): string =>
    sha256Stable({
      ...entry,
      tab: preCopyTabDigest(entry.tab),
    });

  const computePreCopyChatMetas = (
    tabsFile: Pick<ChatState['tabsFile'], 'tabs' | 'pendingQuestions'>,
    migratedChatIds: readonly string[],
  ): SplitPreCopyChatMeta[] => {
    const tabById = new Map(tabsFile.tabs.map((tab) => [tab.id, tab]));
    const questions = tabsFile.pendingQuestions ?? [];
    return migratedChatIds.flatMap((chatId) => {
      const tab = tabById.get(chatId);
      if (!tab) return [];
      return [
        {
          chatId,
          metaSha256: preCopyTabDigest(tab),
          questionsSha256: sha256Stable(
            questions.filter((q) => q.chatId === chatId),
          ),
        },
      ];
    });
  };

  const computePreCopyArchiveMetas = (
    archivesFile: Pick<ChatState['archivesFile'], 'archived'>,
    migratedArchiveIds: readonly string[],
  ): SplitPreCopyArchiveMeta[] => {
    const archiveById = new Map(
      archivesFile.archived.map((entry) => [entry.tab.id, entry]),
    );
    return migratedArchiveIds.flatMap((chatId) => {
      const entry = archiveById.get(chatId);
      if (!entry) return [];
      return [{ chatId, metaSha256: preCopyArchiveDigest(entry) }];
    });
  };

  const matchesPreCopySnapshot = (
    state: Pick<ChatState, 'tabsFile' | 'archivesFile'>,
    revision: number,
    dest: SplitProgressDestination,
  ): boolean => {
    if (
      dest.expectedRevisionAfterCopy === undefined ||
      revision !== dest.expectedRevisionAfterCopy ||
      dest.preCopyChatMetas === undefined ||
      dest.preCopyArchiveMetas === undefined
    )
      return false;
    const tabById = new Map(state.tabsFile.tabs.map((tab) => [tab.id, tab]));
    const questions = state.tabsFile.pendingQuestions ?? [];
    const archiveById = new Map(
      state.archivesFile.archived.map((entry) => [entry.tab.id, entry]),
    );
    const chatMetaById = new Map(
      dest.preCopyChatMetas.map((meta) => [meta.chatId, meta]),
    );
    for (const chatId of dest.migratedChatIds) {
      const tab = tabById.get(chatId);
      const expected = chatMetaById.get(chatId);
      if (!tab || !expected) return false;
      if (preCopyTabDigest(tab) !== expected.metaSha256) return false;
      if (
        sha256Stable(questions.filter((q) => q.chatId === chatId)) !==
        expected.questionsSha256
      )
        return false;
    }
    const archiveMetaById = new Map(
      dest.preCopyArchiveMetas.map((meta) => [meta.chatId, meta]),
    );
    for (const archiveId of dest.migratedArchiveIds) {
      const entry = archiveById.get(archiveId);
      const expected = archiveMetaById.get(archiveId);
      if (!entry || !expected) return false;
      if (preCopyArchiveDigest(entry) !== expected.metaSha256) return false;
    }
    return true;
  };

  const holdsWaitingMessage =
    (current: ChatState, attempts: ChatTurnLaunchAttemptsView | undefined) =>
    (chatId: string): boolean =>
      hasQueuedMessage(chatId, current) ||
      holdsUnopenedMessage(attempts, chatId);

  const evaluateBaselinePrune = (
    current: Pick<ChatState, 'tabsFile' | 'archivesFile'>,
    chatIds: readonly string[],
    archiveIds: readonly string[],
    chatBaselineList: SplitResult['destinations'][number]['chatBaselines'],
    archiveBaselineList: SplitArchiveBaselines,
    waits?: (chatId: string) => boolean,
  ): {
    readonly removableChatIds: string[];
    readonly removableArchiveIds: string[];
    readonly hasDivergence: boolean;
  } => {
    const chatBaselines = new Map(chatBaselineList.map((b) => [b.chatId, b]));
    const archiveBaselines = new Map(
      archiveBaselineList.map((b) => [b.chatId, b]),
    );
    const currentTabs = new Map(current.tabsFile.tabs.map((t) => [t.id, t]));
    const currentQuestions = current.tabsFile.pendingQuestions ?? [];
    const currentArchives = new Map(
      current.archivesFile.archived.map((a) => [a.tab.id, a]),
    );
    const removableChatIds: string[] = [];
    const removableArchiveIds: string[] = [];
    let hasDivergence = false;

    for (const chatId of chatIds) {
      const currentTab = currentTabs.get(chatId);
      const baseline = chatBaselines.get(chatId);
      const movedToArchive =
        currentTab === undefined && currentArchives.has(chatId);
      const tabUnchanged =
        !movedToArchive &&
        (currentTab === undefined ||
          (baseline !== undefined &&
            sha256Stable(currentTab) === baseline.tabSha256));
      const chatQuestions = currentQuestions.filter((q) => q.chatId === chatId);
      const questionsUnchanged =
        baseline !== undefined
          ? sha256Stable(chatQuestions) === baseline.questionsSha256
          : chatQuestions.length === 0;
      if (
        tabUnchanged &&
        questionsUnchanged &&
        (currentTab === undefined || waits?.(chatId) !== true)
      ) {
        if (currentTab !== undefined) removableChatIds.push(chatId);
      } else {
        hasDivergence = true;
      }
    }

    for (const archiveId of archiveIds) {
      const currentArchive = currentArchives.get(archiveId);
      const baseline = archiveBaselines.get(archiveId);
      const restoredToLive =
        currentArchive === undefined && currentTabs.has(archiveId);
      const archiveUnchanged =
        !restoredToLive &&
        (currentArchive === undefined ||
          (baseline !== undefined &&
            sha256Stable(currentArchive) === baseline.entrySha256));
      if (archiveUnchanged) {
        if (currentArchive !== undefined) removableArchiveIds.push(archiveId);
      } else {
        hasDivergence = true;
      }
    }

    return { removableChatIds, removableArchiveIds, hasDivergence };
  };

  const removeSourceEntriesConditional = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    chatIds: readonly string[],
    archiveIds: readonly string[],
    sourceChatBaselines: SplitResult['destinations'][number]['chatBaselines'],
    sourceArchiveBaselines: SplitArchiveBaselines,
    mutationId: string,
    admit?: (current: ChatState, attempts: ChatTurnLaunchAttemptsView) => void,
  ): Promise<void> => {
    if (chatIds.length === 0 && archiveIds.length === 0) return;
    await repository.transactWith(
      scope,
      (current, _revision, transaction) => {
        admit?.(
          current,
          transaction.turnLaunchAttempts ??
            new ChatTurnLaunchAttemptsView(undefined, 0),
        );
        const evalResult = evaluateBaselinePrune(
          current,
          chatIds,
          archiveIds,
          sourceChatBaselines,
          sourceArchiveBaselines,
        );
        if (evalResult.hasDivergence) {
          throw new SplitDivergenceError(
            'A source chat or archive changed after split capture; source entries were preserved.',
          );
        }
        return [
          ...evalResult.removableChatIds.map((tabId) => ({
            type: 'tab.removed' as const,
            tabId,
          })),
          ...evalResult.removableArchiveIds.map((archiveId) => ({
            type: 'archive.removed' as const,
            archiveEntryId: archiveId,
            chatId: archiveId,
          })),
        ];
      },
      { source: 'migration', mutationId },
    );
  };

  const compensateDestinationEntries = async (
    repository: ChatStateV2Repository,
    dest: SplitProgressDestination,
    mutationId: string,
  ): Promise<{ readonly diverged: boolean }> => {
    if (
      dest.migratedChatIds.length === 0 &&
      dest.migratedArchiveIds.length === 0
    )
      return { diverged: false };
    let diverged = false;
    let evaluated = false;
    await repository.transactWith(
      dest.destination,
      (current, revision, { turnLaunchAttempts }) => {
        evaluated = true;
        if (
          dest.chatBaselines !== undefined &&
          dest.archiveBaselines !== undefined
        ) {
          const evalResult = evaluateBaselinePrune(
            current,
            dest.migratedChatIds,
            dest.migratedArchiveIds,
            dest.chatBaselines,
            dest.archiveBaselines,
            holdsWaitingMessage(current, turnLaunchAttempts),
          );
          diverged = evalResult.hasDivergence;
          return [
            ...evalResult.removableChatIds.map((tabId) => ({
              type: 'tab.removed' as const,
              tabId,
            })),
            ...evalResult.removableArchiveIds.map((archiveId) => ({
              type: 'archive.removed' as const,
              archiveEntryId: archiveId,
              chatId: archiveId,
            })),
          ];
        }
        if (!matchesPreCopySnapshot(current, revision, dest)) {
          diverged = true;
          return [];
        }
        const chatSet = new Set(dest.migratedChatIds);
        const archiveSet = new Set(dest.migratedArchiveIds);
        return [
          ...current.tabsFile.tabs
            .filter((tab) => chatSet.has(tab.id))
            .map((tab) => ({ type: 'tab.removed' as const, tabId: tab.id })),
          ...current.archivesFile.archived
            .filter((entry) => archiveSet.has(entry.tab.id))
            .map((entry) => ({
              type: 'archive.removed' as const,
              archiveEntryId: entry.tab.id,
              chatId: entry.tab.id,
            })),
        ];
      },
      { source: 'migration', mutationId },
    );
    if (!evaluated) {
      const current = await repository.getState(dest.destination);
      if (
        dest.chatBaselines !== undefined &&
        dest.archiveBaselines !== undefined
      ) {
        const evalResult = evaluateBaselinePrune(
          current,
          dest.migratedChatIds,
          dest.migratedArchiveIds,
          dest.chatBaselines,
          dest.archiveBaselines,
        );
        diverged =
          evalResult.hasDivergence || evalResult.removableChatIds.length > 0;
      } else {
        const held = new Set([
          ...current.tabsFile.tabs.map((t) => t.id),
          ...current.archivesFile.archived.map((e) => e.tab.id),
        ]);
        diverged =
          dest.migratedChatIds.some((id) => held.has(id)) ||
          dest.migratedArchiveIds.some((id) => held.has(id));
      }
    }
    return { diverged };
  };

  const holdsMigratedEntries = (
    state: Pick<ChatState, 'tabsFile' | 'archivesFile'>,
    dest: SplitProgressDestination,
  ): boolean => {
    const held = new Set([
      ...state.tabsFile.tabs.map((tab) => tab.id),
      ...state.archivesFile.archived.map((entry) => entry.tab.id),
    ]);
    return [...dest.migratedChatIds, ...dest.migratedArchiveIds].every((id) =>
      held.has(id),
    );
  };

  const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

  const isStringArray = (value: unknown): value is string[] =>
    Array.isArray(value) && value.every((entry) => typeof entry === 'string');

  const parseScopeKey = (value: unknown): ScopeKey | undefined => {
    if (!isPlainObject(value)) return undefined;
    const { projectId, worktreeId } = value;
    if (typeof projectId !== 'string' || typeof worktreeId !== 'string')
      return undefined;
    return { projectId, worktreeId };
  };

  const isProgressDestStatus = (
    value: unknown,
  ): value is SplitProgressDestStatus =>
    value === 'pending' ||
    value === 'copying' ||
    value === 'copied' ||
    value === 'baselined' ||
    value === 'compensating' ||
    value === 'compensated';

  const isProgressPhase = (value: unknown): value is SplitProgressPhase =>
    value === 'captured' ||
    value === 'copying' ||
    value === 'removing_source' ||
    value === 'applied' ||
    value === 'compensating' ||
    value === 'compensated_failed' ||
    value === 'uncertain';

  const isUndoProgressPhase = (
    value: unknown,
  ): value is SplitUndoProgressPhase =>
    value === 'restoring_source' ||
    value === 'pruning_destinations' ||
    value === 'discarding' ||
    value === 'applied' ||
    value === 'rejected';

  const parseChatBaselines = (
    value: unknown,
  ): SplitResult['destinations'][number]['chatBaselines'] | undefined => {
    if (!Array.isArray(value)) return undefined;
    const out: SplitResult['destinations'][number]['chatBaselines'] = [];
    for (const item of value) {
      if (!isPlainObject(item)) return undefined;
      if (
        typeof item.chatId !== 'string' ||
        typeof item.tabSha256 !== 'string' ||
        typeof item.questionsSha256 !== 'string'
      )
        return undefined;
      out.push({
        chatId: item.chatId,
        tabSha256: item.tabSha256,
        questionsSha256: item.questionsSha256,
      });
    }
    return out;
  };

  const parseArchiveBaselines = (
    value: unknown,
  ): SplitArchiveBaselines | undefined => {
    if (!Array.isArray(value)) return undefined;
    const out: SplitArchiveBaselines = [];
    for (const item of value) {
      if (!isPlainObject(item)) return undefined;
      if (
        typeof item.chatId !== 'string' ||
        typeof item.entrySha256 !== 'string'
      )
        return undefined;
      out.push({ chatId: item.chatId, entrySha256: item.entrySha256 });
    }
    return out;
  };

  const parsePreCopyChatMetas = (
    value: unknown,
  ): SplitPreCopyChatMeta[] | undefined => {
    if (!Array.isArray(value)) return undefined;
    const out: SplitPreCopyChatMeta[] = [];
    for (const item of value) {
      if (!isPlainObject(item)) return undefined;
      if (
        typeof item.chatId !== 'string' ||
        typeof item.metaSha256 !== 'string' ||
        typeof item.questionsSha256 !== 'string'
      )
        return undefined;
      out.push({
        chatId: item.chatId,
        metaSha256: item.metaSha256,
        questionsSha256: item.questionsSha256,
      });
    }
    return out;
  };

  const parsePreCopyArchiveMetas = (
    value: unknown,
  ): SplitPreCopyArchiveMeta[] | undefined => {
    if (!Array.isArray(value)) return undefined;
    const out: SplitPreCopyArchiveMeta[] = [];
    for (const item of value) {
      if (!isPlainObject(item)) return undefined;
      if (
        typeof item.chatId !== 'string' ||
        typeof item.metaSha256 !== 'string'
      )
        return undefined;
      out.push({ chatId: item.chatId, metaSha256: item.metaSha256 });
    }
    return out;
  };

  const parseSplitProgressRecord = (
    raw: unknown,
  ): SplitProgressRecord | undefined => {
    if (!isPlainObject(raw) || raw.version !== 1) return undefined;
    const source = parseScopeKey(raw.source);
    const sourceChatBaselines = parseChatBaselines(raw.sourceChatBaselines);
    const sourceArchiveBaselines = parseArchiveBaselines(
      raw.sourceArchiveBaselines,
    );
    if (
      !source ||
      !sourceChatBaselines ||
      !sourceArchiveBaselines ||
      typeof raw.requestKey !== 'string' ||
      typeof raw.fingerprint !== 'string' ||
      !isPlainObject(raw.recoveryLocation) ||
      raw.recoveryLocation.kind !== 'splitRecovery' ||
      typeof raw.recoveryLocation.projectId !== 'string' ||
      typeof raw.recoveryLocation.recoveryId !== 'string' ||
      !isStringArray(raw.removedSourceChatIds) ||
      !isStringArray(raw.removedSourceArchiveIds) ||
      !isProgressPhase(raw.phase) ||
      typeof raw.sourceRemoveAttempt !== 'number' ||
      !Number.isInteger(raw.sourceRemoveAttempt) ||
      raw.sourceRemoveAttempt < 0 ||
      (raw.sourceRemoveMutationId !== undefined &&
        typeof raw.sourceRemoveMutationId !== 'string') ||
      (raw.compensationBegun !== undefined &&
        typeof raw.compensationBegun !== 'boolean') ||
      !Array.isArray(raw.destinations)
    )
      return undefined;
    const destinations: SplitProgressDestination[] = [];
    for (const item of raw.destinations) {
      if (!isPlainObject(item)) return undefined;
      const destination = parseScopeKey(item.destination);
      if (
        !destination ||
        typeof item.index !== 'number' ||
        !Number.isInteger(item.index) ||
        item.index < 0 ||
        !isStringArray(item.migratedChatIds) ||
        !isStringArray(item.migratedArchiveIds) ||
        !isProgressDestStatus(item.status) ||
        typeof item.copyAttempt !== 'number' ||
        !Number.isInteger(item.copyAttempt) ||
        item.copyAttempt < 0 ||
        (item.copyMutationId !== undefined &&
          typeof item.copyMutationId !== 'string') ||
        (item.rollbackMutationId !== undefined &&
          typeof item.rollbackMutationId !== 'string') ||
        (item.expectedRevisionAfterCopy !== undefined &&
          (typeof item.expectedRevisionAfterCopy !== 'number' ||
            !Number.isInteger(item.expectedRevisionAfterCopy) ||
            item.expectedRevisionAfterCopy < 0))
      )
        return undefined;
      let preCopyChatMetas: SplitPreCopyChatMeta[] | undefined;
      if (item.preCopyChatMetas !== undefined) {
        preCopyChatMetas = parsePreCopyChatMetas(item.preCopyChatMetas);
        if (!preCopyChatMetas) return undefined;
      }
      let preCopyArchiveMetas: SplitPreCopyArchiveMeta[] | undefined;
      if (item.preCopyArchiveMetas !== undefined) {
        preCopyArchiveMetas = parsePreCopyArchiveMetas(
          item.preCopyArchiveMetas,
        );
        if (!preCopyArchiveMetas) return undefined;
      }
      let chatBaselines:
        | SplitResult['destinations'][number]['chatBaselines']
        | undefined;
      if (item.chatBaselines !== undefined) {
        chatBaselines = parseChatBaselines(item.chatBaselines);
        if (!chatBaselines) return undefined;
      }
      let archiveBaselines: SplitArchiveBaselines | undefined;
      if (item.archiveBaselines !== undefined) {
        archiveBaselines = parseArchiveBaselines(item.archiveBaselines);
        if (!archiveBaselines) return undefined;
      }
      destinations.push({
        index: item.index,
        destination,
        migratedChatIds: [...item.migratedChatIds],
        migratedArchiveIds: [...item.migratedArchiveIds],
        status: item.status,
        copyAttempt: item.copyAttempt,
        ...(item.copyMutationId !== undefined
          ? { copyMutationId: item.copyMutationId }
          : {}),
        ...(item.rollbackMutationId !== undefined
          ? { rollbackMutationId: item.rollbackMutationId }
          : {}),
        ...(item.expectedRevisionAfterCopy !== undefined
          ? { expectedRevisionAfterCopy: item.expectedRevisionAfterCopy }
          : {}),
        ...(preCopyChatMetas !== undefined ? { preCopyChatMetas } : {}),
        ...(preCopyArchiveMetas !== undefined ? { preCopyArchiveMetas } : {}),
        ...(chatBaselines !== undefined ? { chatBaselines } : {}),
        ...(archiveBaselines !== undefined ? { archiveBaselines } : {}),
      });
    }
    let result: SplitResult | undefined;
    if (raw.result !== undefined) {
      const parsed = CoreChatScopeSplitResultSchema.safeParse(raw.result);
      if (!parsed.success) return undefined;
      result = parsed.data;
    }
    if (raw.errorMessage !== undefined && typeof raw.errorMessage !== 'string')
      return undefined;
    return {
      version: 1,
      requestKey: raw.requestKey,
      fingerprint: raw.fingerprint,
      source,
      recoveryLocation: {
        kind: 'splitRecovery',
        projectId: raw.recoveryLocation.projectId,
        recoveryId: raw.recoveryLocation.recoveryId,
      },
      removedSourceChatIds: [...raw.removedSourceChatIds],
      removedSourceArchiveIds: [...raw.removedSourceArchiveIds],
      sourceChatBaselines,
      sourceArchiveBaselines,
      phase: raw.phase,
      ...(raw.compensationBegun === true ? { compensationBegun: true } : {}),
      sourceRemoveAttempt: raw.sourceRemoveAttempt,
      ...(raw.sourceRemoveMutationId !== undefined
        ? { sourceRemoveMutationId: raw.sourceRemoveMutationId }
        : {}),
      destinations,
      ...(result !== undefined ? { result } : {}),
      ...(raw.errorMessage !== undefined
        ? { errorMessage: raw.errorMessage }
        : {}),
    };
  };

  const parseSplitUndoProgressRecord = (
    raw: unknown,
  ): SplitUndoProgressRecord | undefined => {
    if (!isPlainObject(raw) || raw.version !== 1) return undefined;
    const source = parseScopeKey(raw.source);
    if (
      !source ||
      typeof raw.requestKey !== 'string' ||
      typeof raw.fingerprint !== 'string' ||
      !isPlainObject(raw.recoveryLocation) ||
      raw.recoveryLocation.kind !== 'splitRecovery' ||
      typeof raw.recoveryLocation.projectId !== 'string' ||
      typeof raw.recoveryLocation.recoveryId !== 'string' ||
      (raw.mode !== 'restore' && raw.mode !== 'discard') ||
      !isUndoProgressPhase(raw.phase) ||
      !isStringArray(raw.restoredChatIds) ||
      !isStringArray(raw.restoredArchiveIds) ||
      !Array.isArray(raw.prunedDestinations) ||
      !Array.isArray(raw.preservedDestinations)
    )
      return undefined;
    const prunedDestinations: SplitUndoResult['prunedDestinations'] = [];
    for (const item of raw.prunedDestinations) {
      if (!isPlainObject(item)) return undefined;
      const destination = parseScopeKey(item.destination);
      if (
        !destination ||
        !isStringArray(item.removedChatIds) ||
        !isStringArray(item.removedArchiveIds) ||
        typeof item.preserved !== 'boolean'
      )
        return undefined;
      prunedDestinations.push({
        destination,
        removedChatIds: [...item.removedChatIds],
        removedArchiveIds: [...item.removedArchiveIds],
        preserved: item.preserved,
      });
    }
    const preservedDestinations: ScopeKey[] = [];
    for (const item of raw.preservedDestinations) {
      const scope = parseScopeKey(item);
      if (!scope) return undefined;
      preservedDestinations.push(scope);
    }
    let result: SplitUndoResult | undefined;
    if (raw.result !== undefined) {
      const parsed = CoreChatScopeSplitUndoResultSchema.safeParse(raw.result);
      if (!parsed.success) return undefined;
      result = parsed.data;
    }
    return {
      version: 1,
      requestKey: raw.requestKey,
      fingerprint: raw.fingerprint,
      source,
      recoveryLocation: {
        kind: 'splitRecovery',
        projectId: raw.recoveryLocation.projectId,
        recoveryId: raw.recoveryLocation.recoveryId,
      },
      mode: raw.mode,
      phase: raw.phase,
      restoredChatIds: [...raw.restoredChatIds],
      restoredArchiveIds: [...raw.restoredArchiveIds],
      prunedDestinations,
      preservedDestinations,
      ...(result !== undefined ? { result } : {}),
    };
  };

  const flushSplitDir = async (dirPath: string): Promise<void> => {
    if (options.flushSplitDirectory) {
      await options.flushSplitDirectory(dirPath);
      return;
    }
    await flushDirectory(dirPath);
  };

  const publishDurableSplitJson = async (
    dirPath: string,
    fileName: string,
    kind: 'split_progress' | 'undo_progress',
    phase: string,
    value: unknown,
    parentDirToFlush?: string,
  ): Promise<void> => {
    const targetPath = join(dirPath, fileName);
    await options.onSplitJournalWrite?.({ kind, phase, path: targetPath });
    const tmpPath = join(dirPath, `.${fileName}.${randomUUID()}.tmp`);
    let renamed = false;
    try {
      const handle = await open(tmpPath, 'wx');
      try {
        await handle.writeFile(`${JSON.stringify(value)}\n`, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(tmpPath, targetPath);
      renamed = true;
      await flushSplitDir(dirPath);
      if (parentDirToFlush) {
        await flushSplitDir(parentDirToFlush);
      }
    } finally {
      if (!renamed) await rm(tmpPath, { force: true }).catch(() => undefined);
    }
  };

  const writeSplitProgress = async (
    recoveryRoot: string,
    record: SplitProgressRecord,
    parentDirToFlush?: string,
  ): Promise<void> => {
    await publishDurableSplitJson(
      recoveryRoot,
      SPLIT_PROGRESS_FILE,
      'split_progress',
      record.phase,
      record,
      parentDirToFlush,
    );
  };

  const readSplitProgress = async (
    recoveryRoot: string,
  ): Promise<SplitProgressRecord | undefined> => {
    let raw: string;
    try {
      raw = await readFile(join(recoveryRoot, SPLIT_PROGRESS_FILE), 'utf8');
    } catch (error) {
      if (Reflect.get(Object(error), 'code') === 'ENOENT') return undefined;
      throw error;
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(raw);
    } catch (error) {
      throw importInvalid(error);
    }
    const parsed = parseSplitProgressRecord(decoded);
    if (!parsed) throw importInvalid();
    return parsed;
  };

  const writeSplitUndoProgress = async (
    recoveryParent: string,
    record: SplitUndoProgressRecord,
  ): Promise<void> => {
    await publishDurableSplitJson(
      recoveryParent,
      splitUndoProgressFileName(record.requestKey),
      'undo_progress',
      record.phase,
      record,
    );
  };

  const readSplitUndoProgress = async (
    recoveryParent: string,
    requestKey: string,
  ): Promise<SplitUndoProgressRecord | undefined> => {
    const filePath = join(
      recoveryParent,
      splitUndoProgressFileName(requestKey),
    );
    let stats: Awaited<ReturnType<typeof lstat>>;
    try {
      stats = await lstat(filePath);
    } catch (error) {
      if (Reflect.get(Object(error), 'code') === 'ENOENT') return undefined;
      throw error;
    }
    if (stats.isSymbolicLink() || !stats.isFile()) throw importInvalid();
    const raw = await readFile(filePath, 'utf8');
    let decoded: unknown;
    try {
      decoded = JSON.parse(raw);
    } catch (error) {
      throw importInvalid(error);
    }
    const parsed = parseSplitUndoProgressRecord(decoded);
    if (!parsed) throw importInvalid();
    return parsed;
  };

  const removeRecoveryDir =
    options.removeSplitRecoveryDir ??
    ((path: string): Promise<void> =>
      rm(path, { recursive: true, force: true }));

  const tryDiscardRecoveryRoot = async (
    recoveryRoot: string,
  ): Promise<{
    readonly discarded: boolean;
    readonly cleanupPending: boolean;
  }> => {
    try {
      await removeRecoveryDir(recoveryRoot);
      return { discarded: true, cleanupPending: false };
    } catch (error) {
      if (Reflect.get(Object(error), 'code') === 'ENOENT')
        return { discarded: true, cleanupPending: false };
      return { discarded: false, cleanupPending: true };
    }
  };

  const confineSplitRecoveryParentDurably = async (
    projectId: string,
  ): Promise<string> => {
    const root = resolve(options.dataRoot);
    const segments = [
      join(root, 'workspaces'),
      join(root, 'workspaces', projectId),
      join(root, 'workspaces', projectId, 'split-recovery'),
    ];
    const missing: string[] = [];
    for (const segment of segments) {
      try {
        await lstat(segment);
      } catch (error) {
        if (Reflect.get(Object(error), 'code') !== 'ENOENT') throw error;
        missing.push(segment);
      }
    }
    const parent = await confineDaemonSplitRecoveryParent(
      options.dataRoot,
      projectId,
      true,
    );
    if (parent === undefined) throw importInvalid();
    for (const created of missing) await flushSplitDir(dirname(created));
    return parent;
  };

  const split = async (
    { requireIdleSource, ...params }: SplitParams,
    context: CanopyHandlerContext,
  ): Promise<SplitResult> =>
    once(
      'core.chat.scope.split',
      params,
      context,
      async (_final, fingerprint) => {
        try {
          requireDaemonWriter();
          requireDaemonSplitRecoveryWriter(options.ownership);
          const { repository, fences } = requireHost();
          await confine(params.source);
          for (const target of params.targets)
            await confine(target.destination);
          const requestKey = requestKeyOf(context, params._meta.idempotencyKey);
          const holder = holderOf(context);
          return await admitScopes(
            fences,
            [params.source, ...params.targets.map((t) => t.destination)],
            holder,
            async () => {
              const activeTargets = params.targets.filter(
                (t) =>
                  (t.chatIds?.length ?? 0) > 0 ||
                  (t.archiveIds?.length ?? 0) > 0,
              );
              const hardChatIds = params.hardDeleteChatIds ?? [];
              const hardArchiveIds = params.hardDeleteArchiveIds ?? [];
              const recoveryId = splitRecoveryIdForRequest(requestKey);
              const sourceRunsTurn = async (): Promise<boolean> => {
                const source = await repository.getState(params.source);
                const attempts = new ChatTurnLaunchAttemptsView(
                  await repository.getTurnLaunchAttempts(params.source),
                  0,
                );
                return source.tabsFile.tabs.some((tab) =>
                  hasRunningTurn(tab, source, attempts),
                );
              };
              const refuseRunningSource = async (): Promise<void> => {
                let running: boolean;
                try {
                  running = await sourceRunsTurn();
                } catch (error) {
                  if (!(error instanceof ChatTurnLaunchAttemptsUnreadableError))
                    throw error;
                  throw splitSourceUnreadableError(error);
                }
                if (running) throw splitSourceRunningError(recoveryId);
                const source = await repository.getState(params.source);
                if (
                  source.tabsFile.tabs.some(({ id }) =>
                    hasQueuedMessage(id, source),
                  )
                )
                  throw splitMessageQueuedError(recoveryId);
              };
              if (
                activeTargets.length === 0 &&
                hardChatIds.length === 0 &&
                hardArchiveIds.length === 0
              ) {
                if (requireIdleSource === true) {
                  await repository.getRevision(params.source);
                  if (!repository.isAbsentScope(params.source))
                    await refuseRunningSource();
                }
                await repository.flushScope(params.source);
                return {
                  outcome: 'applied' as const,
                  destinations: [],
                  removedSourceChatIds: [],
                  removedSourceArchiveIds: [],
                };
              }
              const recoveryRoot = splitRecoveryRoot(
                params.source.projectId,
                recoveryId,
              );
              let existingProgress: SplitProgressRecord | undefined;
              const existingParent = await confineDaemonSplitRecoveryParent(
                options.dataRoot,
                params.source.projectId,
                false,
              );
              if (existingParent !== undefined) {
                let dirExists = true;
                try {
                  await lstat(recoveryRoot);
                } catch (error) {
                  if (Reflect.get(Object(error), 'code') === 'ENOENT')
                    dirExists = false;
                  else throw error;
                }
                if (dirExists) {
                  await assertSourceConfined(
                    recoveryRoot,
                    params.source.projectId,
                    'split_recovery',
                  );
                  existingProgress = await readSplitProgress(recoveryRoot);
                }
              }
              if (existingProgress) {
                if (
                  existingProgress.requestKey !== requestKey ||
                  existingProgress.fingerprint !== fingerprint
                )
                  throw new CanopyOperationError({
                    kind: 'conflict',
                    message:
                      'This idempotency key was used with other parameters.',
                    retry: { kind: 'never' },
                  });
                if (
                  existingProgress.phase === 'applied' &&
                  existingProgress.result
                )
                  return existingProgress.result;
              }

              await requireReadableScope(repository, params.source);
              let sourceState: Pick<ChatState, 'tabsFile' | 'archivesFile'> =
                await repository.getState(params.source);
              let sourceTabById = new Map(
                sourceState.tabsFile.tabs.map((tab) => [tab.id, tab]),
              );
              let sourceArchiveById = new Map(
                sourceState.archivesFile.archived.map((entry) => [
                  entry.tab.id,
                  entry,
                ]),
              );
              const allMovedChatIds: string[] = [];
              const allMovedArchiveIds: string[] = [];
              for (const target of activeTargets) {
                for (const chatId of target.chatIds ?? [])
                  allMovedChatIds.push(chatId);
                for (const archiveId of target.archiveIds ?? [])
                  allMovedArchiveIds.push(archiveId);
              }
              const removedSourceChatIds = [...allMovedChatIds, ...hardChatIds];
              const removedSourceArchiveIds = [
                ...allMovedArchiveIds,
                ...hardArchiveIds,
              ];

              const needFullPreflight =
                !existingProgress ||
                existingProgress.phase === 'compensated_failed';
              const requireIdle =
                requireIdleSource === true && needFullPreflight;
              if (requireIdle) await refuseRunningSource();
              const startsOver =
                existingProgress?.phase === 'compensated_failed' &&
                existingProgress.destinations.every(
                  ({ status }) =>
                    status === 'pending' || status === 'compensated',
                );
              if (needFullPreflight) {
                const sourceCounts = idsOf(sourceState);
                if (
                  sourceCounts.chats.length + sourceCounts.archives.length >
                  CORE_CHAT_SCOPE_MAX_ENTRIES
                )
                  throw tooLarge();
                for (const chatId of removedSourceChatIds) {
                  if (!sourceTabById.has(chatId))
                    throw splitEntryMissingError(
                      'A chat the split names was not found.',
                    );
                }
                for (const archiveId of removedSourceArchiveIds) {
                  if (!sourceArchiveById.has(archiveId))
                    throw splitEntryMissingError(
                      'An archived chat the split names was not found.',
                    );
                }
                for (const id of [
                  ...removedSourceChatIds,
                  ...removedSourceArchiveIds,
                ]) {
                  const tab =
                    sourceTabById.get(id) ?? sourceArchiveById.get(id)?.tab;
                  if (
                    tab?.role === 'primary' ||
                    isRegistryPrimaryChat(
                      params.source.projectId,
                      params.source.worktreeId,
                      id,
                    )
                  )
                    return {
                      outcome: 'rejected' as const,
                      refusal: new PrimaryChatProtectedError('move').refusal,
                      destinations: [],
                      removedSourceChatIds: [],
                      removedSourceArchiveIds: [],
                    };
                }
                for (const target of activeTargets) {
                  await requireReadableScope(repository, target.destination);
                  const destState = await repository.getState(
                    target.destination,
                  );
                  const held = idsOf(destState);
                  const destSet = new Set([...held.chats, ...held.archives]);
                  const incoming = [
                    ...(target.chatIds ?? []),
                    ...(target.archiveIds ?? []),
                  ];
                  const clashes = incoming.filter((id) => destSet.has(id));
                  if (clashes.length > 0)
                    throw new ChatScopeChatExistsError(clashes.sort());
                  if (
                    destSet.size + incoming.length >
                    CORE_CHAT_SCOPE_MAX_ENTRIES
                  )
                    throw tooLarge();
                }
              }

              let record: SplitProgressRecord;
              if (!existingProgress || startsOver) {
                const splitRecoveryParent =
                  await confineSplitRecoveryParentDurably(
                    params.source.projectId,
                  );
                await mkdir(recoveryRoot, { recursive: true });
                try {
                  if (startsOver)
                    for (const captured of [
                      'chat-storage-manifests',
                      'chat-storage-v2',
                    ])
                      await rm(join(recoveryRoot, captured), {
                        recursive: true,
                        force: true,
                      });
                  const capturedSource = await repository.captureScopeToStaging(
                    params.source,
                    recoveryRoot,
                    DAEMON_CHAT_SCOPE_STAGED_ID,
                    false,
                  );
                  sourceState = capturedSource;
                  sourceTabById = new Map(
                    sourceState.tabsFile.tabs.map((tab) => [tab.id, tab]),
                  );
                  sourceArchiveById = new Map(
                    sourceState.archivesFile.archived.map((entry) => [
                      entry.tab.id,
                      entry,
                    ]),
                  );
                  for (const chatId of removedSourceChatIds) {
                    if (!sourceTabById.has(chatId))
                      throw splitEntryMissingError(
                        'A chat the split names was not found.',
                      );
                  }
                  for (const archiveId of removedSourceArchiveIds) {
                    if (!sourceArchiveById.has(archiveId))
                      throw splitEntryMissingError(
                        'An archived chat the split names was not found.',
                      );
                  }
                  record = {
                    version: 1,
                    requestKey,
                    fingerprint,
                    source: params.source,
                    recoveryLocation: {
                      kind: 'splitRecovery',
                      projectId: params.source.projectId,
                      recoveryId,
                    },
                    removedSourceChatIds,
                    removedSourceArchiveIds,
                    sourceChatBaselines: computeChatBaselines(
                      capturedSource,
                      removedSourceChatIds,
                    ),
                    sourceArchiveBaselines: computeArchiveBaselines(
                      capturedSource,
                      removedSourceArchiveIds,
                    ),
                    phase: 'captured',
                    sourceRemoveAttempt: 0,
                    destinations: activeTargets.map((target, index) => ({
                      index,
                      destination: target.destination,
                      migratedChatIds: [...(target.chatIds ?? [])],
                      migratedArchiveIds: [...(target.archiveIds ?? [])],
                      status: 'pending',
                      copyAttempt:
                        existingProgress?.destinations[index]?.copyAttempt ?? 0,
                    })),
                  };
                  await writeSplitProgress(
                    recoveryRoot,
                    record,
                    splitRecoveryParent,
                  );
                } catch (error) {
                  if (!existingProgress)
                    await removeRecoveryDir(recoveryRoot).catch(
                      () => undefined,
                    );
                  if (
                    requireIdle &&
                    (await sourceRunsTurn().catch(() => false))
                  )
                    throw splitSourceRunningError(recoveryId, error);
                  throw error;
                }
              } else {
                await requireSplitRecoveryCopy(repository, recoveryRoot);
                record = existingProgress;
              }

              const removal = { refused: false };
              let activeCopyIndex: number | undefined;
              let sourceRemovalBegun =
                record.sourceRemoveAttempt > 0 ||
                record.phase === 'removing_source' ||
                record.phase === 'applied';
              try {
                if (
                  !sourceRemovalBegun &&
                  record.compensationBegun === true &&
                  record.phase !== 'compensated_failed'
                ) {
                  for (const dest of record.destinations) {
                    if (dest.status !== 'compensating') continue;
                    const current = await repository.getState(dest.destination);
                    if (!holdsMigratedEntries(current, dest))
                      throw new SplitCompensationResume(
                        record.errorMessage ??
                          'A previous split attempt is being compensated.',
                      );
                  }
                  for (const dest of record.destinations) {
                    if (dest.status !== 'compensating') continue;
                    dest.status =
                      dest.chatBaselines !== undefined &&
                      dest.archiveBaselines !== undefined
                        ? 'baselined'
                        : 'copied';
                    delete dest.rollbackMutationId;
                  }
                  delete record.compensationBegun;
                  await writeSplitProgress(recoveryRoot, record);
                }
                if (!sourceRemovalBegun)
                  for (const [index, target] of activeTargets.entries()) {
                    const progressDest = record.destinations[index];
                    if (!progressDest) throw importInvalid();
                    const targetChatIds = target.chatIds ?? [];
                    const targetArchiveIds = target.archiveIds ?? [];

                    if (existingProgress) {
                      if (progressDest.status === 'compensating')
                        throw new SplitDivergenceError(
                          'A split destination has unfinished compensation.',
                        );
                      await requireReadableScope(
                        repository,
                        target.destination,
                      );
                      if (
                        progressDest.status === 'copying' ||
                        progressDest.status === 'copied' ||
                        progressDest.status === 'baselined'
                      ) {
                        const copyCommitted =
                          progressDest.copyMutationId !== undefined &&
                          (await repository.hasMutation(
                            target.destination,
                            progressDest.copyMutationId,
                          ));
                        if (copyCommitted) {
                          if (
                            progressDest.status === 'baselined' &&
                            progressDest.chatBaselines !== undefined &&
                            progressDest.archiveBaselines !== undefined
                          ) {
                            continue;
                          }
                          const [currentDest, currentRevision] =
                            await Promise.all([
                              repository.getState(target.destination),
                              repository.getRevision(target.destination),
                            ]);
                          if (
                            !matchesPreCopySnapshot(
                              currentDest,
                              currentRevision,
                              progressDest,
                            )
                          ) {
                            throw new SplitDivergenceError(
                              'Destination changed after split copy committed and before baselines were persisted.',
                            );
                          }
                          progressDest.chatBaselines = computeChatBaselines(
                            currentDest,
                            targetChatIds,
                          );
                          progressDest.archiveBaselines =
                            computeArchiveBaselines(
                              currentDest,
                              targetArchiveIds,
                            );
                          progressDest.status = 'baselined';
                          await writeSplitProgress(recoveryRoot, record);
                          continue;
                        }
                        const currentDest = await repository.getState(
                          target.destination,
                        );
                        const heldChats = new Set(
                          currentDest.tabsFile.tabs.map((t) => t.id),
                        );
                        const heldArchives = new Set(
                          currentDest.archivesFile.archived.map(
                            (e) => e.tab.id,
                          ),
                        );
                        const clashes = [
                          ...targetChatIds.filter(
                            (id) => heldChats.has(id) || heldArchives.has(id),
                          ),
                          ...targetArchiveIds.filter(
                            (id) => heldChats.has(id) || heldArchives.has(id),
                          ),
                        ];
                        if (clashes.length > 0) {
                          activeCopyIndex = index;
                          throw new ChatScopeChatExistsError(clashes.sort());
                        }
                        progressDest.status = 'pending';
                        delete progressDest.copyMutationId;
                        delete progressDest.expectedRevisionAfterCopy;
                        delete progressDest.preCopyChatMetas;
                        delete progressDest.preCopyArchiveMetas;
                        delete progressDest.chatBaselines;
                        delete progressDest.archiveBaselines;
                        await writeSplitProgress(recoveryRoot, record);
                      } else {
                        const currentDest = await repository.getState(
                          target.destination,
                        );
                        const heldChats = new Set(
                          currentDest.tabsFile.tabs.map((t) => t.id),
                        );
                        const heldArchives = new Set(
                          currentDest.archivesFile.archived.map(
                            (e) => e.tab.id,
                          ),
                        );
                        const clashes = [
                          ...targetChatIds.filter(
                            (id) => heldChats.has(id) || heldArchives.has(id),
                          ),
                          ...targetArchiveIds.filter(
                            (id) => heldChats.has(id) || heldArchives.has(id),
                          ),
                        ];
                        if (clashes.length > 0) {
                          activeCopyIndex = index;
                          throw new ChatScopeChatExistsError(clashes.sort());
                        }
                      }
                    }

                    const attachmentNames = new Set(
                      target.attachmentNames ?? [],
                    );
                    const attachmentDirs =
                      target.attachmentDirRewrite ??
                      (attachmentNames.size > 0
                        ? {
                            fromDir: join(
                              resolve(options.dataRoot),
                              'workspaces',
                              params.source.projectId,
                              'attachments',
                              params.source.worktreeId,
                            ),
                            toDir: join(
                              resolve(options.dataRoot),
                              'workspaces',
                              target.destination.projectId,
                              'attachments',
                              target.destination.worktreeId,
                            ),
                          }
                        : undefined);
                    const tabs = targetChatIds.map((chatId) => {
                      const tab = sourceTabById.get(chatId);
                      if (!tab)
                        throw refusal(
                          'not_found',
                          'core.chat.notFound',
                          'A chat the split names was not found.',
                        );
                      return rewriteSplitTab(
                        tab,
                        target.checkoutPathRewrite,
                        attachmentNames,
                        attachmentDirs,
                      );
                    });
                    const archived = targetArchiveIds.map((archiveId) => {
                      const entry = sourceArchiveById.get(archiveId);
                      if (!entry)
                        throw refusal(
                          'not_found',
                          'core.chat.notFound',
                          'An archived chat the split names was not found.',
                        );
                      return {
                        ...entry,
                        tab: rewriteSplitTab(
                          entry.tab,
                          target.checkoutPathRewrite,
                          attachmentNames,
                          attachmentDirs,
                        ),
                      };
                    });
                    const movingSet = new Set(targetChatIds);
                    const pendingQuestions = (
                      sourceState.tabsFile.pendingQuestions ?? []
                    ).filter((q) => movingSet.has(q.chatId));
                    const metadata = {
                      tabsFile: {
                        version: sourceState.tabsFile.version,
                        tabs,
                        activeTabId:
                          tabs.find((t) => t.kind !== 'file')?.id ??
                          tabs[0]?.id ??
                          '',
                        ...(pendingQuestions.length > 0
                          ? { pendingQuestions }
                          : {}),
                      },
                      archivesFile: {
                        version: sourceState.archivesFile.version,
                        archived,
                      },
                    };
                    const transformMessage =
                      attachmentDirs && attachmentNames.size > 0
                        ? (message: MessageEntry): MessageEntry =>
                            rewriteSplitMessage(
                              message,
                              attachmentNames,
                              attachmentDirs,
                            )
                        : undefined;
                    const destRevisionBeforeCopy = await repository.getRevision(
                      target.destination,
                    );
                    progressDest.copyAttempt += 1;
                    const copyRequestKey = `${requestKey}:${fingerprint}:${index}:a${progressDest.copyAttempt}`;
                    progressDest.copyMutationId =
                      repository.copyRequestMutationId(
                        params.source,
                        target.destination,
                        [...targetChatIds, ...targetArchiveIds],
                        copyRequestKey,
                      );
                    progressDest.expectedRevisionAfterCopy =
                      destRevisionBeforeCopy + 1;
                    progressDest.preCopyChatMetas = computePreCopyChatMetas(
                      metadata.tabsFile,
                      targetChatIds,
                    );
                    progressDest.preCopyArchiveMetas =
                      computePreCopyArchiveMetas(
                        metadata.archivesFile,
                        targetArchiveIds,
                      );
                    delete progressDest.chatBaselines;
                    delete progressDest.archiveBaselines;
                    delete progressDest.rollbackMutationId;
                    progressDest.status = 'copying';
                    record.phase = 'copying';
                    delete record.compensationBegun;
                    await writeSplitProgress(recoveryRoot, record);
                    activeCopyIndex = index;
                    await repository.copyChats(
                      params.source,
                      target.destination,
                      metadata,
                      undefined,
                      transformMessage,
                      undefined,
                      requireIdle
                        ? (chats, state): void => {
                            const attempts = new ChatTurnLaunchAttemptsView(
                              state.turnLaunchAttempts,
                              0,
                            );
                            if (
                              [
                                ...chats,
                                ...sourceState.tabsFile.tabs.map(
                                  ({ id, unacceptedTurnEnds, turnEnds }) => ({
                                    id,
                                    unacceptedTurnEnds,
                                    turnEnds,
                                  }),
                                ),
                              ].some((chat) =>
                                hasRunningTurn(chat, state, attempts),
                              )
                            )
                              throw splitSourceRunningError(recoveryId);
                          }
                        : undefined,
                      undefined,
                      'move',
                      {
                        refuseExistingIds: true,
                        keepDestinationActivation: true,
                        requestKey: copyRequestKey,
                        format4Destination: 'any',
                      },
                    );
                    activeCopyIndex = undefined;
                    progressDest.status = 'copied';
                    await writeSplitProgress(recoveryRoot, record);
                    const committed = await repository.getState(
                      target.destination,
                    );
                    const committedRevision = await repository.getRevision(
                      target.destination,
                    );
                    if (
                      !matchesPreCopySnapshot(
                        committed,
                        committedRevision,
                        progressDest,
                      )
                    ) {
                      throw new SplitDivergenceError(
                        'Destination changed after split copy committed before baselines could be recorded.',
                      );
                    }
                    progressDest.chatBaselines = computeChatBaselines(
                      committed,
                      targetChatIds,
                    );
                    progressDest.archiveBaselines = computeArchiveBaselines(
                      committed,
                      targetArchiveIds,
                    );
                    progressDest.status = 'baselined';
                    await writeSplitProgress(recoveryRoot, record);
                  }

                if (
                  record.destinations.some(
                    (dest) =>
                      dest.status !== 'baselined' ||
                      dest.chatBaselines === undefined ||
                      dest.archiveBaselines === undefined,
                  )
                ) {
                  throw new SplitDivergenceError(
                    'Split destinations are not all baselined before source removal.',
                  );
                }

                if (!sourceRemovalBegun) {
                  for (const dest of record.destinations) {
                    const current = await repository.getState(dest.destination);
                    if (!holdsMigratedEntries(current, dest))
                      throw new SplitDivergenceError(
                        'A split destination no longer holds every migrated chat; the source was preserved.',
                      );
                  }
                }

                sourceRemovalBegun = true;
                let sourceAlreadyRemoved = false;
                const priorRemoveIds = new Set<string>();
                if (record.sourceRemoveMutationId) {
                  priorRemoveIds.add(record.sourceRemoveMutationId);
                }
                for (
                  let attempt = 1;
                  attempt <= record.sourceRemoveAttempt;
                  attempt += 1
                ) {
                  priorRemoveIds.add(
                    `scope-split-remove:${requestKey}:${fingerprint}:a${attempt}`,
                  );
                }
                for (const candidateMutationId of priorRemoveIds) {
                  if (
                    await repository.hasMutation(
                      params.source,
                      candidateMutationId,
                    )
                  ) {
                    sourceAlreadyRemoved = true;
                    break;
                  }
                }

                if (!sourceAlreadyRemoved) {
                  record.phase = 'removing_source';
                  record.sourceRemoveAttempt += 1;
                  const removeMutationId = `scope-split-remove:${requestKey}:${fingerprint}:a${record.sourceRemoveAttempt}`;
                  record.sourceRemoveMutationId = removeMutationId;
                  await writeSplitProgress(recoveryRoot, record);
                  await removeSourceEntriesConditional(
                    repository,
                    params.source,
                    removedSourceChatIds,
                    removedSourceArchiveIds,
                    record.sourceChatBaselines,
                    record.sourceArchiveBaselines,
                    removeMutationId,
                    requireIdle
                      ? (current, attempts): void => {
                          removal.refused = true;
                          if (
                            current.tabsFile.tabs.some((tab) =>
                              hasRunningTurn(tab, current, attempts),
                            )
                          )
                            throw splitSourceRunningError(recoveryId);
                          if (
                            current.tabsFile.tabs.some(({ id }) =>
                              hasQueuedMessage(id, current),
                            )
                          )
                            throw splitMessageQueuedError(recoveryId);
                          removal.refused = false;
                        }
                      : undefined,
                  );
                }

                const result: SplitResult = {
                  outcome: 'applied',
                  recoveryLocation: record.recoveryLocation,
                  destinations: record.destinations.map((dest) => ({
                    destination: dest.destination,
                    migratedChatIds: dest.migratedChatIds,
                    migratedArchiveIds: dest.migratedArchiveIds,
                    chatBaselines: dest.chatBaselines ?? [],
                    archiveBaselines: dest.archiveBaselines ?? [],
                  })),
                  removedSourceChatIds,
                  removedSourceArchiveIds,
                };
                record.phase = 'applied';
                record.result = result;
                delete record.errorMessage;
                await writeSplitProgress(recoveryRoot, record);
                return result;
              } catch (caught) {
                const preWriteRefusalOnActive =
                  caught instanceof ChatScopeChatExistsError ||
                  caught instanceof PrimaryChatProtectedError;
                const error =
                  requireIdle &&
                  activeCopyIndex !== undefined &&
                  !preWriteRefusalOnActive &&
                  (await sourceRunsTurn().catch(() => false))
                    ? splitSourceRunningError(recoveryId, caught)
                    : caught;
                const errorMessage =
                  error instanceof Error ? error.message : String(error);
                if (removal.refused) {
                  record.phase = 'compensating';
                  record.sourceRemoveAttempt = 0;
                  delete record.sourceRemoveMutationId;
                  try {
                    await writeSplitProgress(recoveryRoot, record);
                    sourceRemovalBegun = false;
                  } catch {}
                }
                if (
                  sourceRemovalBegun ||
                  record.phase === 'removing_source' ||
                  record.phase === 'applied' ||
                  error instanceof SplitDivergenceError
                ) {
                  record.phase = 'uncertain';
                  delete record.result;
                  record.errorMessage = errorMessage;
                  await writeSplitProgress(recoveryRoot, record).catch(
                    () => undefined,
                  );
                  throw new CanopyOperationError(
                    {
                      kind: 'internal',
                      message:
                        error instanceof SplitDivergenceError
                          ? error.message
                          : 'Split source removal outcome is uncertain; recovery copy was retained.',
                      details: { splitOutcome: 'uncertain', recoveryId },
                      retry: { kind: 'same_idempotency_key' },
                    },
                    error,
                  );
                }
                record.phase = 'compensating';
                let progressDurable = true;
                await writeSplitProgress(recoveryRoot, record).catch(() => {
                  progressDurable = false;
                });
                let compensationFailed = false;
                for (const dest of record.destinations) {
                  if (
                    dest.status === 'pending' ||
                    dest.status === 'compensated'
                  )
                    continue;
                  if (
                    dest.index === activeCopyIndex &&
                    preWriteRefusalOnActive
                  ) {
                    dest.status = 'compensated';
                    continue;
                  }
                  try {
                    const needsRollback =
                      dest.status === 'compensating' ||
                      (dest.copyMutationId !== undefined &&
                        (await repository.hasMutation(
                          dest.destination,
                          dest.copyMutationId,
                        )));
                    if (needsRollback) {
                      let rollbackMutationId =
                        dest.status === 'compensating'
                          ? dest.rollbackMutationId
                          : undefined;
                      if (rollbackMutationId === undefined) {
                        rollbackMutationId = `scope-split-rollback:${requestKey}:${fingerprint}:${dest.index}:a${dest.copyAttempt}`;
                        dest.rollbackMutationId = rollbackMutationId;
                        dest.status = 'compensating';
                        record.compensationBegun = true;
                        await writeSplitProgress(recoveryRoot, record);
                      }
                      const comp = await compensateDestinationEntries(
                        repository,
                        dest,
                        rollbackMutationId,
                      );
                      if (comp.diverged) {
                        compensationFailed = true;
                        continue;
                      }
                    }
                    dest.status = 'compensated';
                    await writeSplitProgress(recoveryRoot, record).catch(() => {
                      progressDurable = false;
                    });
                  } catch {
                    compensationFailed = true;
                  }
                }
                if (compensationFailed || !progressDurable) {
                  record.phase = 'uncertain';
                  delete record.result;
                  record.errorMessage = errorMessage;
                  await writeSplitProgress(recoveryRoot, record).catch(
                    () => undefined,
                  );
                  throw new CanopyOperationError(
                    {
                      kind: 'internal',
                      message:
                        'Split failed and destination compensation did not complete; recovery copy was retained.',
                      details: { splitOutcome: 'uncertain', recoveryId },
                      retry: { kind: 'same_idempotency_key' },
                    },
                    error,
                  );
                }
                if (error instanceof PrimaryChatProtectedError) {
                  await tryDiscardRecoveryRoot(recoveryRoot);
                  return {
                    outcome: 'rejected' as const,
                    refusal: error.refusal,
                    destinations: [],
                    removedSourceChatIds: [],
                    removedSourceArchiveIds: [],
                  };
                }
                record.phase = 'compensated_failed';
                record.errorMessage = errorMessage;
                try {
                  await writeSplitProgress(recoveryRoot, record);
                } catch (durabilityError) {
                  throw new CanopyOperationError(
                    {
                      kind: 'internal',
                      message:
                        'Split compensation could not be durably recorded; recovery copy was retained.',
                      details: { splitOutcome: 'uncertain', recoveryId },
                      retry: { kind: 'same_idempotency_key' },
                    },
                    durabilityError,
                  );
                }
                const translated = translateScopeWriteError(error);
                const translatedDetails =
                  typeof translated.payload.details === 'object' &&
                  translated.payload.details !== null &&
                  !Array.isArray(translated.payload.details)
                    ? translated.payload.details
                    : {};
                throw new CanopyOperationError(
                  {
                    ...translated.payload,
                    details: {
                      ...translatedDetails,
                      splitOutcome: 'compensated',
                    },
                  },
                  translated.runtimeCause ?? error,
                );
              }
            },
          );
        } catch (error) {
          throw translateScopeWriteError(error);
        }
      },
    );

  const whileHoldingChats = async <T>(
    repository: ChatStateV2Repository,
    scopes: readonly ScopeKey[],
    ids: ReadonlySet<string>,
    run: (held: ReadonlySet<string>) => Promise<T>,
  ): Promise<T> => {
    const held = new Set<string>();
    const releases: (() => void)[] = [];
    try {
      for (const scope of scopes) {
        if (held.size === ids.size) break;
        const here = new Set<string>();
        try {
          releases.push(
            await repository.acquireMutationGuard(
              scope,
              (current, mutations) => {
                if (mutations.length === 0) {
                  const { chats, archives } = idsOf(current);
                  for (const id of [...chats, ...archives])
                    if (ids.has(id)) here.add(id);
                  return;
                }
                const gone = new Set<string>();
                for (const mutation of mutations)
                  if (mutation.type === 'tab.removed') gone.add(mutation.tabId);
                  else if (mutation.type === 'archive.removed')
                    gone.add(mutation.chatId).add(mutation.archiveEntryId);
                for (const mutation of mutations)
                  if (mutation.type === 'tab.created')
                    gone.delete(mutation.tab.id);
                  else if (mutation.type === 'archive.upserted')
                    gone.delete(mutation.entry.tab.id);
                if ([...gone].some((id) => here.has(id)))
                  throw new CanopyOperationError({
                    kind: 'unavailable',
                    message: 'A split of this chat is being undone. Try again.',
                    retry: { kind: 'same_request', delayMs: 1_000 },
                  });
              },
            ),
          );
        } catch (error) {
          if (!repository.isAbsentScope(scope)) throw error;
        }
        for (const id of here) held.add(id);
      }
      return await run(held);
    } finally {
      for (const release of releases) release();
    }
  };

  const splitUndo = async (
    params: SplitUndoParams,
    context: CanopyHandlerContext,
  ): Promise<SplitUndoResult> =>
    once(
      'core.chat.scope.split.undo',
      params,
      context,
      async (_final, fingerprint) => {
        try {
          assertLocationProject(params.source, params.recoveryLocation);
          requireDaemonWriter();
          requireDaemonSplitRecoveryWriter(options.ownership);
          const { repository, fences } = requireHost();
          await confine(params.source);
          const destinations = params.destinations ?? [];
          for (const entry of destinations) await confine(entry.destination);
          const requestKey = requestKeyOf(context, params._meta.idempotencyKey);
          const holder = holderOf(context);
          const recoveryRoot = splitRecoveryRoot(
            params.recoveryLocation.projectId,
            params.recoveryLocation.recoveryId,
          );
          if (params.mode === 'discard') {
            return await fences.admitScopeWrite(
              params.source,
              holder,
              undefined,
              async () => {
                const parent = await confineDaemonSplitRecoveryParent(
                  options.dataRoot,
                  params.recoveryLocation.projectId,
                  false,
                );
                if (parent !== undefined) {
                  const existingUndo = await readSplitUndoProgress(
                    parent,
                    requestKey,
                  );
                  if (existingUndo) {
                    if (
                      existingUndo.requestKey !== requestKey ||
                      existingUndo.fingerprint !== fingerprint
                    )
                      throw new CanopyOperationError({
                        kind: 'conflict',
                        message:
                          'This idempotency key was used with other parameters.',
                        retry: { kind: 'never' },
                      });
                    if (
                      (existingUndo.phase === 'applied' ||
                        existingUndo.phase === 'rejected') &&
                      existingUndo.result
                    )
                      return existingUndo.result;
                  }
                }
                let discardedRecovery = true;
                let recoveryCleanupPending = false;
                if (parent !== undefined) {
                  let exists = true;
                  try {
                    await lstat(recoveryRoot);
                  } catch (error) {
                    if (Reflect.get(Object(error), 'code') === 'ENOENT')
                      exists = false;
                    else throw error;
                  }
                  if (exists) {
                    await assertSourceConfined(
                      recoveryRoot,
                      params.recoveryLocation.projectId,
                      'split_recovery',
                    );
                    const cleanup = await tryDiscardRecoveryRoot(recoveryRoot);
                    discardedRecovery = cleanup.discarded;
                    recoveryCleanupPending = cleanup.cleanupPending;
                  }
                }
                const result: SplitUndoResult = {
                  outcome: 'applied' as const,
                  restoredChatIds: [],
                  restoredArchiveIds: [],
                  prunedDestinations: [],
                  preservedDestinations: [],
                  discardedRecovery,
                  ...(recoveryCleanupPending
                    ? { recoveryCleanupPending: true as const }
                    : {}),
                };
                if (parent !== undefined) {
                  await writeSplitUndoProgress(parent, {
                    version: 1,
                    requestKey,
                    fingerprint,
                    source: params.source,
                    recoveryLocation: params.recoveryLocation,
                    mode: 'discard',
                    phase: 'applied',
                    restoredChatIds: [],
                    restoredArchiveIds: [],
                    prunedDestinations: [],
                    preservedDestinations: [],
                    result,
                  });
                }
                return result;
              },
            );
          }
          return await admitScopes(
            fences,
            [params.source, ...destinations.map((d) => d.destination)],
            holder,
            async () => {
              const parent = await confineDaemonSplitRecoveryParent(
                options.dataRoot,
                params.recoveryLocation.projectId,
                false,
              );
              const existingUndo =
                parent !== undefined
                  ? await readSplitUndoProgress(parent, requestKey)
                  : undefined;
              if (existingUndo) {
                if (
                  existingUndo.requestKey !== requestKey ||
                  existingUndo.fingerprint !== fingerprint
                )
                  throw new CanopyOperationError({
                    kind: 'conflict',
                    message:
                      'This idempotency key was used with other parameters.',
                    retry: { kind: 'never' },
                  });
                if (
                  (existingUndo.phase === 'applied' ||
                    existingUndo.phase === 'rejected') &&
                  existingUndo.result
                )
                  return existingUndo.result;
              }

              const discardIfPresent = async (
                record: SplitUndoProgressRecord,
              ): Promise<{
                readonly discarded: boolean;
                readonly cleanupPending: boolean;
              }> => {
                let exists = true;
                try {
                  await lstat(recoveryRoot);
                } catch (error) {
                  if (Reflect.get(Object(error), 'code') === 'ENOENT')
                    exists = false;
                  else throw error;
                }
                if (!exists) return { discarded: true, cleanupPending: false };
                await assertSourceConfined(
                  recoveryRoot,
                  params.recoveryLocation.projectId,
                  'split_recovery',
                );
                const ids = new Set([
                  ...record.restoredChatIds,
                  ...record.restoredArchiveIds,
                  ...destinations.flatMap((entry) => [
                    ...entry.migratedChatIds,
                    ...entry.migratedArchiveIds,
                  ]),
                ]);
                return whileHoldingChats(
                  repository,
                  [params.source, ...destinations.map((d) => d.destination)],
                  ids,
                  async (held) =>
                    held.size === ids.size
                      ? tryDiscardRecoveryRoot(recoveryRoot)
                      : { discarded: false, cleanupPending: false },
                );
              };

              if (
                existingUndo?.phase === 'discarding' &&
                parent !== undefined
              ) {
                const cleanup = await discardIfPresent(existingUndo);
                const result: SplitUndoResult = {
                  outcome: 'applied' as const,
                  restoredChatIds: existingUndo.restoredChatIds,
                  restoredArchiveIds: existingUndo.restoredArchiveIds,
                  prunedDestinations: existingUndo.prunedDestinations,
                  preservedDestinations: existingUndo.preservedDestinations,
                  discardedRecovery: cleanup.discarded,
                  ...(cleanup.cleanupPending
                    ? { recoveryCleanupPending: true as const }
                    : {}),
                };
                existingUndo.phase = 'applied';
                existingUndo.result = result;
                await writeSplitUndoProgress(parent, existingUndo);
                return result;
              }

              await requireReadableScope(repository, params.source);
              const undoImportMutationId = `scope-split-undo:${requestKey}:${fingerprint}`;
              let undoRecord: SplitUndoProgressRecord;
              const undoParent = parent;

              if (!existingUndo || existingUndo.phase === 'restoring_source') {
                const alreadyRestored =
                  existingUndo !== undefined &&
                  ((existingUndo.restoredChatIds.length === 0 &&
                    existingUndo.restoredArchiveIds.length === 0) ||
                    (await repository.hasMutation(
                      params.source,
                      undoImportMutationId,
                    )));
                if (alreadyRestored && existingUndo && undoParent) {
                  undoRecord = existingUndo;
                  undoRecord.phase = 'pruning_destinations';
                  await writeSplitUndoProgress(undoParent, undoRecord);
                } else {
                  if (undoParent === undefined) {
                    throw refusal(
                      'not_found',
                      'core.chat.scope.locationNotFound',
                      'The storage location was not found.',
                    );
                  }
                  await assertSourceConfined(
                    recoveryRoot,
                    params.recoveryLocation.projectId,
                    'split_recovery',
                  );
                  await requireSplitRecoveryCopy(repository, recoveryRoot);
                  let staged: Awaited<
                    ReturnType<ChatStateV2Repository['readStagedScope']>
                  >;
                  try {
                    staged = await repository.readStagedScope(
                      recoveryRoot,
                      DAEMON_CHAT_SCOPE_STAGED_ID,
                    );
                  } catch (error) {
                    throw error instanceof CanopyOperationError
                      ? error
                      : importInvalid(error);
                  }
                  if (!staged) throw importInvalid();
                  const currentSource = await repository.getState(
                    params.source,
                  );
                  const existingSource = new Set([
                    ...currentSource.tabsFile.tabs.map((tab) => tab.id),
                    ...currentSource.archivesFile.archived.map(
                      (entry) => entry.tab.id,
                    ),
                  ]);
                  const chatFilter = params.restoreChatIds
                    ? new Set(params.restoreChatIds)
                    : undefined;
                  const archiveFilter = params.restoreArchiveIds
                    ? new Set(params.restoreArchiveIds)
                    : undefined;
                  const tabsToRestore = staged.tabsFile.tabs.filter(
                    (tab) =>
                      !existingSource.has(tab.id) &&
                      (!chatFilter || chatFilter.has(tab.id)),
                  );
                  const archivesToRestore = staged.archivesFile.archived.filter(
                    (entry) =>
                      !existingSource.has(entry.tab.id) &&
                      (!archiveFilter || archiveFilter.has(entry.tab.id)),
                  );
                  if (
                    existingSource.size +
                      tabsToRestore.length +
                      archivesToRestore.length >
                    CORE_CHAT_SCOPE_MAX_ENTRIES
                  )
                    throw tooLarge();
                  const restoredChatIds = tabsToRestore.map((t) => t.id);
                  const restoredArchiveIds = archivesToRestore.map(
                    (e) => e.tab.id,
                  );
                  undoRecord = {
                    version: 1,
                    requestKey,
                    fingerprint,
                    source: params.source,
                    recoveryLocation: params.recoveryLocation,
                    mode: 'restore',
                    phase: 'restoring_source',
                    restoredChatIds,
                    restoredArchiveIds,
                    prunedDestinations: [],
                    preservedDestinations: [],
                  };
                  await writeSplitUndoProgress(undoParent, undoRecord);
                  if (
                    tabsToRestore.length > 0 ||
                    archivesToRestore.length > 0
                  ) {
                    const restoredSet = new Set(restoredChatIds);
                    const metadata = {
                      tabsFile: writtenTabsFile(
                        staged.tabsFile,
                        tabsToRestore.map(stripPendingBind),
                        (id) => (restoredSet.has(id) ? id : undefined),
                      ),
                      archivesFile: {
                        ...staged.archivesFile,
                        archived: archivesToRestore.map((entry) => ({
                          ...entry,
                          tab: stripPendingBind(entry.tab),
                        })),
                      },
                    };
                    try {
                      await repository.importStagedScope(
                        params.source,
                        recoveryRoot,
                        DAEMON_CHAT_SCOPE_STAGED_ID,
                        metadata,
                        {
                          merge: true,
                          mutationId: undoImportMutationId,
                        },
                      );
                    } catch (error) {
                      if (error instanceof PrimaryChatProtectedError) {
                        const rejectedResult: SplitUndoResult = {
                          outcome: 'rejected' as const,
                          refusal: error.refusal,
                          restoredChatIds: [],
                          restoredArchiveIds: [],
                          prunedDestinations: [],
                          preservedDestinations: [],
                          discardedRecovery: false,
                        };
                        undoRecord.phase = 'rejected';
                        undoRecord.result = rejectedResult;
                        await writeSplitUndoProgress(undoParent, undoRecord);
                        return rejectedResult;
                      }
                      throw error;
                    }
                  }
                  undoRecord.phase = 'pruning_destinations';
                  await writeSplitUndoProgress(undoParent, undoRecord);
                }
              } else {
                if (!undoParent) throw importInvalid();
                undoRecord = existingUndo;
              }

              for (
                let index = undoRecord.prunedDestinations.length;
                index < destinations.length;
                index += 1
              ) {
                const entry = destinations[index];
                if (!entry) continue;
                let removableChatIds: string[] = [];
                let removableArchiveIds: string[] = [];
                let hasDivergence = false;
                let evaluated = false;

                if (
                  entry.migratedChatIds.length > 0 ||
                  entry.migratedArchiveIds.length > 0
                ) {
                  const copied = new Set([
                    ...entry.migratedChatIds,
                    ...entry.migratedArchiveIds,
                  ]);
                  await whileHoldingChats(
                    repository,
                    [params.source],
                    copied,
                    (inSource) =>
                      repository.transactWith(
                        entry.destination,
                        (current, _revision, { turnLaunchAttempts }) => {
                          const evalResult = evaluateBaselinePrune(
                            current,
                            entry.migratedChatIds.filter((id) =>
                              inSource.has(id),
                            ),
                            entry.migratedArchiveIds.filter((id) =>
                              inSource.has(id),
                            ),
                            entry.chatBaselines,
                            entry.archiveBaselines ?? [],
                            holdsWaitingMessage(current, turnLaunchAttempts),
                          );
                          removableChatIds = evalResult.removableChatIds;
                          removableArchiveIds = evalResult.removableArchiveIds;
                          const here = idsOf(current);
                          hasDivergence =
                            evalResult.hasDivergence ||
                            [...here.chats, ...here.archives].some(
                              (id) => copied.has(id) && !inSource.has(id),
                            );
                          evaluated = true;
                          return [
                            ...removableChatIds.map((tabId) => ({
                              type: 'tab.removed' as const,
                              tabId,
                            })),
                            ...removableArchiveIds.map((archiveId) => ({
                              type: 'archive.removed' as const,
                              archiveEntryId: archiveId,
                              chatId: archiveId,
                            })),
                          ];
                        },
                        {
                          source: 'migration',
                          mutationId: `scope-split-prune:${requestKey}:${fingerprint}:${index}`,
                        },
                      ),
                  );
                  if (!evaluated) {
                    const current = await repository.getState(
                      entry.destination,
                    );
                    const evalResult = evaluateBaselinePrune(
                      current,
                      entry.migratedChatIds,
                      entry.migratedArchiveIds,
                      entry.chatBaselines,
                      entry.archiveBaselines ?? [],
                    );
                    hasDivergence =
                      evalResult.hasDivergence ||
                      evalResult.removableChatIds.length > 0 ||
                      evalResult.removableArchiveIds.length > 0;
                    const heldTabs = new Set(
                      current.tabsFile.tabs.map((t) => t.id),
                    );
                    const heldArchives = new Set(
                      current.archivesFile.archived.map((e) => e.tab.id),
                    );
                    removableChatIds = entry.migratedChatIds.filter(
                      (id) => !heldTabs.has(id) && !heldArchives.has(id),
                    );
                    removableArchiveIds = entry.migratedArchiveIds.filter(
                      (id) => !heldArchives.has(id) && !heldTabs.has(id),
                    );
                  }
                }
                if (hasDivergence)
                  undoRecord.preservedDestinations.push(entry.destination);
                undoRecord.prunedDestinations.push({
                  destination: entry.destination,
                  removedChatIds: removableChatIds,
                  removedArchiveIds: removableArchiveIds,
                  preserved: hasDivergence,
                });
                await writeSplitUndoProgress(undoParent, undoRecord);
              }

              let discardedRecovery = false;
              let recoveryCleanupPending = false;
              if (params.discardRecovery === true) {
                undoRecord.phase = 'discarding';
                await writeSplitUndoProgress(undoParent, undoRecord);
                const cleanup = await discardIfPresent(undoRecord);
                discardedRecovery = cleanup.discarded;
                recoveryCleanupPending = cleanup.cleanupPending;
              }
              const result: SplitUndoResult = {
                outcome: 'applied' as const,
                restoredChatIds: undoRecord.restoredChatIds,
                restoredArchiveIds: undoRecord.restoredArchiveIds,
                prunedDestinations: undoRecord.prunedDestinations,
                preservedDestinations: undoRecord.preservedDestinations,
                discardedRecovery,
                ...(recoveryCleanupPending
                  ? { recoveryCleanupPending: true as const }
                  : {}),
              };
              undoRecord.phase = 'applied';
              undoRecord.result = result;
              await writeSplitUndoProgress(undoParent, undoRecord);
              return result;
            },
          );
        } catch (error) {
          throw translateScopeWriteError(error);
        }
      },
    );

  const workflowArchive = async (
    params: WorkflowArchiveParams,
    context: CanopyHandlerContext,
  ): Promise<WorkflowArchiveResult> =>
    once(
      'core.chat.scope.workflowArchive',
      params,
      context,
      async (_final, fingerprint) => {
        try {
          requireDaemonWriter();
          const { repository } = requireHost();
          try {
            return await runWorkflowArchive(
              {
                dataRoot: options.dataRoot,
                repository,
                ...(options.workflowRecordSealer && {
                  sealer: options.workflowRecordSealer,
                }),
              },
              params,
              fingerprint,
            );
          } catch (error) {
            const refusal = translateScopeWriteError(error);
            const archivedChats = await archivedLibraryChats(
              repository,
              params,
            ).catch((unread: unknown) => {
              logScopeError(
                '[chat-scope] Reading a workflow archive failed',
                unread,
              );
              return undefined;
            });
            throw workflowArchiveRefusal(refusal, archivedChats);
          }
        } catch (error) {
          throw translateScopeWriteError(error);
        }
      },
    );

  const flatSplit = (
    params: FlatSplitParams,
    context: CanopyHandlerContext,
  ): Promise<FlatSplitResult> =>
    once('core.chat.scope.flatSplit', params, context, async () => {
      try {
        requireDaemonWriter();
        const { repository, fences } = requireHost();
        const holder = holderOf(context);
        return await runFlatChatSplit(
          {
            dataRoot: options.dataRoot,
            repository,
            confine,
            admit: (scopes, run) => admitScopes(fences, scopes, holder, run),
            isRetiring: (scope) => isRetiringWorkEntry(options.dataRoot, scope),
            onChatFailure: (error) =>
              logScopeError('[chat-scope] Splitting a flat chat failed', error),
          },
          params,
        );
      } catch (error) {
        throw translateScopeWriteError(error);
      }
    });

  const adhocMigrate = createDaemonChatAdhocMigrateHandler({
    dataRoot: options.dataRoot,
    ownership: options.ownership,
    getRepository: options.getRepository,
    getFences: options.getFences,
  });
  const forkWorktree = createDaemonChatWorktreeForkHandler({
    dataRoot: options.dataRoot,
    ownership: options.ownership,
    getRepository: options.getRepository,
    getFences: options.getFences,
  });

  const definitions = CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS;
  const module = defineRuntimeModule({
    name: DAEMON_CHAT_SCOPE_MODULE,
    plane: 'core',
    definitions: {
      queries: {},
      instructions: {
        'core.chat.scope.capture': definitions['core.chat.scope.capture'],
        'core.chat.scope.copy': definitions['core.chat.scope.copy'],
        'core.chat.scope.deletion.abort':
          definitions['core.chat.scope.deletion.abort'],
        'core.chat.scope.deletion.begin':
          definitions['core.chat.scope.deletion.begin'],
        'core.chat.scope.deletion.complete':
          definitions['core.chat.scope.deletion.complete'],
        'core.chat.scope.flatSplit': definitions['core.chat.scope.flatSplit'],
        'core.chat.scope.flush': definitions['core.chat.scope.flush'],
        'core.chat.scope.import': definitions['core.chat.scope.import'],
        'core.chat.scope.setExecutionContext':
          definitions['core.chat.scope.setExecutionContext'],
        'core.chat.scope.importTabs': definitions['core.chat.scope.importTabs'],
        'core.chat.scope.split': definitions['core.chat.scope.split'],
        'core.chat.scope.split.undo': definitions['core.chat.scope.split.undo'],
        'core.chat.scope.workflowArchive':
          definitions['core.chat.scope.workflowArchive'],
        'core.chat.tabs.adhocMigrate':
          CORE_CHAT_ADHOC_MIGRATE_INSTRUCTION_DEFINITIONS[
            'core.chat.tabs.adhocMigrate'
          ],
        'core.chat.tabs.forkWorktree':
          CORE_CHAT_WORKTREE_FORK_INSTRUCTION_DEFINITIONS[
            'core.chat.tabs.forkWorktree'
          ],
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.chat.scope.setExecutionContext': (params, context) =>
          setExecutionContext(
            CoreChatScopeSetExecutionContextParamsSchema.parse(params),
            context,
          ),
        'core.chat.scope.capture': (params, context) =>
          capture(CoreChatScopeCaptureParamsSchema.parse(params), context),
        'core.chat.scope.copy': (params, context) =>
          copy(CoreChatScopeCopyParamsSchema.parse(params), context),
        'core.chat.scope.deletion.abort': (params, context) =>
          abort(CoreChatScopeDeletionAbortParamsSchema.parse(params), context),
        'core.chat.scope.deletion.begin': (params, context) =>
          begin(CoreChatScopeDeletionBeginParamsSchema.parse(params), context),
        'core.chat.scope.deletion.complete': (params, context) =>
          complete(
            CoreChatScopeDeletionCompleteParamsSchema.parse(params),
            context,
          ),
        'core.chat.scope.flatSplit': (params, context) =>
          flatSplit(CoreChatScopeFlatSplitParamsSchema.parse(params), context),
        'core.chat.scope.flush': (params, context) =>
          flush(CoreChatScopeFlushParamsSchema.parse(params), context),
        'core.chat.scope.import': (params, context) =>
          importScope(CoreChatScopeImportParamsSchema.parse(params), context),
        'core.chat.scope.importTabs': (params, context) =>
          importTabs(
            CoreChatScopeImportTabsParamsSchema.parse(params),
            context,
          ),
        'core.chat.scope.split': (params, context) =>
          split(CoreChatScopeSplitParamsSchema.parse(params), context),
        'core.chat.scope.split.undo': (params, context) =>
          splitUndo(CoreChatScopeSplitUndoParamsSchema.parse(params), context),
        'core.chat.scope.workflowArchive': (params, context) =>
          workflowArchive(
            CoreChatScopeWorkflowArchiveParamsSchema.parse(params),
            context,
          ),
        'core.chat.tabs.adhocMigrate': (params, context) =>
          adhocMigrate(
            CoreChatTabsAdhocMigrateParamsSchema.parse(params),
            context,
          ),
        'core.chat.tabs.forkWorktree': (params, context) =>
          forkWorktree(
            CoreChatTabsForkWorktreeParamsSchema.parse(params),
            context,
          ),
      },
      streams: {},
    },
  });
  return Object.assign(module, {
    replayDeletionRecords,
  });
}

function writeScopeOf(params: unknown): ScopeKey | undefined {
  if (typeof params !== 'object' || params === null) return undefined;
  const projectId: unknown = Reflect.get(params, 'projectId');
  const worktreeId: unknown = Reflect.get(params, 'worktreeId');
  if (typeof projectId === 'string' && typeof worktreeId === 'string')
    return { projectId, worktreeId };
  const scope: unknown =
    Reflect.get(params, 'scope') ?? Reflect.get(params, 'recipient');
  if (typeof scope !== 'object' || scope === null) return undefined;
  const workspaceId: unknown =
    Reflect.get(scope, 'workspaceId') ?? Reflect.get(scope, 'projectId');
  const scopeWorktreeId: unknown = Reflect.get(scope, 'worktreeId');
  return typeof workspaceId === 'string' && typeof scopeWorktreeId === 'string'
    ? { projectId: workspaceId, worktreeId: scopeWorktreeId }
    : undefined;
}

export const DAEMON_CHAT_SCOPE_DELETING_REASON = CHAT_SCOPE_DELETING_REASON;

export interface ChatScopeAdmissionOptions {
  readonly ownership: readonly StorageOwnershipRow[];
  readonly onRefused?: (
    params: unknown,
    context: CanopyHandlerContext,
  ) => Promise<void>;
}

type RefusedInstruction = RuntimeModule['definitions']['instructions'][string];

function declaredScopeDeletingError(
  definition: RefusedInstruction | undefined,
): CanopyOperationError {
  const error = chatScopeDeletingError();
  if (!definition || definition.error.safeParse(error.payload).success)
    return error;
  const { kind, message, retry } = error.payload;
  return new CanopyOperationError({ kind, message, retry }, error);
}

export function wrapChatModuleWithScopeAdmission(
  module: RuntimeModule,
  getFences: () => ChatScopeFenceRegistry | undefined,
  options: ChatScopeAdmissionOptions,
): RuntimeModule {
  const { guardBotStorage: defaultGuard } =
    createDaemonRepositoryPortS4Members();
  const botGuard = (
    projectId: string,
    targets: readonly string[],
  ): Promise<void> =>
    classifyChatScopeProject(projectId) === 'bot'
      ? guardDaemonChatBotStorage(projectId, targets)
      : defaultGuard(projectId, targets);
  const refuse = async (
    fences: ChatScopeFenceRegistry,
    params: object,
    scope: ScopeKey,
    context: CanopyHandlerContext,
    definition: RefusedInstruction | undefined,
  ): Promise<unknown> => {
    requireDaemonChatWriter(options.ownership);
    if (Reflect.get(params, 'recipient') !== undefined) {
      await preflightScope(scope, botGuard);
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.chat.visual.stage.unavailable',
        message: 'The visual could not be staged for this chat.',
        retry: { kind: 'never' },
      });
    }
    const commandId: unknown = Reflect.get(params, 'commandId');
    if (definition?.idempotency !== 'keyed' || typeof commandId !== 'string') {
      await options.onRefused?.(params, context);
      throw declaredScopeDeletingError(definition);
    }
    const meta: unknown = Reflect.get(params, '_meta');
    const key: unknown =
      typeof meta === 'object' && meta !== null
        ? Reflect.get(meta, 'idempotencyKey')
        : undefined;
    if (key !== commandId)
      throw invalid('Chat command ID and idempotency key must match.');
    await preflightScope(scope, botGuard);
    return {
      commandId,
      revision: fences.fencedRevision(scope),
      outcome: 'rejected',
      reason: DAEMON_CHAT_SCOPE_DELETING_REASON,
    };
  };
  const instructions = Object.fromEntries(
    Object.entries(module.handlers.instructions).map(([name, handler]) => [
      name,
      async (
        params: unknown,
        context: CanopyHandlerContext,
      ): Promise<unknown> => {
        const fences = getFences();
        const scope = writeScopeOf(params);
        const run = (): Promise<unknown> =>
          Promise.resolve(handler(params, context));
        if (!fences || !scope) return run();
        if (fences.refusesCommand(scope))
          return refuse(
            fences,
            params as object,
            scope,
            context,
            module.definitions.instructions[name],
          );
        return fences.runAdmitted(scope, run);
      },
    ]),
  );
  return {
    ...module,
    handlers: { ...module.handlers, instructions },
  };
}
