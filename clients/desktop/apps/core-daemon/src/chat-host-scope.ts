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
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { expireAppAdvisorArchives } from '@canopy/core-runtime/node/app-advisor';
import { PrimaryChatProtectedError } from '@canopy/core-runtime/node/chat/host/messaging/primary-chat-protected-error';
import { validateChatScopeIds } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import { parseWorkEntryRegistry } from '@canopy/core-runtime/node/work-entries/codec';
import {
  isSavedWorktreeReference,
  readEveryWorktreeRow,
  worktreeIdForSavedReference,
  worktreeIdOfRow,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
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
  CORE_CHAT_SCOPE_FENCE_TTL_MS,
  CORE_CHAT_SCOPE_GRANTS,
  CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_SCOPE_MAX_ENTRIES,
  CORE_CHAT_SCOPE_READ_ONLY_CODE,
  CoreWorktreeResidueArchiveManifestSchema,
  CoreChatScopeCaptureParamsSchema,
  CoreChatScopeCopyParamsSchema,
  CoreChatScopeDeletionAbortParamsSchema,
  CoreChatScopeDeletionBeginParamsSchema,
  CoreChatScopeDeletionCompleteParamsSchema,
  CoreChatScopeFlushParamsSchema,
  CoreChatScopeImportParamsSchema,
  CoreChatScopeImportTabsParamsSchema,
  CoreChatScopeSplitParamsSchema,
  CoreChatScopeSplitResultSchema,
  CoreChatScopeSplitUndoParamsSchema,
  CoreChatScopeWorkflowArchiveParamsSchema,
  CoreChatScopeSplitUndoResultSchema,
  type CanopyCallerDescriptor,
  type CanopyOperationCode,
  type CanopySchemaOutput,
  type CoreChatStorageLocation,
} from '@canopy/protocol/canopy-core';
import {
  classifyChatScopeProject,
  APP_ADVISOR_PROJECT_ID,
  isLegacyWorkflowArchiveScopeId,
  isWorkflowAssistantScopeId,
  PIPELINE_EDITOR_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import { stableStringify } from '@canopy/protocol/plans';
import {
  CHAT_SCOPE_WRITER_LOCKS_DIRECTORY,
  assertChatStagingWriter,
  chatImportStaging,
  confineDaemonChatStagingParent,
  guardDaemonChatBotStorage,
  readChatScopeDeletionRecord,
  readChatScopeDeletionRecords,
  removeChatScopeDeletionRecord,
  resolveDaemonChatStorageDirectory,
  withArchiveCaptureWriter,
  writeChatScopeDeletionRecord,
  type ChatScopeDeletionRecord,
} from './chat-host-ports';
import {
  runWorkflowArchive,
  type WorkflowArchiveOptions,
  type WorkflowArchiveParams,
  type WorkflowArchiveResult,
} from './chat-host-workflow-archive';
import {
  assertNoSymlinkChain,
  assertDerivedChatStorageConfined,
  translateChatReadError,
} from './chat-host-reads';
import {
  createDaemonRepositoryPortS4Members,
  daemonBotStorageAuthority,
  DaemonRepositoryPortRefusalError,
} from './chat-repository-port';

/*
 * CAN-9199 S27a: the chat scope flush and deletion fence on the daemon chat
 * host: `core.chat.scope.flush`, `core.chat.scope.deletion.begin`,
 * `core.chat.scope.deletion.complete` and `core.chat.scope.deletion.abort`.
 *
 * Parity with Electron main's ChatStateService
 * (apps/desktop-app/src/main/services/chat-state-service.ts):
 * - flush is `flushScope` / `flushScopeForArchivedContainerCaptureDuringDeletion`
 *   (`repository.flushScope`, with `allowDuringScopeDeletion` only inside the
 *   caller's own fence).
 * - a `service` fence is `runWithScopeDeletionLifecycle`: a ref-counted close
 *   of chat command admission that waits for admitted commands to drain.
 * - a `storage` fence is `runWithScopeDeletion`: the same, plus
 *   `repository.runWithScopeDeletion` held for the fence's lifetime.
 * - complete with `wipe` is `deleteScope`: a Primary chat check and one
 *   `transactWith` removing every tab and archive entry
 *   (`allowDuringScopeDeletion`, `allowPrimaryScopeDeletion`), then
 *   `repository.deleteEmptyScope`, under a storage fence. Revoking the
 *   scope's chat secrets stays in Electron main, where they live.
 *
 * What the daemon adds, as the protocol asks: every fence is bounded by its
 * `ttlMs` (1 s to 15 min) and ends on its own, as an abort, when it expires
 * or when the client lease it was begun under ends (the connection dropped
 * past its reconnect grace, or the lease was released); a fence a complete
 * or abort has claimed belongs to that call and neither expiry nor a lease
 * end releases it mid-wipe; begin refuses while one of the scope's turns is
 * live, and the scope admits no new turn while fenced; a wipe of more than
 * CORE_CHAT_SCOPE_MAX_ENTRIES chats and archive entries refuses
 * `core.chat.scope.tooLarge` before any write; a fence belongs to the
 * caller and lease that began it, and any other caller is told it does not
 * exist; flush refuses `core.chat.scope.deleting` while any fence holds the
 * scope, unless it names the caller's own fence and every fence on the
 * scope is the caller's.
 *
 * CAN-9176 S15 adds `core.chat.scope.capture`, `.import` and `.copy` on the
 * same fences: each is admitted through the registry
 * (`ChatScopeFenceRegistry.admitScopeWrite`), so it refuses
 * `core.chat.scope.deleting` while a fence holds a scope it names, is counted
 * while it runs so a new fence waits for it, and refuses
 * `core.chat.scope.storageUnresolved` when a scope's storage does not
 * resolve; only a capture may run inside the caller's own fence, as flush
 * does. Each refuses a scope below format 4 as read-only
 * (`core.chat.scopeReadOnly`), and an import's staged source must be format
 * 4. Locations: a location's project id must be the scope's project id, and
 * besides host-owned staging and split recovery (CAN-9908), only capture into
 * the matching Work Entry archive on the caller's storage fence is served
 * (CAN-9912 S27b). Archive import and standalone histories still refuse. An
 * import or copy never overwrites: an incoming
 * chat or archive id the scope already holds refuses with `already_exists`.
 *
 * Grants: flush needs its own `core.chat.flush` (CAN-9176 S15; never
 * `core.chat.write`); every other operation needs `core.chat.host`. Only the
 * launching desktop's proven peer holds them (`daemon.ts`).
 */

/** The eleven scope instructions this module registers, sorted. */
export const DAEMON_CHAT_SCOPE_OPERATIONS = [
  'core.chat.scope.capture',
  'core.chat.scope.copy',
  'core.chat.scope.deletion.abort',
  'core.chat.scope.deletion.begin',
  'core.chat.scope.deletion.complete',
  'core.chat.scope.flush',
  'core.chat.scope.import',
  'core.chat.scope.importTabs',
  'core.chat.scope.split',
  'core.chat.scope.split.undo',
  'core.chat.scope.workflowArchive',
] as const;

export const DAEMON_CHAT_SCOPE_MODULE = 'core.daemon.chat-scope';

/**
 * The grants the launching desktop's proven peer gets where the module is
 * composed. Never a window, the owner, the CLI, Portal or another peer.
 */
export const DAEMON_CHAT_SCOPE_PEER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [CORE_CHAT_SCOPE_GRANTS.host, CORE_CHAT_SCOPE_GRANTS.flush];

/**
 * The scope id a staging area holds its one captured scope under, so a
 * capture of one worktree's chats imports into another's (CAN-9176 S15).
 */
export const DAEMON_CHAT_SCOPE_STAGED_ID = 'staged';

/** Bound on symlink checks under an import source. */
const MAX_SOURCE_DEPTH = 32;

/** The most fences the daemon holds at once, across every scope. */
export const DAEMON_CHAT_SCOPE_MAX_FENCES = 256;

/** How many keyed results, and ended fence ids, the module remembers. */
const MAX_REMEMBERED = 4_096;

type ScopeKey = { readonly projectId: string; readonly worktreeId: string };
type FenceKind = 'service' | 'storage';

// The scope operations stay out of the composed core registries (scope.ts),
// so their types come from their own definitions.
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

/** Electron main's `chatScopeLifecycleKey`. */
function lifecycleKey(scope: ScopeKey): string {
  return `${scope.projectId}\u0000${scope.worktreeId}`;
}

/**
 * The storage a scope's chats live in, as ChatStateV2Repository keys its
 * scope entry (`entry`: `ChatStorageV2.fromLegacyPaths(resolve(scope))
 * .directory`). Every accepted alias of one storage (a worktree id and its
 * legacy storage key, which `worktreeStorageKey` resolves to the same
 * directory) has the same identity, so the fences, command admission, flush
 * and live-turn counts of one storage are one set of counters.
 *
 * Fails closed: a scope whose paths do not resolve, for any reason, refuses
 * with `core.chat.scope.storageUnresolved` and has no key. It never falls
 * back to its raw ids, since a transient resolution failure would then count
 * an admission or a fence under a key the canonical storage never shares.
 */
export function chatScopeStorageIdentity(scope: ScopeKey): string {
  try {
    return resolveDaemonChatStorageDirectory(scope.projectId, scope.worktreeId);
  } catch (error) {
    throw chatScopeStorageUnresolvedError(error);
  }
}

/**
 * `core.chat.scope.storageUnresolved`: the scope's storage did not resolve,
 * so nothing is admitted, fenced or counted. The cause stays in the daemon.
 */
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

/** `core.chat.scope.deleting`: a fence holds the scope. */
export function chatScopeDeletingError(): CanopyOperationError {
  return scopeError(
    'failed_precondition',
    'core.chat.scope.deleting',
    'The chat scope is being deleted.',
  );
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

/** The repository's own refusal while a scope's storage is fenced. */
function isRepositoryDeletingError(error: unknown): boolean {
  return (
    error instanceof Error && error.message === 'Chat scope is being deleted'
  );
}

/** The caller, as its session names it: what keyed results are bound to. */
function callerOf(caller: CanopyCallerDescriptor): string {
  return JSON.stringify([
    caller.principalId,
    caller.clientInstanceId,
    caller.authorityId,
  ]);
}

/**
 * Who holds a fence: the caller that began it and the client lease the
 * control plane admitted the begin under (the operations are lease-bound in
 * `daemon.ts`), so two sessions sharing a client instance id never share a
 * fence.
 */
function holderOf(context: CanopyHandlerContext): string {
  return JSON.stringify([
    callerOf(context.caller),
    context.lease?.leaseId ?? null,
  ]);
}

/** Begin refuses while a turn of the scope runs: the fence would not settle it. */
function turnLive(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message: 'A chat turn is still running in this scope.',
    details: { reason: 'turn_live' },
    retry: { kind: 'never' },
  });
}

function fencesClosed(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: 'The chat scope fences are closed.',
    retry: { kind: 'never' },
  });
}

/** The replay's own fence lifetime and holder (CAN-9908). */
const DELETION_REPLAY_TTL_MS = 60_000;
const DELETION_REPLAY_HOLDER = 'core-daemon:chat-scope-deletion-replay';
/**
 * CAN-9908 fix round 3b (I2): a pending record's retry backoff, doubling
 * from the base to the cap, and how many storage identities one pass
 * replays at a time.
 */
export const DELETION_REPLAY_RETRY_BASE_MS = 1_000;
export const DELETION_REPLAY_RETRY_MAX_MS = 60_000;
const DELETION_REPLAY_CONCURRENCY = 4;

/** A failure no caller sees, on the daemon's stderr log. */
function logScopeError(message: string, error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}: ${detail}\n`);
}

/** A live turn a teardown begin can stop (CAN-9908). */
interface LiveTurn {
  readonly settled: Promise<unknown>;
  readonly stop: () => unknown;
}

/** How long a teardown begin waits for the turns it stopped (CAN-9908). */
export const DAEMON_CHAT_SCOPE_TURN_TEARDOWN_MS = 30_000;

interface Fence {
  readonly id: string;
  readonly scope: ScopeKey;
  readonly key: string;
  readonly kind: FenceKind;
  readonly holder: string;
  /** The client lease the begin was admitted under; its end aborts the fence. */
  readonly leaseId: string | undefined;
  /** The lifetime asked at begin; a flush inside the fence renews it (CAN-9908). */
  readonly ttlMs: number;
  expiresAtMs: number;
  /** The scope's revision once the fence held, for fenced command answers. */
  readonly revision: number;
  timer?: ReturnType<typeof setTimeout>;
  /** Ends the held `repository.runWithScopeDeletion` of a storage fence. */
  releaseStorage?: () => void;
  /** Settles once the storage fence's repository hold has ended. */
  storageEnded?: Promise<void>;
  /**
   * CAN-9908 fix round 2 (A): its holder renewed it by fence id, so it is the
   * holder's authority for a removal's steps already under way: the end of
   * its client lease no longer ends it, only its expiry, complete, abort or
   * the host's stop.
   */
  renewed?: boolean;
  /** Keeps reads from initializing a scope this fence found without storage. */
  releaseMissing?: () => void;
}

export interface ChatScopeFenceRegistryOptions {
  readonly now?: () => number;
  /** Logs a failure no caller sees (an expiry's release); never throws. */
  readonly onError?: (error: unknown, context: string) => void;
  /**
   * The canonical storage a scope names (`chatScopeStorageIdentity` where the
   * host composes the registry): every count is keyed by it, never by the
   * scope's raw ids. It throws when the storage does not resolve, and every
   * registry call then refuses before it counts anything. Defaults to the raw
   * ids only for a registry composed with no storage at all.
   */
  readonly storageIdentity?: (scope: ScopeKey) => string;
  /**
   * CAN-9199 CQ-2c-0: the scope's half of the daemon chat queue, frozen as
   * Electron main's `beginWorktreeDeletion` freezes its own (the host
   * composes it over its queue), under the scope's storage identity so every
   * id naming that storage (the worktree UUID, its legacy storage key) is
   * frozen whichever one the first fence named. Begun when a scope's first fence holds;
   * settled when its last fence ends: committed, discarding the scope's
   * queued sends, when every fence on the scope ended by a complete that
   * applied, or when a wipe under any of them began removing the scope's
   * chats; else rolled back.
   */
  readonly queueDeletion?: (
    scope: ScopeKey,
    storageIdentity: string,
  ) => ChatScopeQueueDeletion;
}

/** The queue half of a scope deletion (`ChatQueueWorktreeDeletion`). */
export interface ChatScopeQueueDeletion {
  /**
   * Discards the scope's queued sends, in memory and, unless
   * `chatsRemoved` (a wipe began removing the scope's chats, whose stored
   * rows go with them, and a read of the scope could only fail or readmit
   * it), in chat storage. Runs while the scope's last fence still holds it,
   * so no command is admitted until it settles. Throws, with the in-memory
   * deletion rolled back, when the stored rows were not cleared; throws
   * `ChatScopeQueueDiscardUncertainError`, with the in-memory deletion
   * kept, when the stored discard failed once its publication started (its
   * journal record may be synced, so recovery may still apply it).
   */
  commit(outcome: { readonly chatsRemoved: boolean }): void | Promise<void>;
  rollback(): void;
}

/** How a fence that ends leaves its scope's chats. */
export interface ChatScopeFenceEnding {
  /**
   * A wipe under this fence got past its refusals and began removing the
   * scope's chats, so they may be gone whatever it answered.
   */
  readonly chatsRemoved?: boolean;
}

/** A scope's queue deletion, shared by its live fences until it settles. */
interface QueueDeletionRecord {
  readonly deletion: ChatScopeQueueDeletion;
  /** Live fences sharing it. */
  fences: number;
  /** Every fence that ended so far ended by a complete that applied. */
  completed: boolean;
  /** A wipe began removing the scope's chats: their queued sends go, whatever else ends. */
  chatsRemoved: boolean;
  /** Set once its last fence ended; it stays registered until this settles. */
  settling?: Promise<void>;
}

/**
 * A discard that did not reach chat storage, rolled back in memory: a
 * definite failure, so it carries its code (an uncoded `internal` reads as a
 * lost reply to a keyed-write client). The cause stays in the daemon; no host
 * message reaches the wire.
 */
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

/**
 * CAN-9199 CQ-2c-0: a stored queue discard that failed once its publication
 * started, so recovery may still apply it: neither applied nor definitely not.
 */
export class ChatScopeQueueDiscardUncertainError extends Error {
  constructor(readonly failure: unknown) {
    super('The chat scope queue discard may have applied.');
    this.name = 'ChatScopeQueueDiscardUncertainError';
  }
}

/**
 * A discard whose stored write may have applied: uncoded `internal`, which a
 * keyed-write client reads as a lost reply, so no caller takes it as a
 * definite failure (or as `applied`). The cause stays in the daemon.
 */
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

/**
 * The daemon's chat scope deletion fences. Ref-counted per scope as Electron
 * main's `deletingScopeIds` (chat-state-service.ts:14320-14342) and its
 * admitted-operation drain (`runWithScopeActivity`, :14252-14312); each fence
 * is TTL-bounded and ends on its own when it expires.
 */
export class ChatScopeFenceRegistry {
  private readonly now: () => number;
  private readonly onError: (error: unknown, context: string) => void;
  private readonly keyOf: (scope: ScopeKey) => string;
  private readonly beginQueueDeletion:
    | ((scope: ScopeKey, storageIdentity: string) => ChatScopeQueueDeletion)
    | undefined;
  /** Per scope key: its queue deletion, until that settles. */
  private readonly queueDeletions = new Map<string, QueueDeletionRecord>();
  /** Queue deletions settling, which the host's stop waits for. */
  private readonly settlings = new Set<Promise<void>>();
  /**
   * Claimed fences, each with the end its complete or abort runs: the
   * host's stop waits for them instead of ending them under a running wipe.
   */
  private readonly claimEnds = new Map<
    string,
    { readonly ended: Promise<void>; readonly resolve: () => void }
  >();
  private readonly fences = new Map<string, Fence>();
  // An ending storage fence invalidates publication immediately but keeps
  // its holds until the archive writer has actually stopped.
  private readonly captures = new Map<
    string,
    { fence: Fence; done: Promise<void> }
  >();
  /** Live fences per scope; the scope admits commands again at zero. */
  private readonly held = new Map<string, number>();
  /** Admitted commands per scope, which a new fence waits to drain. */
  private readonly admitted = new Map<string, number>();
  private readonly drainWaiters = new Map<string, Set<() => void>>();
  /** Fences that ended by expiry and their holders, so a late call says leaseExpired. */
  private readonly expired = new Map<string, string>();
  /**
   * Live fences a complete or abort is already ending. A claimed fence
   * belongs to that call: its expiry timer is cleared and a lease end skips
   * it, so a wipe keeps both holds until it settles.
   */
  private readonly claimed = new Set<string>();
  /** Live turns per scope, from the host's turn engine (`admitTurn`). */
  private readonly liveTurns = new Map<string, number>();
  /**
   * CAN-9908: the scope's live turns that can be stopped, for a begin with
   * `teardownLiveTurns` (a worktree removal's owner-side teardown).
   */
  private readonly liveRuns = new Map<string, Set<LiveTurn>>();
  /**
   * Commands and live turns whose scope's storage did not resolve. With no
   * key they conflict with every scope: admitted only while no fence is held
   * or opening anywhere, and every new fence waits for them to drain (and
   * refuses while such a turn is live). Never counted under raw ids.
   */
  private unresolvedAdmitted = 0;
  private unresolvedTurns = 0;
  private readonly unresolvedDrainWaiters = new Set<() => void>();
  private disposed = false;
  /** Begins still waiting for their scope to drain, counted toward the cap. */
  private opening = 0;
  /**
   * CAN-9908 fix round 2 (C): storage identities a recorded wipe that has
   * not finished keeps closed. Each counts as one hold on its key, so no
   * chat command, turn or unfenced write is admitted to a scope that
   * resolves to it, until the wipe's replay settles it (or a deletion's own
   * wipe of it applies). A deletion fence may still open inside it.
   */
  private readonly replayClosed = new Set<string>();
  /**
   * CAN-9908 fix round 3b (sec m1): the deletion records could not be read
   * as the host started, so which storage a pending wipe closes is unknown:
   * every scope refuses chat writes as held until a read succeeds
   * ({@link journalRead}). A deletion fence may still open.
   */
  private journalUnread = false;
  /** Called once as the registry is disposed (the replay's retry timers). */
  private readonly disposers = new Set<() => void>();

  constructor(options: ChatScopeFenceRegistryOptions = {}) {
    this.now = options.now ?? Date.now;
    this.onError = options.onError ?? ((): void => undefined);
    this.keyOf = options.storageIdentity ?? lifecycleKey;
    this.pinsStorage = options.storageIdentity !== undefined;
    this.beginQueueDeletion = options.queueDeletion;
  }

  /** The key is the scope's storage directory, so a scope can be pinned to it. */
  private readonly pinsStorage: boolean;

  /**
   * CAN-9199 CQ-2c-0 follow-up: `fence`'s scope pinned to the storage it
   * froze, so every repository call on it refuses another storage before
   * loading it (a worktree row moved meanwhile).
   */
  pinnedScope(fence: Fence): PinnedChatScopeKey {
    return this.pinsStorage
      ? { ...fence.scope, storageDirectory: fence.key }
      : fence.scope;
  }

  /** The scope's storage key, or undefined when its storage does not resolve. */
  private tryKey(scope: ScopeKey): string | undefined {
    try {
      return this.keyOf(scope);
    } catch {
      return undefined;
    }
  }

  /**
   * Whether a fence holds this scope. A scope whose storage does not resolve
   * counts as held while any fence is held or opening (fail closed).
   */
  isFenced(scope: ScopeKey): boolean {
    if (this.journalUnread) return true;
    const key = this.tryKey(scope);
    if (key === undefined) return this.held.size > 0;
    return (this.held.get(key) ?? 0) > 0;
  }

  /** Whether a storage fence holds this scope (any, when it does not resolve). */
  isStorageFenced(scope: ScopeKey): boolean {
    const key = this.tryKey(scope);
    for (const fence of this.fences.values())
      if ((key === undefined || fence.key === key) && fence.kind === 'storage')
        return true;
    return false;
  }

  /** The number of fences held, across every scope. */
  size(): number {
    return this.fences.size;
  }

  /**
   * The scope revision a fenced command answers with: the one recorded when
   * the scope's latest fence held, so the answer loads no storage.
   */
  fencedRevision(scope: ScopeKey): number {
    const key = this.keyOf(scope);
    let revision = 0;
    for (const fence of this.fences.values())
      if (fence.key === key) revision = Math.max(revision, fence.revision);
    return revision;
  }

  /** Whether a fence that is not this holder's, or one still opening, holds the scope. */
  private heldByOther(key: string, holder: string): boolean {
    let own = this.replayClosed.has(key) ? 1 : 0;
    for (const fence of this.fences.values())
      if (fence.key === key && fence.holder === holder) own += 1;
    return (this.held.get(key) ?? 0) > own;
  }

  /**
   * CAN-9908 fix round 2 (C): closes `key` for a recorded wipe that has not
   * finished: every ordinary write to a scope that resolves to it refuses
   * `core.chat.scope.deleting` until {@link reopenAfterReplay}. Idempotent.
   */
  closeForReplay(key: string): void {
    if (this.disposed || this.replayClosed.has(key)) return;
    this.replayClosed.add(key);
    this.held.set(key, (this.held.get(key) ?? 0) + 1);
  }

  /** Reopens a key {@link closeForReplay} closed, once its wipe settled. */
  reopenAfterReplay(key: string): void {
    if (!this.replayClosed.delete(key)) return;
    this.release(key);
  }

  /** Whether a recorded, unfinished wipe keeps `key` closed. */
  isClosedForReplay(key: string): boolean {
    return this.replayClosed.has(key);
  }

  /**
   * CAN-9908 fix round 3b (sec m1): closes every scope to chat writes until
   * {@link journalRead}, because the deletion records could not be read.
   */
  closeUntilJournalRead(): void {
    if (!this.disposed) this.journalUnread = true;
  }

  /** The deletion records were read and their storage closed: reopens. */
  journalRead(): void {
    this.journalUnread = false;
  }

  /** Whether `key` admits no ordinary write: held, or the records unread. */
  private closedTo(key: string): boolean {
    return this.journalUnread || (this.held.get(key) ?? 0) > 0;
  }

  /** Whether any scope is closed (for a write whose storage did not resolve). */
  private anyClosed(): boolean {
    return this.journalUnread || this.held.size > 0;
  }

  /** Runs `dispose` once when the registry is disposed (now, if it was). */
  onDispose(dispose: () => void): void {
    if (this.disposed) dispose();
    else this.disposers.add(dispose);
  }

  /**
   * Admits one chat turn of `scope` on the host's turn engine: refused while
   * a fence holds the scope, counted live until the run settles, so a begin
   * refuses rather than return a fence a running turn outlives.
   */
  async admitTurn<Run extends { readonly settled: Promise<unknown> }>(
    scope: ScopeKey,
    start: () => Promise<Run>,
    /** CAN-9908: stops the run for a teardown begin; it settles after. */
    stop?: (run: Run) => unknown,
  ): Promise<Run> {
    const key = this.tryKey(scope);
    let settle: () => void;
    if (key === undefined) {
      if (this.anyClosed()) throw chatScopeStorageUnresolvedError();
      this.unresolvedTurns += 1;
      settle = (): void => {
        this.unresolvedTurns -= 1;
      };
    } else {
      if (this.closedTo(key)) throw chatScopeDeletingError();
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
    if (key !== undefined && stop) {
      const live: LiveTurn = { settled: run.settled, stop: () => stop(run) };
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

  /**
   * CAN-9908: stops the scope's live turns and waits for them to settle,
   * for at most `boundMs`. Called with admission closed, so no new turn
   * starts meanwhile; a turn that outlives the bound still refuses the
   * begin (`turnLive`).
   */
  private async teardownLiveTurns(key: string, boundMs: number): Promise<void> {
    const live = [...(this.liveRuns.get(key) ?? [])];
    if (live.length === 0) return;
    // CAN-9908 fix round 2 (m2): one deadline, armed before any stop is
    // dispatched, bounds both the dispatch and the settle, so a stop that
    // never answers cannot hold the begin past it.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, boundMs);
      timer.unref?.();
    });
    for (const turn of live)
      void Promise.resolve()
        .then(() => turn.stop())
        .catch((error: unknown) => {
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
  }

  /** Arms (or re-arms) `fence`'s expiry for its lifetime from now. */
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

  /**
   * Aborts every unclaimed fence begun under a client lease that ended. A
   * fence its holder renewed (CAN-9908 fix round 2, A) lasts until its
   * expiry instead: a step the holder proved the fence for before the lease
   * ended may still be running, so the scope stays closed until the expiry
   * bounds it.
   */
  leaseEnded(leaseId: string): void {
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

  /**
   * Runs a chat command admitted to `scope`: refused while a fence holds the
   * scope, counted until it settles so a new fence waits for it.
   */
  async runAdmitted<T>(scope: ScopeKey, run: () => Promise<T>): Promise<T> {
    const key = this.tryKey(scope);
    if (key === undefined) {
      if (this.anyClosed()) throw chatScopeStorageUnresolvedError();
      this.unresolvedAdmitted += 1;
      try {
        return await run();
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

  /** {@link runAdmitted} for a scope whose storage key is resolved. */
  private async runAdmittedUnder<T>(
    key: string,
    run: () => Promise<T>,
  ): Promise<T> {
    if (this.closedTo(key)) throw chatScopeDeletingError();
    this.admitted.set(key, (this.admitted.get(key) ?? 0) + 1);
    try {
      return await run();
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

  /**
   * Waits for the scope's admitted commands, and for every command admitted
   * with no resolved storage; a held fence admits no new one of either.
   */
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

  /**
   * Opens a fence: closes admission, waits for admitted commands, refuses
   * while a turn of the scope is live, and for a storage fence enters
   * `repository.runWithScopeDeletion` until the fence ends. Answers once the
   * fence holds. A begin whose call was cancelled (its lease ended, or its
   * connection dropped) or that the host's stop overtook holds nothing.
   */
  async begin(
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    kind: FenceKind,
    ttlMs: number,
    holder: string,
    admission: {
      readonly leaseId?: string | undefined;
      readonly signal?: AbortSignal;
      /** CAN-9908: stop the scope's live turns instead of refusing them. */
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
      // CAN-9908: a worktree removal's begin is its owner-side teardown:
      // admission is closed already, so the turns it stops are the last.
      if (admission.teardownLiveTurns === true) {
        await this.teardownLiveTurns(
          key,
          Math.min(ttlMs, DAEMON_CHAT_SCOPE_TURN_TEARDOWN_MS),
        );
        stillWanted();
      }
      // Admission is closed, so no new turn starts; one still running
      // would outlive the fence's answer.
      if ((this.liveTurns.get(key) ?? 0) > 0 || this.unresolvedTurns > 0)
        throw turnLive();
      // A scope without storage stays uninitialized while the fence holds,
      // so a refresh cannot create one its retirement must then refuse.
      const fenced = await Promise.resolve()
        .then(() => repository.holdFencedRevision(scope))
        .catch(() => ({ revision: 0, release: undefined }));
      fence.revision = fenced.revision;
      fence.releaseMissing = fenced.release;
      if (kind === 'storage') {
        let releaseStorage!: () => void;
        const released = new Promise<void>((resolve) => {
          releaseStorage = resolve;
        });
        let entered!: () => void;
        const inside = new Promise<void>((resolve) => {
          entered = resolve;
        });
        // The hold resolves the scope's storage synchronously as it starts:
        // checked against the key this fence counts under just before, so
        // it never holds a storage its worktree row moved to meanwhile.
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
      // CAN-9199 CQ-2c-0: the scope's queue freezes with its first fence. A
      // deletion still settling is waited for, so this fence freezes the
      // rows that settle leaves, never ones it is discarding or restoring.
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
        fence.releaseMissing?.();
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

  /**
   * The caller's live fence. Another caller's fence and an ended fence are
   * `fenceNotFound`; one that expired is `leaseExpired` when `expiredCode`.
   */
  async get(
    fenceId: string,
    holder: string,
    expiredCode: boolean,
  ): Promise<Fence> {
    const fence = this.fences.get(fenceId);
    if (fence && fence.holder === holder) {
      // A claimed fence belongs to its complete or abort until that settles.
      if (this.claimed.has(fenceId) || this.now() < fence.expiresAtMs)
        return fence;
      // A settle that failed is logged; this call still answers the expiry.
      await this.end(fenceId, 'expired').catch(() => undefined);
    }
    if (expiredCode && this.expired.get(fenceId) === holder)
      throw leaseExpired();
    throw fenceNotFound();
  }

  /**
   * The caller's live fence, claimed for its one complete or abort: a second
   * concurrent claim under another key finds no fence. The claim disarms the
   * expiry, so the fence and its holds last until the claimer ends it.
   */
  async take(
    fenceId: string,
    holder: string,
    expiredCode: boolean,
  ): Promise<Fence> {
    const fence = await this.get(fenceId, holder, expiredCode);
    // get() may yield: a close or another end in that gap removed the fence,
    // and a closed registry claims nothing.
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

  /**
   * CAN-9199 CQ-2c-0 follow-up: a wipe under `fence` removes only the
   * storage every fence on its scope froze. Refuses
   * `core.chat.scope.storageUnresolved`, before anything is removed, when the
   * scope no longer resolves to the fence's storage, or when another live
   * fence names the same scope ids under another storage (its worktree row
   * moved between the two begins), so a caller's outer fence never reports a
   * wipe of a storage it did not freeze.
   */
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

  /**
   * The flush a caller may run on `scope`: refused while any fence holds it,
   * unless the caller names its own fence on that scope and every fence on
   * it is the caller's, which may then write during its own deletion.
   */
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
    // CAN-9908 fix round 3b (meth M3): a write inside the fence (a capture)
    // proves the fence and leaves it as it was. Only the holder's explicit
    // flush ({@link renewHeld}) renews it and lets it outlive its lease, and
    // a write the pinned storage refuses changes no fence state.
    const fence = await this.proveHeld(scope, holder, fenceId);
    // A write inside the fence touches storage: the scope must still
    // resolve to the storage the fence froze.
    if (fence.key !== key) throw fenceNotFound();
    return { allowDuringScopeDeletion: true };
  }

  /**
   * The holder's own live fence on `scope`'s ids, by fence id, with no other
   * holder's fence on its storage; changes nothing. Another caller's fence,
   * an ended one, or one on other scope ids is `fenceNotFound`
   * (`leaseExpired` once it expired).
   */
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

  /**
   * CAN-9908 fix round 2 (A): the holder's lease-bound check and renewal of
   * its own fence, by fence id and holder against the storage the fence
   * pinned at begin. The scope's storage key is not resolved again, so a
   * worktree whose row was removed under the fence (a legacy storage key
   * that no longer resolves once the row is gone) still proves and renews
   * it. Another caller's fence, an ended one, or one on other scope ids is
   * `fenceNotFound` (`leaseExpired` once it expired).
   */
  async renewHeld(
    scope: ScopeKey,
    holder: string,
    fenceId: string,
  ): Promise<Fence> {
    const fence = await this.proveHeld(scope, holder, fenceId);
    // CAN-9908: the holder's renewal keeps its fence alive (a worktree
    // removal renews it this way for its whole callback). A claimed fence
    // has no expiry until its claimer ends it.
    if (!this.claimed.has(fence.id) && this.fences.get(fence.id) === fence) {
      this.arm(fence);
      fence.renewed = true;
    }
    return fence;
  }

  /** Whether `fence`'s scope still resolves to the storage it froze. */
  resolvesToPinned(fence: Fence): boolean {
    return this.tryKey(fence.scope) === fence.key;
  }

  /**
   * Reserve one archive writer through abort, expiry, disconnect or stop.
   * `check` refuses once the fence no longer holds. `beforePublish` is that
   * check at a selecting rename: once one passes, the archive may already
   * show the write, so a later lease loss no longer refuses the capture. Its
   * answer then names what was committed, and the ended fence still cannot
   * complete a wipe.
   */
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

  /**
   * Runs a whole-scope write (capture, import, copy; CAN-9176 S15) on
   * `scope`. Its storage must resolve: an unresolved scope refuses
   * `core.chat.scope.storageUnresolved` and is never admitted (fail closed),
   * unlike a chat command. Without `fenceId` the write is admitted as a chat
   * command is (refused while any fence holds the scope, counted while it
   * runs so a new fence waits for it). With `fenceId` it runs inside the
   * caller's own fence under {@link flushAdmission}'s rule.
   */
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

  /**
   * Ends a fence; the scope reopens when its last fence ends. `failed` is a
   * complete that did not apply (a wipe that threw or was refused).
   */
  async end(
    fenceId: string,
    why: 'completed' | 'failed' | 'aborted' | 'expired' | 'closed',
    ending: ChatScopeFenceEnding = {},
  ): Promise<void> {
    const fence = this.fences.get(fenceId);
    if (!fence) {
      // Already ended: a claim still open on it never strands the stop.
      this.resolveClaim(fenceId);
      return;
    }
    // Only its claimer ends a claimed fence; the host's stop waits for it.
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
      // CAN-9199 CQ-2c-0: settled while this fence still holds the scope,
      // so a committed discard reaches chat storage before any command is
      // admitted again. A discard that failed fails this end, after the
      // fence still ends below.
      await this.settleQueueDeletion(fence.key, why === 'completed', ending);
    } finally {
      try {
        fence.releaseStorage?.();
        await fence.storageEnded;
      } finally {
        fence.releaseMissing?.();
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

  /**
   * CAN-9199 CQ-2c-0: a fence that ends after its wipe began removing the
   * scope's chats commits the queue deletion in memory at once (their queued
   * sends never outlive them, whatever ends after; that commit reads no
   * storage of the scope), even while other fences still hold the scope.
   * Otherwise, when a scope's last fence ends, its queue deletion commits,
   * with the stored discard, if every fence that shared it ended by a
   * complete that applied. Otherwise one
   * that aborted, expired, closed or failed rolls it back, whichever fence
   * ends last (as Electron main commits only once its whole lifecycle
   * succeeds). The deletion stays registered until it settles, so a fence
   * begun meanwhile waits for it.
   */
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
      // CAN-9199 CQ-2c-0 follow-up: a wipe that began removing the chats
      // commits their queued sends' discard now, in memory (that commit reads
      // no storage), so no read answers a deleted scope's rows while an outer
      // fence whose end may never arrive still holds it. That fence keeps the
      // scope closed to writes; the settle after it commits nothing new.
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

  /**
   * Ends every unclaimed fence, then waits for each claimed fence's complete
   * or abort (a wipe it runs) and for every queue deletion still settling;
   * the host's stop runs this before the repository drains.
   */
  async dispose(): Promise<void> {
    this.disposed = true;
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

  /**
   * CAN-9912 L6: runs an unstarted Cowork send rollback exclusively against
   * `scope`'s chat admission and repository mutations, matching Electron
   * main's `ChatStateService.runWithScopeDeletion`. Refuses while a scope
   * deletion fence or unfinished replay holds `scope`, closes new admission on
   * `scope`, waits for admitted commands and captures to drain, then holds
   * `repository.runWithScopeDeletion` through `operation` (without refusing
   * unrelated sibling live turns on a reused Work Entry).
   */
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

/**
 * Refuses unless the ownership rows let the daemon write the chat storage a
 * wipe or flush writes. Each row is named by literal, so the agent host
 * namespace scan sees this writer's guards (CAN-9909 S4-I).
 */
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

/**
 * Refuses unless the ownership rows let the daemon write `namespace`, one of
 * the unserved locations' rows only: an agent host row is checked by literal.
 */
function requireDaemonNamespaceWriter(
  ownership: readonly StorageOwnershipRow[],
  namespace: UnservedLocationNamespace,
): void {
  refuseUnlessAllowed(
    evaluateStorageWrite(namespace, 'daemon', ownership),
    namespace,
  );
}

/** The ownership refusal, for a write decision the rows did not allow. */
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

/** A refusal with no protocol code, or a declared code. */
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

/** A location's storage belongs to the scope's own project, or it is refused. */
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

/** Locations unavailable for import and for ordinary staging capture. */
const UNSERVED_LOCATION_NAMESPACES = {
  archivedContainer: 'archived_containers',
  standaloneHistory: 'standalone_chat_legacy',
} as const satisfies Record<
  Exclude<CoreChatStorageLocation['kind'], 'staging' | 'splitRecovery'>,
  string
>;
type UnservedLocationNamespace =
  (typeof UNSERVED_LOCATION_NAMESPACES)[keyof typeof UNSERVED_LOCATION_NAMESPACES];

/** Refuses unless the ownership rows let the daemon write `split_recovery`. */
function requireDaemonSplitRecoveryWriter(
  ownership: readonly StorageOwnershipRow[],
): void {
  refuseUnlessAllowed(
    evaluateDaemonStorageWrite('split_recovery', ownership),
    'split_recovery',
  );
}

/**
 * Refuses unless `location` is host-owned staging or split recovery and the
 * ownership rows let the daemon write it, before any directory is made or
 * removed. Each served row is named by literal, so the agent host namespace
 * scan sees this writer (CAN-9909 S4-I, CAN-9908). Any other location still
 * refuses on its own row first, then as unserved.
 */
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

/**
 * Confines `workspaces/<projectId>/split-recovery` under the data root one
 * real directory at a time, refusing symlinks or non-directories. When
 * `create` is false, a missing segment answers `undefined` without mkdir.
 */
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

function rewritePathPrefix(
  candidate: string,
  fromPrefix: string,
  toPrefix: string,
): string {
  const { base: fromBase } = normalizeRewritePrefix(fromPrefix);
  const { base: toBase, sep: toSep } = normalizeRewritePrefix(toPrefix);
  if (candidate === fromBase) return toBase;
  if (!candidate.startsWith(fromBase)) return candidate;
  const next = candidate[fromBase.length];
  if (next !== '/' && next !== '\\') return candidate;
  const tail = candidate.slice(fromBase.length);
  const normalizedTail =
    toSep === '\\' ? tail.split('/').join('\\') : tail.split('\\').join('/');
  return `${toBase}${normalizedTail}`;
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

/** The repository's refusals, as their typed operation errors. */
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
    // A fence that began after this operation's admission closed the scope.
    if (isRepositoryDeletingError(current))
      return new CanopyOperationError(chatScopeDeletingError().payload, error);
  }
  return undefined;
}

/**
 * A capture, import or copy failure as a fixed-message refusal carrying only
 * a code the operation declares; host paths never reach the wire.
 */
function translateScopeWriteError(error: unknown): CanopyOperationError {
  let translated = daemonChatScopeRepositoryRefusal(error);
  if (!translated) {
    try {
      // The chat reads' translation: unserved scopes, confinement, locks.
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

/**
 * The tabs file a copy or selected import writes: its `tabs`, and only those
 * of the source file's references that name a chat it writes as a live chat,
 * under that chat's destination id (`destinationIdOf`). Nothing else of the
 * source file carries over:
 * - activation: the source's active chat when written, else the first
 *   written live chat, else none (`''`, which a merge answers with the
 *   destination's own activation, `keepDestinationActivation`);
 * - the last active editable chat: when written, else left to the merge;
 * - pending questions: those of written chats, never an orphan (the
 *   reducer refuses a question whose chat is missing), never an archive's;
 * - pending approvals: none (they belong to the source's turns).
 */
function writtenTabsFile(
  source: ChatState['tabsFile'],
  tabs: ChatState['tabsFile']['tabs'],
  destinationIdOf: (sourceChatId: string) => string | undefined,
): ChatState['tabsFile'] {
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
    // The provider follows the activation: only when it moves to a written chat.
    ...(activeTabId !== '' &&
      source.lastActiveChatProvider !== undefined && {
        lastActiveChatProvider: source.lastActiveChatProvider,
      }),
    ...(pendingQuestions.length > 0 && { pendingQuestions }),
  };
}

/** Ids of a state's live chats and archive entries. */
function idsOf(state: Pick<ChatState, 'tabsFile' | 'archivesFile'>): {
  chats: string[];
  archives: string[];
} {
  return {
    chats: state.tabsFile.tabs.map((tab) => tab.id),
    archives: state.archivesFile.archived.map((entry) => entry.tab.id),
  };
}

/**
 * Scope id checks and the surfaces the daemon does not manage: workflow
 * assistant and pipeline editor scopes (`permission_denied`), and Bot
 * look-alikes, whose storage the daemon does not serve (`surface_unserved`).
 * A Bot's canonical ID runs the Bot storage guard (CAN-9909 8a-H SC-1): a Bot
 * the registry does not admit refuses `bot_storage_unavailable`. Electron
 * main's scope route keeps every scope kind the daemon does not serve in
 * process (daemon-chat-scope-route.ts `daemonServesChatScope`, an allow-list).
 */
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
  // A Bot look-alike, or a Bot whose storage the registry does not admit, is
  // never fenced, wiped or answered.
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

/** Replay of a split whose compensation began but has not finished. */
class SplitCompensationResume extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SplitCompensationResume';
  }
}

class SplitDivergenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SplitDivergenceError';
  }
}

export interface DaemonChatScopeModuleOptions {
  /** The composed chat repository once the chat host starts. */
  readonly getRepository: () => ChatStateV2Repository | undefined;
  /** The started host's fences; undefined before start or after stop. */
  readonly getFences: () => ChatScopeFenceRegistry | undefined;
  /** Canonical daemon data root. */
  readonly dataRoot: string;
  /** The compiled ownership rows the chat host was composed with. */
  readonly ownership: readonly StorageOwnershipRow[];
  /**
   * How a deletion record's scope resolves its storage now (the fences'
   * `chatScopeStorageIdentity`); tests inject a failing one (CAN-9908).
   */
  readonly storageIdentity?: (scope: ScopeKey) => string;
  /**
   * CAN-9908 fix round 3b (I2): a pending deletion record's retry backoff;
   * defaults to {@link DELETION_REPLAY_RETRY_BASE_MS} doubling to
   * {@link DELETION_REPLAY_RETRY_MAX_MS}. Tests shorten it.
   */
  readonly deletionReplayRetryMs?: {
    readonly baseMs: number;
    readonly maxMs: number;
  };
  /** Optional recovery-dir remover for testing cleanup-pending failures. */
  readonly removeSplitRecoveryDir?: (path: string) => Promise<void>;
  /** Optional hook invoked before durable split/undo journal writes for fault-injection tests. */
  readonly onSplitJournalWrite?: (event: {
    readonly kind: 'split_progress' | 'undo_progress';
    readonly phase: string;
    readonly path: string;
  }) => Promise<void> | void;
  /** Optional directory-flush override for testing durability failures. */
  readonly flushSplitDirectory?: (dirPath: string) => Promise<void>;
  /** Tests inject the workflow Library archive's repository options. */
  /**
   * The chat host's builder of the workflow archive's per-call repository;
   * without it the archive is refused (a scope module composed outside the
   * chat host serves no workflow scopes).
   */
  readonly createWorkflowArchiveRepository?: WorkflowArchiveOptions['createRepository'];
}

type KeyedResult =
  | BeginResult
  | CompleteResult
  | AbortResult
  | CaptureResult
  | ImportResult
  | CopyResult
  | ImportTabsResult
  | SplitResult
  | SplitUndoResult
  | WorkflowArchiveResult;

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

/**
 * Records that a Work Entry generation's wipe has started, independently of
 * archive publication. An unwiped empty capture whose lease lapses before
 * wipe never writes this marker and stays writable; once wipe begins, this
 * marker keeps the wiped generation read-only through interrupted removal,
 * restarts, failed row removal, and archive retention sweeps, until a new
 * generation reuses the id.
 */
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
    if (await assertNoSymlinkChain(dataRoot, markerParts, 'file', root)) {
      // Only a missing, corrupt or stale marker is replaced. A transient read
      // failure, or a failed durability refresh of this generation's marker,
      // propagates: replacing a prior wipe's guard would report it as fresh
      // and let a failed retry clear it (CAN-9912 SEC-5).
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
        } catch {
          // Replace a corrupt marker with the current generation's record.
        }
      }
      if (
        existing?.projectId === projectId &&
        existing.worktreeId === worktreeId &&
        existing.createdAt === createdAt
      ) {
        // Ensure durability even if an earlier attempt's directory flush failed.
        await flushDirectory(dirPath);
        await flushDirectory(join(dataRoot, ...workspace));
        return;
      }
    }
  } else {
    if (!(await assertNoSymlinkChain(dataRoot, workspace, 'directory', root)))
      return;
    await mkdir(dirPath, { recursive: true });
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

/**
 * Removes a `.retiring.json` marker created by the current wipe attempt when
 * chat removal fails definitively before reaching its publication boundary.
 * Never removes a marker that already existed for a prior published/uncertain
 * wipe or belongs to a different Work Entry generation.
 */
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

/**
 * A Work Entry generation whose live wipe has started remains read-only
 * until its id is reused by a different generation. This is a cold
 * absent-storage check, independent of the client lease and independent of
 * archive publication or retention sweeps.
 */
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

/**
 * The `core.chat.scope.*` module of the daemon chat host. Built in
 * `composeDaemonChatHost` beside the lifecycle writes; its handlers refuse
 * until the host's start composes the repository and the fences.
 */
/** The scope module, with the host's start hooks for deletion records. */
export interface DaemonChatScopeModule extends RuntimeModule {
  /**
   * CAN-9908 fix round 2 (C): closes every recorded, unfinished wipe's
   * storage in `fences`. The host runs it before it admits any chat write.
   */
  closeRecordedDeletions(fences: ChatScopeFenceRegistry): Promise<void>;
  /**
   * Replays the deletion records, each storage identity on its own, and
   * retries a pending one with backoff until the fences are disposed; the
   * host starts it once it serves (CAN-9908 fix round 3b).
   */
  replayDeletionRecords(
    repository: ChatStateV2Repository,
    fences: ChatScopeFenceRegistry,
  ): Promise<void>;
}

export function createDaemonChatScopeModule(
  options: DaemonChatScopeModuleOptions,
): DaemonChatScopeModule {
  // The daemon's RepositoryPort members over its own Bot registry, as the
  // installed port answers them (chat-repository-port.ts, CAN-9909 8a-H SC-1).
  const { guardBotStorage: botGuard, isRegistryPrimaryChat } =
    createDaemonRepositoryPortS4Members({
      bots: daemonBotStorageAuthority(options.dataRoot),
    });
  /**
   * Keyed results, per operation, caller and key, as the lifecycle's
   * bindings. A failure is kept only once its attempt was marked final.
   */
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

  /**
   * CAN-9176 S15: capture, import and copy refuse a scope below format 4 as
   * read-only, judged from its manifest before any repository write
   * (protocol core.chat.scopeReadOnly; CAN-6995 S6c-1).
   */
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

  const staging = chatImportStaging(options.dataRoot, options.ownership);

  const splitRecoveryRoot = (projectId: string, recoveryId: string): string =>
    join(
      resolve(options.dataRoot),
      'workspaces',
      projectId,
      'split-recovery',
      `transcripts-${recoveryId}`,
    );

  /** A location this host resolves: host-owned staging or split recovery. */
  const resolveLocation = (location: CoreChatStorageLocation): string => {
    requireDaemonStagingWriter(options.ownership, location);
    return location.kind === 'splitRecovery'
      ? splitRecoveryRoot(location.projectId, location.recoveryId)
      : staging.resolve(location.projectId, location.stagingId);
  };

  /** The staging directory must be a real directory inside the data root. */
  const assertSourceConfined = async (
    root: string,
    projectId: string,
    /** The source's own row: staging, or split recovery (CAN-9908). */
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
    assertChatStagingWriter(options.ownership, namespace);
    try {
      await confineDaemonChatStagingParent(
        options.dataRoot,
        projectId,
        'existing',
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

  /** A keyed request's identity, for the mutation ids its writes record. */
  const requestKeyOf = (
    context: CanopyHandlerContext,
    idempotencyKey: string,
  ): string =>
    createHash('sha256')
      .update(JSON.stringify([callerOf(context.caller), idempotencyKey]))
      .digest('hex');

  /** Scope id checks, the unserved surfaces and S11b confinement, before any I/O. */
  const confine = async (scope: ScopeKey): Promise<void> => {
    await preflightScope(scope, botGuard);
    try {
      await assertDerivedChatStorageConfined(options.dataRoot, {
        workspaceId: scope.projectId,
        worktreeId: scope.worktreeId,
      });
    } catch (error) {
      translateChatReadError(error, 'list');
    }
  };

  const once = async <R extends KeyedResult>(
    operation: string,
    params: { readonly _meta: { readonly idempotencyKey: string } },
    context: CanopyHandlerContext,
    /** `fingerprint` digests the request's params, its key aside. */
    start: (final: () => void, fingerprint: string) => Promise<R>,
  ): Promise<R> => {
    // Bound to the caller, not its lease: a replay after a reconnect answers
    // the first result, as a keyed instruction does. A failure answers again
    // only once `start` marked its attempt final (it spent a fence, so a
    // retry could not run it again); any other failure frees the key.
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

  /** Electron main's deleteScope (chat-state-service.ts:14398-14448), inside a fence. */
  const wipe = async (
    repository: ChatStateV2Repository,
    scope: PinnedChatScopeKey,
    progress: { chatsRemoved: boolean },
    /**
     * CAN-9199 CQ-2c-0 follow-up: refuses `core.chat.scope.storageUnresolved`
     * unless the scope still resolves to its fence's storage. `scope` is
     * pinned to that storage, so a remap later fails closed uncoded; this
     * check gives the definite code while nothing was removed yet.
     */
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
            // A remap or wipe-marker write failure refuses before publication:
            // nothing was removed, so the chats keep their queued sends.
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
              // CAN-9199 CQ-2c-0: invoked only after v2 metadata-journal.jsonl
              // rename succeeds (or delta-journal append enters its uncertain
              // write boundary), never on a pre-publication refusal or v2
              // journal rename failure. From here on the removal may commit
              // whatever fails after, so the chats' queued sends go with them.
              removalPublished = true;
              progress.chatsRemoved = true;
            },
          },
        );
      }
      // An empty scope never reaches preparePublish, so this write may be
      // the fresh marker; it stays only once live storage authority may
      // have been removed (CAN-9912-02).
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
      // A refusal (the repository's Primary-chat admission, after the
      // removal was built) writes nothing: the chats and their queued sends
      // stay. Any other failure may follow the write, so it fails closed.
      if (error instanceof PrimaryChatProtectedError) {
        progress.chatsRemoved = false;
        return {
          outcome: 'rejected',
          refusal: error.refusal,
          removedChatIds: [],
        };
      }
      if (error instanceof CanopyOperationError) throw error;
      // The cause stays in the daemon; no host message reaches the wire.
      throw new CanopyOperationError(
        {
          kind: 'internal',
          message: 'The chat scope was not deleted.',
          retry: { kind: 'never' },
        },
        error,
      );
    }
    return { outcome: 'applied', removedChatIds: removed };
  };

  const flush = async (
    params: FlushParams,
    context: CanopyHandlerContext,
  ): Promise<FlushResult> => {
    requireDaemonWriter();
    const { repository, fences } = requireHost();
    const scope = params.scope;
    if (params.fenceId !== undefined) {
      // CAN-9908 fix round 2 (A): a flush naming the caller's fence is the
      // holder's lease-bound renewal, checked by fence id against the
      // storage the fence pinned. It flushes that storage only while the
      // scope still resolves to it (the path checks are for storage it
      // touches); once the worktree row is gone it only renews.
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

  /**
   * CAN-9908 fix round 2 (C): closes the storage of every deletion record a
   * previous host left, before the host admits any chat write, so no
   * ordinary command lands in a scope whose wipe is still to be replayed
   * (it would be wiped with it). Each stays closed until its replay settles.
   * CAN-9908 fix round 3b (sec m1): records that cannot be read close every
   * scope to chat writes until the replay reads them.
   */
  const closeRecordedDeletions = async (
    fences: ChatScopeFenceRegistry,
  ): Promise<void> => {
    let records: readonly ChatScopeDeletionRecord[];
    try {
      records = await readChatScopeDeletionRecords(options.dataRoot);
    } catch (error) {
      // The replay the host starts retries the read, with backoff. Only a
      // daemon that writes chat storage writes records, or replays them.
      logScopeError('[chat-scope] Reading deletion records failed', error);
      try {
        requireDaemonWriter();
      } catch {
        return;
      }
      fences.closeUntilJournalRead();
      return;
    }
    for (const record of records) fences.closeForReplay(record.storageIdentity);
  };

  /**
   * CAN-9908 fix rounds 1, 2 and 3b: the replay of the deletion records a
   * previous host (or a wipe of this one that failed part way) left
   * (scope-deletion-records.ts), with each recorded storage closed
   * ({@link closeRecordedDeletions}) until its record settles.
   *
   * Round 3b (I1): a storage identity's live wipe and its replay run one at
   * a time ({@link underStorageLock}). A replay reads the identity's record
   * again under that lock and acts only on the record there now: one a live
   * wipe already settled is gone, so a chat admitted after that wipe is
   * never wiped from a stale list of records.
   *
   * Round 3b (I2): a record left pending is retried by a daemon-owned timer
   * with bounded backoff ({@link scheduleReplayRetry}), cancelled when the
   * fences are disposed, so its storage reopens once the fault clears
   * without another deletion call. Deletion RPCs never wait for a global
   * pass: a begin settles its own storage identity's record only.
   *
   * A record whose scope still resolves to the storage it names is wiped
   * again under a storage fence, which stops the scope's live turns first;
   * one whose scope authoritatively resolves to other storage now is
   * dropped. A replay that fails, or whose scope's storage could not be
   * resolved (a transient failure), keeps its record and its storage closed
   * for the next attempt.
   */
  interface ReplayState {
    /** Per storage identity: the tail of its serialized wipes and replays. */
    readonly locks: Map<string, Promise<void>>;
    /** Per storage identity: its retry timer and failed attempts so far. */
    readonly retries: Map<
      string,
      { attempts: number; timer?: ReturnType<typeof setTimeout> }
    >;
    /** The records' read, retried while it fails. */
    scanRetry?: { attempts: number; timer?: ReturnType<typeof setTimeout> };
    disposed: boolean;
  }
  const replayStates = new WeakMap<ChatScopeFenceRegistry, ReplayState>();
  const replayStateOf = (fences: ChatScopeFenceRegistry): ReplayState => {
    let state = replayStates.get(fences);
    if (!state) {
      const created: ReplayState = {
        locks: new Map(),
        retries: new Map(),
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

  /**
   * Runs `run` once every earlier wipe or replay of `identity` settled, and
   * before any later one starts (CAN-9908 fix round 3b, I1).
   */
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

  /**
   * One replay of `identity`'s record, under its lock, on the record as it
   * is now. `settled`: no record is left and the storage reopened.
   * `pending`: the record (or an unreadable one) stays, with its storage
   * closed. Never throws.
   */
  const replayIdentity = (
    repository: ChatStateV2Repository,
    fences: ChatScopeFenceRegistry,
    identity: string,
  ): Promise<'settled' | 'pending'> =>
    underStorageLock(fences, identity, async () => {
      if (replayStateOf(fences).disposed) return 'pending';
      let record: ChatScopeDeletionRecord | undefined;
      try {
        record = await readChatScopeDeletionRecord(options.dataRoot, identity);
      } catch (error) {
        logScopeError('[chat-scope] Reading a deletion record failed', error);
        fences.closeForReplay(identity);
        return 'pending';
      }
      if (!record) {
        // Settled meanwhile (the live wipe that wrote it, or an earlier
        // replay): nothing is left to wipe, and the storage reopens.
        fences.reopenAfterReplay(identity);
        return 'settled';
      }
      // A record found now (one a failed wipe of this host left) closes its
      // storage too, until it settles.
      fences.closeForReplay(identity);
      try {
        let resolved: string;
        try {
          resolved = (options.storageIdentity ?? chatScopeStorageIdentity)(
            record.scope,
          );
        } catch (error) {
          // m-sec: a failure to resolve is not evidence the storage is
          // obsolete; the record and its closure stay for the next attempt.
          logScopeError(
            '[chat-scope] Resolving a deletion record scope failed',
            error,
          );
          return 'pending';
        }
        if (resolved !== identity) {
          // The scope resolves to other storage now: the recorded storage is
          // no scope's to wipe, and nothing is admitted to it either.
          await removeChatScopeDeletionRecord(
            options.dataRoot,
            options.ownership,
            identity,
          );
          fences.reopenAfterReplay(identity);
          return 'settled';
        }
        const { fenceId } = await fences.begin(
          repository,
          record.scope,
          'storage',
          DELETION_REPLAY_TTL_MS,
          DELETION_REPLAY_HOLDER,
          { teardownLiveTurns: true },
        );
        const fence = await fences.take(fenceId, DELETION_REPLAY_HOLDER, false);
        const progress = { chatsRemoved: false };
        let applied = false;
        try {
          const result = await wipe(
            repository,
            fences.pinnedScope(fence),
            progress,
            () => fences.assertWipeStorage(fence),
          );
          applied = result.outcome === 'applied';
        } finally {
          await fences.end(fence.id, applied ? 'completed' : 'failed', {
            chatsRemoved: progress.chatsRemoved || applied,
          });
        }
        // Applied, or refused before it removed anything (a Primary chat):
        // nothing is left to finish either way, and the storage reopens.
        if (!applied && progress.chatsRemoved) return 'pending';
        await removeChatScopeDeletionRecord(
          options.dataRoot,
          options.ownership,
          identity,
        );
        fences.reopenAfterReplay(identity);
        return 'settled';
      } catch (error) {
        logScopeError('[chat-scope] Replaying a deletion record failed', error);
        return 'pending';
      }
    });

  /**
   * Replays `identity` now; a record left pending is retried later with
   * backoff, and a settled one cancels its retry. Never throws.
   */
  const replayAndRecover = async (
    repository: ChatStateV2Repository,
    fences: ChatScopeFenceRegistry,
    identity: string,
  ): Promise<void> => {
    const outcome = await replayIdentity(repository, fences, identity);
    const { retries } = replayStateOf(fences);
    if (outcome === 'pending') {
      scheduleReplayRetry(repository, fences, identity);
      return;
    }
    const retry = retries.get(identity);
    if (retry?.timer) clearTimeout(retry.timer);
    retries.delete(identity);
  };

  /**
   * CAN-9908 fix round 3b (I2): the daemon's own retry of a pending record,
   * off every RPC path: one timer per storage identity, each attempt after
   * the last failed one doubling from the base delay up to the cap, for as
   * long as the record is pending; cancelled when the fences are disposed.
   */
  const scheduleReplayRetry = (
    repository: ChatStateV2Repository,
    fences: ChatScopeFenceRegistry,
    identity: string,
  ): void => {
    const state = replayStateOf(fences);
    if (state.disposed) return;
    const retry = state.retries.get(identity) ?? { attempts: 0 };
    if (retry.timer) return;
    retry.attempts += 1;
    const timer = setTimeout(() => {
      delete retry.timer;
      void replayAndRecover(repository, fences, identity);
    }, retryDelayMs(retry.attempts));
    timer.unref?.();
    retry.timer = timer;
    state.retries.set(identity, retry);
  };

  /**
   * Reads every record, closes its storage and replays each storage
   * identity independently (at most {@link DELETION_REPLAY_CONCURRENCY} at
   * a time). The host starts it as it serves; a failed read is retried with
   * backoff, and keeps every scope closed while the host never read them.
   */
  const replayDeletionRecords = async (
    repository: ChatStateV2Repository,
    fences: ChatScopeFenceRegistry,
  ): Promise<void> => {
    // Only a daemon that writes chat storage wrote records, or wipes them.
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
      logScopeError('[chat-scope] Reading deletion records failed', error);
      const retry = state.scanRetry ?? { attempts: 0 };
      state.scanRetry = retry;
      if (!retry.timer) {
        retry.attempts += 1;
        const timer = setTimeout(() => {
          delete retry.timer;
          void replayDeletionRecords(repository, fences);
        }, retryDelayMs(retry.attempts));
        timer.unref?.();
        retry.timer = timer;
      }
      return;
    }
    if (state.scanRetry?.timer) clearTimeout(state.scanRetry.timer);
    delete state.scanRetry;
    const identities = [
      ...new Set(records.map((record) => record.storageIdentity)),
    ];
    for (const identity of identities) fences.closeForReplay(identity);
    // Every pending wipe's storage is closed: the rest reopen.
    fences.journalRead();
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < identities.length) {
        const identity = identities[next];
        next += 1;
        if (identity !== undefined)
          await replayAndRecover(repository, fences, identity);
      }
    };
    await Promise.all(
      Array.from(
        { length: Math.min(DELETION_REPLAY_CONCURRENCY, identities.length) },
        worker,
      ),
    );
  };

  /**
   * CAN-9908 fix round 3b (I2): before a begin fences `scope`, its own
   * storage's recorded wipe (if any) is replayed once, as the global pass
   * did before; other storage's records never delay it. Storage that does
   * not resolve refuses `core.chat.scope.storageUnresolved`, as the begin
   * would.
   */
  const replayOwnRecord = async (
    repository: ChatStateV2Repository,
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
      // The begin would fence nothing it could resolve: it refuses now.
      throw error instanceof CanopyOperationError
        ? error
        : chatScopeStorageUnresolvedError(error);
    }
    await replayAndRecover(repository, fences, identity);
  };

  const begin = async (
    params: BeginParams,
    context: CanopyHandlerContext,
  ): Promise<BeginResult> => {
    requireDaemonWriter();
    const { repository, fences } = requireHost();
    await confine(params.scope);
    return once('core.chat.scope.deletion.begin', params, context, async () => {
      await replayOwnRecord(repository, fences, params.scope);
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
        // CAN-9199 CQ-2c-0: only a completion that applied commits the
        // scope's queue deletion. A wipe that was refused before removing
        // anything (a Primary chat, core.chat.scope.tooLarge) leaves the
        // chats, so their queued sends stay too; one that began removing
        // them discards their sends whatever else fails. The fence still
        // ends, and a discard that failed fails this complete. From the
        // claim on, the fence is spent: a failure is final, so the same key
        // answers it again rather than fenceNotFound.
        final();
        let applied = false;
        const progress = { chatsRemoved: false };
        try {
          if (!params.wipe) {
            applied = true;
            return { outcome: 'applied', removedChatIds: [] };
          }
          // A wipe always runs under a storage fence, as deleteScope does,
          // pinned to the storage its fence froze.
          const pinned = fences.pinnedScope(fence);
          const assertStorage = (): void => fences.assertWipeStorage(fence);
          assertStorage();
          // CAN-9908 fix round 3b (I1): one wipe or replay of this storage at
          // a time, from its record's write to its settlement, so a replay
          // never acts on this record once this wipe settled it.
          return await underStorageLock(fences, fence.key, async () => {
            assertStorage();
            // CAN-9908 fix round 1: durable before anything is removed, bound
            // to the storage this fence froze, so a wipe the daemon does not
            // finish is replayed by the next host (never on another storage).
            await writeChatScopeDeletionRecord(
              options.dataRoot,
              options.ownership,
              fence.scope,
              fence.key,
              hostOperatingSystem(),
            );
            let keepRecord = true;
            try {
              const result =
                fence.kind === 'storage'
                  ? await wipe(repository, pinned, progress, assertStorage)
                  : await repository.runWithScopeDeletion(pinned, () =>
                      wipe(repository, pinned, progress, assertStorage),
                    );
              applied = result.outcome === 'applied';
              // Applied, or refused before removing anything: done.
              keepRecord = !applied && progress.chatsRemoved;
              return result;
            } catch (error) {
              // Kept only once the wipe began removing the chats.
              keepRecord = progress.chatsRemoved;
              throw error;
            } finally {
              if (keepRecord) {
                // CAN-9908 fix round 2 (C): a wipe that began removing the
                // chats and did not finish keeps its record, and its storage
                // stays closed when this fence ends, until a replay settles
                // it; round 3b (I2): the daemon retries that replay itself.
                fences.closeForReplay(fence.key);
                scheduleReplayRetry(repository, fences, fence.key);
              } else
                await removeChatScopeDeletionRecord(
                  options.dataRoot,
                  options.ownership,
                  fence.key,
                ).then(
                  // Settled, as a replay would: storage a record kept closed
                  // reopens.
                  () => fences.reopenAfterReplay(fence.key),
                  (error: unknown) => {
                    // The record stays, so its storage stays closed until a
                    // replay removes it, never admitting writes it would wipe.
                    fences.closeForReplay(fence.key);
                    scheduleReplayRetry(repository, fences, fence.key);
                    logScopeError(
                      '[chat-scope] Removing a deletion record failed',
                      error,
                    );
                  },
                );
            }
          });
        } finally {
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

  // CAN-9912 S27b. The launching desktop holds the archive operation and mutation locks,
  // checks the row generation and prepares the directory. Only the V2 copy
  // is ours. In particular we never create, replace or remove container.json.
  // CAN-9912 L6: a worktree archive captures the same way, under the
  // `service` fence its removal holds (the desktop then wipes the scope in
  // its data cleanup), only when no Work Entry row has its id and only into
  // a fresh archive. A Work Entry captures only under its `storage` fence.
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
    // A resumed worktree archive keeps the container ID it began under: a
    // build before UUID IDs began under the row's old name, a saved
    // reference of this worktree (worktree-service.ts
    // archiveContainerIdForRow). No other ID is this scope's archive.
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
      // A Work Entry keeps the refusal it had under any other fence.
      if (worktreeArchive && rows.length !== 0) throw chatScopeDeletingError();
      if (
        worktreeArchive &&
        !readEveryWorktreeRow(projectId)?.some(
          (row) => worktreeIdOfRow(row) === fencedWorktreeId,
        )
      )
        throw invalid('The worktree is missing.');
      // Only a worktree keeps a historical container ID; a Work Entry's is its own.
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
        if (append && worktreeArchive)
          throw invalid('The worktree archive is already committed.');
        if (append) {
          const manifest = CoreWorktreeResidueArchiveManifestSchema.parse(
            JSON.parse(await readFile(join(root, 'container.json'), 'utf8')),
          );
          if (
            manifest.projectId !== projectId ||
            manifest.id !== containerId ||
            manifest.kind !== 'work-entry' ||
            manifest.createdAt !== rows[0].createdAt ||
            manifest.restoredTo
          )
            throw invalid('The archive no longer belongs to this Work Entry.');
        }
        const checkCount = (count: number): void => {
          if (count > CORE_CHAT_SCOPE_MAX_ENTRIES) throw tooLarge();
        };
        // A new Work Entry and a retry after a wipe can both lack live
        // storage. Neither may initialize it or treat a failed read as empty.
        // A populated Work Entry initialized by the daemon may be below
        // format 4 while daemon format-4 promotion is off; capture its valid
        // storage under the storage fence and refuse only unreadable manifests.
        const missing = await repository.scopeStorageMissing(pinned);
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
          const live = idsOf(await repository.getState(pinned));
          checkCount(live.chats.length + live.archives.length);
        }
        // M1: stored under the checked container ID, the store desktop's
        // archive reader opens (archived-containers.ts archivedChatStorage),
        // which a resumed archive's historical ID differs from the UUID.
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
        return {
          location: destination,
          capturedChatIds: captured.chats,
          capturedArchiveIds: captured.archives,
        };
      });
    });
  };

  /**
   * CAN-9176 S15: a capture into host-owned staging, admitted through the
   * fences; with `fenceId` it runs inside the caller's own fence.
   */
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
            // Staging goes through the core staging store (identity-checked
            // discard, CAN-9909 S4-I); a split recovery capture is durable:
            // new parent directories are flushed, and so is the new root's
            // entry (CAN-9908 R4 m4).
            let root: string;
            let mintedId: string;
            let identity:
              | Awaited<ReturnType<typeof staging.create>>['identity']
              | undefined;
            if (isRecovery) {
              mintedId = randomUUID();
              await confineSplitRecoveryParentDurably(projectId);
              root = splitRecoveryRoot(projectId, mintedId);
              // Not recursive: the parent was just confined, and a fresh id
              // never names an existing entry.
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
              // The id was minted for this attempt only.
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

  /**
   * CAN-9176 S15: an import from host-owned staging, admitted through the
   * fences; it never overwrites a chat the scope holds.
   */
  const importScope = async (
    params: ImportParams,
    context: CanopyHandlerContext,
  ): Promise<ImportResult> =>
    once('core.chat.scope.import', params, context, async () => {
      try {
        assertLocationProject(params.scope, params.source);
        requireDaemonWriter();
        const source = params.source;
        requireDaemonStagingWriter(options.ownership, source);
        const root = resolveLocation(source);
        // Without merge an import restores the whole staged scope; the
        // backend refuses a subset of it, so a selection needs merge.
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
            // A staged source must be format 4 too; anything else is not a
            // chat storage this host imports.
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
            // Every selected id must be in staging, checked before anything
            // is applied: a missing one refuses and leaves the staging copy.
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
            const sanitize = <T extends (typeof tabs)[number]>(tab: T): T =>
              params.dropApprovalState
                ? {
                    ...tab,
                    approvalMode: undefined,
                    sessionApprovalRules: undefined,
                  }
                : tab;
            // A selected chat keeps its id; nothing else of staging is written.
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
            // Never an overwrite: the repository refuses an id the scope
            // already holds under the scope's lease (ChatScopeChatExistsError),
            // so the check and the write are one step.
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
            // Staging copies are consumed on import (a capture's output lives
            // until the import that applies it); split recovery copies stay
            // until discarded so a partial target undo can be followed by full
            // undo (CAN-9908).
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

  /** The copy, once both scopes are admitted. */
  const copyAdmitted = async (
    repository: ChatStateV2Repository,
    params: CopyParams,
    context: CanopyHandlerContext,
  ): Promise<CopyResult> => {
    // A copy flushes its source and writes its destination: both must be
    // format 4.
    await requireFormat4(repository, params.source);
    await requireFormat4(repository, params.destination);
    // Everything that identifies the request comes from its params.
    const targetOf = (entry: {
      chatId: string;
      destinationChatId?: string;
    }): string => entry.destinationChatId ?? entry.chatId;
    const requested = {
      chats: params.chats.map(targetOf),
      archives: (params.archives ?? []).map(targetOf),
    };
    // The schema refuses duplicates within chats and within archives; a
    // chat and an archive entry must not land on one id either.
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
    // A retry of a request the destination already recorded replays before
    // the source is read: the source may since have been deleted or archived.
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
    const pick = <T>(
      entries: readonly { chatId: string; destinationChatId?: string }[],
      find: (id: string) => T | undefined,
      rename: (item: T, id: string) => T,
    ): T[] =>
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
    const strip = <T extends (typeof state.tabsFile.tabs)[number]>(
      tab: T,
      id: string,
    ): T => {
      // A copy is never the Primary chat, and a pending bind stays with the
      // tab that recorded it (CAN-8423).
      const copied: T = { ...tab, id };
      delete copied.role;
      delete copied.remoteTurnPendingBind;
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
    // Source references follow the chats this copy writes live, under their
    // destination ids.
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
      // The repository's never-overwrite backstop runs under both scope
      // leases, so the id check and the copy are one step.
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
          // Copying no live chat leaves the destination's activation.
          keepDestinationActivation: true,
          // Same request, same mutation: a keyed retry replays, a new
          // request after a delete writes again.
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

  /**
   * CAN-9176 S15: a by-id copy between two scopes, admitted through the
   * fences on both; it never overwrites a chat the destination holds.
   */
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

  /**
   * CAN-9908: tabs Electron main already prepared (an external project
   * import) written into a scope in one repository transaction, admitted
   * through the fences as an import is, under the same core.chat.host grant.
   * Like import and copy it never overwrites: a tab id the scope holds, live
   * or archived, or one the user deleted there, refuses `already_exists` and
   * writes nothing. A same-key
   * replay after a restart answers from the committed mutation id.
   */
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
          // Bound to the caller, the key and the whole request (scope, tabs,
          // activation): after a restart only the identical request replays,
          // and a reused key with other params is a new write, never a false
          // `applied`.
          const mutationId = `scope-import-tabs:${requestKeyOf(
            context,
            params._meta.idempotencyKey,
          )}:${fingerprint}`;
          // An import never mints a Primary chat. The wire types a tab's
          // identity only; the chat state reducer owns the rest of its shape,
          // and only the launching desktop's proven peer holds core.chat.host.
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
              // No format 4 gate: these are plain tab writes, as
              // core.chat.create makes, and a new destination has no storage
              // yet (the repository creates it).
              // The committed request wrote exactly these tabs, all or none.
              if (await repository.hasMutation(params.scope, mutationId))
                return { outcome: 'applied' as const, importedChatIds: tabIds };
              try {
                await repository.transactWith(
                  params.scope,
                  (current, _revision, transaction) => {
                    const held = idsOf(current);
                    const existing = new Set([...held.chats, ...held.archives]);
                    // CAN-9912: an id the user deleted counts as held too, so
                    // a Retry under a fresh key never recreates or announces
                    // it; the caller records its receipt instead.
                    const clashes = tabIds.filter(
                      (tabId) =>
                        existing.has(tabId) || transaction.hasRemovedTab(tabId),
                    );
                    if (clashes.length > 0)
                      throw new ChatScopeChatExistsError(clashes.sort());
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
                // The held ids are the caller's own tab ids: a caller whose
                // ids are stable (a Retry) can count them as landed.
                if (error instanceof ChatScopeChatExistsError)
                  throw new CanopyOperationError(
                    {
                      kind: 'already_exists',
                      message:
                        'The chat scope already holds a chat the operation names.',
                      details: {
                        reason: 'chat_exists',
                        chatIds: [...error.chatIds],
                      },
                      retry: { kind: 'never' },
                    },
                    error,
                  );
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
  ): TabEntry => {
    const next: TabEntry = { ...tab };
    delete next.selectedRepoId;
    delete next.role;
    delete next.remoteTurnPendingBind;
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
    /**
     * Rollback mutation persisted BEFORE the compensation transaction runs, so
     * a restart resumes compensation instead of trusting the old copy.
     */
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
    /**
     * Set durably when compensation starts; until the record reaches
     * `compensated_failed`, every replay resumes compensation and never moves
     * forward to source removal.
     */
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
    // Spread own enumerable properties only: unloaded v2 tabs carry a throwing
    // `messages` getter on their prototype (`UnloadedTranscriptTab`).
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

  /**
   * Evaluates live chat and archive entries in `current` against their recorded
   * baselines: returns only the unchanged entries safe to remove, plus whether
   * any entry diverged (edited, moved between live/archive, or questions edited).
   */
  const evaluateBaselinePrune = (
    current: Pick<ChatState, 'tabsFile' | 'archivesFile'>,
    chatIds: readonly string[],
    archiveIds: readonly string[],
    chatBaselineList: SplitResult['destinations'][number]['chatBaselines'],
    archiveBaselineList: SplitArchiveBaselines,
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
      if (tabUnchanged && questionsUnchanged) {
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

  /**
   * Removes source entries only if every target entry still matches the version
   * captured/copied before destination writes. Any divergence aborts the
   * transaction with zero deletions and throws SplitDivergenceError.
   */
  const removeSourceEntriesConditional = async (
    repository: ChatStateV2Repository,
    scope: ScopeKey,
    chatIds: readonly string[],
    archiveIds: readonly string[],
    sourceChatBaselines: SplitResult['destinations'][number]['chatBaselines'],
    sourceArchiveBaselines: SplitArchiveBaselines,
    mutationId: string,
  ): Promise<void> => {
    if (chatIds.length === 0 && archiveIds.length === 0) return;
    await repository.transactWith(
      scope,
      (current) => {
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

  /**
   * Compensates a destination whose copy mutation committed: compares every
   * entry against its recorded baseline (or pre-copy snapshot + exact revision
   * if baselines were not yet persisted) INSIDE the removing transaction. Any
   * diverged entry is preserved in place and reported via `diverged: true`.
   */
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
      (current, revision) => {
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
        diverged = evaluateBaselinePrune(
          current,
          dest.migratedChatIds,
          dest.migratedArchiveIds,
          dest.chatBaselines,
          dest.archiveBaselines,
        ).hasDivergence;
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

  /** Every migrated id is present in the destination, live or archived. */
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

  /**
   * CAN-9908 J6: durable publication matching the Work Entry wipe marker
   * pattern — exclusive temp write, file fsync, atomic rename, and
   * platform-appropriate directory fsync (win32 enabled).
   */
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

  /**
   * Confines (creating as needed) `workspaces/<projectId>/split-recovery` and
   * flushes the parent of every directory this call created, so the first
   * pending split record cannot vanish on power loss with its new directory.
   */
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

  /**
   * CAN-9908: snapshot source to `splitRecovery`, persist durable progress
   * before destination writes, copy & rewrite per-destination chats/archives,
   * and remove moved + hard-deleted entries from source. Reconciles from the
   * durable progress record on same-key replay (including after a restart).
   */
  const split = async (
    params: SplitParams,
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
              if (
                activeTargets.length === 0 &&
                hardChatIds.length === 0 &&
                hardArchiveIds.length === 0
              ) {
                await repository.flushScope(params.source);
                return {
                  outcome: 'applied' as const,
                  destinations: [],
                  removedSourceChatIds: [],
                  removedSourceArchiveIds: [],
                };
              }
              const recoveryId = splitRecoveryIdForRequest(requestKey);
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

              await requireFormat4(repository, params.source);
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
              if (needFullPreflight) {
                const sourceCounts = idsOf(sourceState);
                if (
                  sourceCounts.chats.length + sourceCounts.archives.length >
                  CORE_CHAT_SCOPE_MAX_ENTRIES
                )
                  throw tooLarge();
                for (const chatId of removedSourceChatIds) {
                  if (!sourceTabById.has(chatId))
                    throw refusal(
                      'not_found',
                      'core.chat.notFound',
                      'A chat the split names was not found.',
                    );
                }
                for (const archiveId of removedSourceArchiveIds) {
                  if (!sourceArchiveById.has(archiveId))
                    throw refusal(
                      'not_found',
                      'core.chat.notFound',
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
                  if (
                    (await repository.scopeReadOnlyReason(
                      target.destination,
                    )) === 'unreadable'
                  )
                    await requireFormat4(repository, target.destination);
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
              if (!existingProgress) {
                const splitRecoveryParent =
                  await confineSplitRecoveryParentDurably(
                    params.source.projectId,
                  );
                await mkdir(recoveryRoot, { recursive: true });
                try {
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
                      throw refusal(
                        'not_found',
                        'core.chat.notFound',
                        'A chat the split names was not found.',
                      );
                  }
                  for (const archiveId of removedSourceArchiveIds) {
                    if (!sourceArchiveById.has(archiveId))
                      throw refusal(
                        'not_found',
                        'core.chat.notFound',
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
                      copyAttempt: 0,
                    })),
                  };
                  await writeSplitProgress(
                    recoveryRoot,
                    record,
                    splitRecoveryParent,
                  );
                } catch (error) {
                  await removeRecoveryDir(recoveryRoot).catch(() => undefined);
                  throw error;
                }
              } else {
                if (
                  (await repository.stagedScopeFormat(
                    recoveryRoot,
                    DAEMON_CHAT_SCOPE_STAGED_ID,
                  )) !== 'v4'
                )
                  throw importInvalid();
                record = existingProgress;
              }

              let activeCopyIndex: number | undefined;
              // CAN-9908 J1: once source removal has begun (either in this call
              // or a prior attempt), EVERY failure is uncertain until the final
              // `applied` record is durable; never compensate destinations.
              let sourceRemovalBegun =
                record.sourceRemoveAttempt > 0 ||
                record.phase === 'removing_source' ||
                record.phase === 'applied';
              try {
                // CAN-9908 R4: compensation is its own durable phase. Once a
                // destination rollback was intended, a replay never trusts the
                // old copy mutation: it checks the destination's contents. If
                // any rollback removed a migrated entry, compensation resumes;
                // only when every such destination is still intact (the
                // rollback never took effect) does the split move forward.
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
                      if (
                        (await repository.scopeReadOnlyReason(
                          target.destination,
                        )) === 'unreadable'
                      )
                        await requireFormat4(repository, target.destination);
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
                        // Copy mutation did NOT commit. Never accept or delete
                        // conflicting same-ID entries written by another caller.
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
                      undefined,
                      undefined,
                      'move',
                      {
                        refuseExistingIds: true,
                        keepDestinationActivation: true,
                        requestKey: copyRequestKey,
                      },
                    );
                    activeCopyIndex = undefined;
                    // Record committed destination BEFORE reading baselines so a
                    // failed baseline read still tracks and compensates/reconciles it.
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

                // CAN-9908 R4: never trust a recorded copy mutation alone.
                // Every migrated entry must still be present in its
                // destination (live or archived) before the source loses it.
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
              } catch (error) {
                const errorMessage =
                  error instanceof Error ? error.message : String(error);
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
                const preWriteRefusalOnActive =
                  error instanceof ChatScopeChatExistsError ||
                  error instanceof PrimaryChatProtectedError;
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
                    // A durable `compensating` status means the rollback may
                    // have committed already: always re-evaluate it (the
                    // baseline-guarded prune is idempotent) instead of
                    // trusting mutation-index lookups that can age out.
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
                        // Intent must be durable before any destination
                        // entry is removed; a failure here aborts this
                        // destination's compensation (uncertain).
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

  /**
   * CAN-9908: restore source chats/archives from `splitRecovery`, prune
   * unchanged migrated destination entries transactionally, and optionally
   * discard the recovery copy (or discard-only on finalize). Persists undo
   * progress and terminal results durably outside the disposable recovery
   * directory so retries after a host restart resume or acknowledge the
   * committed outcome even after the recovery copy has been discarded (J3/J6).
   */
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

              const discardIfPresent = async (): Promise<{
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
                return tryDiscardRecoveryRoot(recoveryRoot);
              };

              if (
                existingUndo?.phase === 'discarding' &&
                parent !== undefined
              ) {
                const cleanup = await discardIfPresent();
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

              await requireFormat4(repository, params.source);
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
                  if (
                    (await repository.stagedScopeFormat(
                      recoveryRoot,
                      DAEMON_CHAT_SCOPE_STAGED_ID,
                    )) !== 'v4'
                  )
                    throw importInvalid();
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
                        tabsToRestore,
                        (id) => (restoredSet.has(id) ? id : undefined),
                      ),
                      archivesFile: {
                        ...staged.archivesFile,
                        archived: archivesToRestore,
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
                  await repository.transactWith(
                    entry.destination,
                    (current) => {
                      const evalResult = evaluateBaselinePrune(
                        current,
                        entry.migratedChatIds,
                        entry.migratedArchiveIds,
                        entry.chatBaselines,
                        entry.archiveBaselines ?? [],
                      );
                      removableChatIds = evalResult.removableChatIds;
                      removableArchiveIds = evalResult.removableArchiveIds;
                      hasDivergence = evalResult.hasDivergence;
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
                    hasDivergence = evalResult.hasDivergence;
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
                // Persist `discarding` durably OUTSIDE the recovery directory
                // BEFORE deleting it so a crash after discard can still ack.
                undoRecord.phase = 'discarding';
                await writeSplitUndoProgress(undoParent, undoRecord);
                const cleanup = await discardIfPresent();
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

  /**
   * CAN-6995: the workflow assistant Library archive
   * (chat-host-workflow-archive.ts). Its scopes are workflow assistant
   * scopes, which no fence holds, so it is admitted by its own repository's
   * cross-process writer lock rather than the fences.
   */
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
          const createRepository = options.createWorkflowArchiveRepository;
          if (!createRepository)
            throw new CanopyOperationError({
              kind: 'capability_unavailable',
              message: 'Workflow Library archives are not served here.',
              retry: { kind: 'never' },
            });
          return await runWorkflowArchive(
            {
              dataRoot: options.dataRoot,
              ownership: options.ownership,
              createRepository,
            },
            params,
            fingerprint,
          );
        } catch (error) {
          throw translateScopeWriteError(error);
        }
      },
    );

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
        'core.chat.scope.flush': definitions['core.chat.scope.flush'],
        'core.chat.scope.import': definitions['core.chat.scope.import'],
        'core.chat.scope.importTabs': definitions['core.chat.scope.importTabs'],
        'core.chat.scope.split': definitions['core.chat.scope.split'],
        'core.chat.scope.split.undo': definitions['core.chat.scope.split.undo'],
        'core.chat.scope.workflowArchive':
          definitions['core.chat.scope.workflowArchive'],
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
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
      },
      streams: {},
    },
  });
  return Object.assign(module, {
    closeRecordedDeletions,
    replayDeletionRecords,
  });
}

/**
 * The scope a chat write's params name: top-level ids, a wire scope, or the
 * visual stage's `recipient` (#13487 review run 1).
 */
function writeScopeOf(params: unknown): ScopeKey | undefined {
  if (typeof params !== 'object' || params === null) return undefined;
  const projectId: unknown = Reflect.get(params, 'projectId');
  const worktreeId: unknown = Reflect.get(params, 'worktreeId');
  if (typeof projectId === 'string' && typeof worktreeId === 'string')
    return { projectId, worktreeId };
  const scope: unknown =
    Reflect.get(params, 'scope') ?? Reflect.get(params, 'recipient');
  if (typeof scope !== 'object' || scope === null) return undefined;
  // A core.chat.ingest write names its scope by project, as the scope ops do.
  const workspaceId: unknown =
    Reflect.get(scope, 'workspaceId') ?? Reflect.get(scope, 'projectId');
  const scopeWorktreeId: unknown = Reflect.get(scope, 'worktreeId');
  return typeof workspaceId === 'string' && typeof scopeWorktreeId === 'string'
    ? { projectId: workspaceId, worktreeId: scopeWorktreeId }
    : undefined;
}

/** Electron main's answer to a chat command while its scope is deleted. */
export const DAEMON_CHAT_SCOPE_DELETING_REASON = 'Chat scope is being deleted';

/** What a fenced chat command checks before its answer, and the scope rows. */
export interface ChatScopeAdmissionOptions {
  /** The compiled ownership rows the chat host was composed with. */
  readonly ownership: readonly StorageOwnershipRow[];
}

/**
 * A chat write module (lifecycle, queue, message send) whose instructions are admitted
 * through the fences, outside their command keys, as
 * `runWithScopeActivity` admits Electron main's commands: counted while they
 * run so a new fence waits for them, and while a fence holds their scope
 * answered as ChatStateService answers a command then
 * (chat-state-service.ts:7968-7979): `outcome: 'rejected'` with the scope's
 * revision and reason, before the command's key is bound. That answer runs
 * the write modules' own checks first (ownership rows, command key, scope
 * ids, the unserved workflow and Bot surfaces) and loads no storage: the
 * revision is the one the fence recorded when it held. An instruction with
 * no command id refuses `core.chat.scope.deleting`.
 */
export function wrapChatModuleWithScopeAdmission(
  module: RuntimeModule,
  getFences: () => ChatScopeFenceRegistry | undefined,
  options: ChatScopeAdmissionOptions,
): RuntimeModule {
  const { guardBotStorage: defaultGuard } =
    createDaemonRepositoryPortS4Members();
  // A fence is held only while the host runs, so its installed port answers a
  // Bot's canonical ID (CAN-9909 8a-H SC-1); every other project as before.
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
  ): Promise<unknown> => {
    requireDaemonChatWriter(options.ownership);
    // Visual staging has no command id; its schema's code answers the fence.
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
    if (typeof commandId !== 'string') throw chatScopeDeletingError();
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
        // A scope whose storage does not resolve is never keyed by its raw
        // ids: it is fenced while any fence is held, else admitted against
        // every scope (ChatScopeFenceRegistry.runAdmitted).
        if (fences.isFenced(scope))
          return refuse(fences, params as object, scope);
        return fences.runAdmitted(scope, run);
      },
    ]),
  );
  return {
    ...module,
    handlers: { ...module.handlers, instructions },
  };
}
