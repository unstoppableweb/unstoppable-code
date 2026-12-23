import type {
  ChatJournalRecord,
  ChatStateLoadError,
  ChatStateChange,
  PersistedCommandReceipt,
} from '@canopy/agent-transcript/chat-state/types';
import type { DelegationChildRow } from '@canopy/agent-transcript';
import type { PersistedToolOutputReference } from '@canopy/agent-transcript/types';
import type { TranscriptStreamDescriptor } from '@canopy/protocol/canopy-core';
import type { CanonicalChatState } from './chat-state-reducer';
import type { ChatTurnLaunchAttemptsView } from '../../storage/chat-turn-launch-attempts';

declare function writeSyncedJsonTemp(
  targetPath: string,
  value: unknown,
  options?: { shouldAbort?: () => boolean },
): Promise<string>;

/**
 * A v1 scope whose snapshots and journal no longer form one contiguous
 * revision chain (for example a stale archive snapshot whose bridging journal
 * records were compacted). Metadata only: it never carries chat content.
 */
interface LegacyChatRevisionGapRecovery {
  /** First revision the chain needed but the journal did not contain. */
  expectedRevision: number;
  /** First retained revision above the hole; absent when none was retained. */
  foundRevision?: number;
  newestRevision: number;
  tabsRevision: number;
  archiveRevision: number;
  /** The snapshot left behind the other, or `journal` for an internal hole. */
  staleComponent: 'tabs' | 'archives' | 'journal';
  /** Retained mutations that could not apply to the recovered base state. */
  skippedMutationCount: number;
}

interface ChatWaitScope {
  projectId?: string;
  worktreeId?: string;
  taskId?: string;
  chatId?: string;
  botId?: string;
}

type ChatWaitQueueOwner = () =>
  | Pick<ChatWaitOperation, 'id' | 'name'>
  | undefined;

export interface ChatWaitOperation {
  readonly id: string;
  readonly name: string;
  readonly currentPhase: string;
  phase(name: string, queueDepth?: number, scope?: ChatWaitScope): void;
  /** Names the owner of an unowned operation without closing its phase. */
  attributeOwner(scope: ChatWaitScope): void;
  /** Enters `queue_wait`; its records name whichever operation `owner` reports. */
  enterQueue(queueDepth: number, owner: ChatWaitQueueOwner): void;
  /** The current phase closes as failed, whichever call closes it. */
  failPhase(): void;
  claim(): void;
  finish(outcome: 'completed' | 'failed' | 'released'): void;
  noteProjectInventoryCall(): void;
}

/**
 * A commit observer. `wait`, when present, is the commit's publication timing,
 * started when its publication slot was reserved.
 */
export type ChatStateCommitListener = (
  commit: ChatStateCommit,
  wait?: ChatWaitOperation,
) => void | Promise<void>;

/** Starts a commit's publication timing when its publication slot is reserved. */
export type ChatStateCommitWaitStarter = (
  commit: ChatStateCommit,
) => ChatWaitOperation;

export type ChatScopeLifecycle =
  | 'unloaded'
  | 'loading'
  | 'ready'
  | 'draining'
  | 'disposed'
  | 'recovery_error';

export interface ChatScopeKey {
  projectId: string;
  worktreeId: string;
}

/**
 * CAN-9199 CQ-2c-0: a scope pinned to the storage directory its caller froze
 * (a deletion fence's storage identity). Every repository operation on it
 * refuses, before it loads anything, once the scope resolves elsewhere.
 */
export interface PinnedChatScopeKey extends ChatScopeKey {
  readonly storageDirectory?: string;
}

export interface ChatStateCommit {
  /** S2 supplies descriptor-only card changes after durable admission. */
  cardChanges?: Extract<
    ChatStateChange,
    { type: 'delegation.card_state_updated' }
  >[];
  /**
   * The `chat.initiated` change of an initiated send this commit accepted
   * (CAN-4174): published with the commit, never journaled.
   */
  initiatedChanges?: Extract<ChatStateChange, { type: 'chat.initiated' }>[];
  projectId: string;
  worktreeId: string;
  baseRevision: number;
  revision: number;
  record: ChatJournalRecord;
  state: CanonicalChatState;
  /** True only when this call appended a new durable journal record. */
  applied: boolean;
  /**
   * Chat ids whose `transcript.updated` change must carry `reset`: the commit
   * shifted existing rows' logical ranks, or removed or replaced rows. Absent
   * when the backend does not report it; publishers then apply the mutation
   * rule.
   */
  transcriptResets?: readonly string[];
  /**
   * Chats whose delegation state advanced the revision without a change a
   * window shows (a stream's registration or opening, rows on a stream with
   * no card state, a receipt). Their unchanged transcript descriptors stand
   * in for the change, so the revision chain has no gap to resync over.
   */
  advancedChatIds?: readonly string[];
  /**
   * Chats whose marker revision this commit raised (CAN-7866). Only their
   * pushes carry a marker-only patch. Absent when the backend does not
   * report it; publishers then add the patch to every change that can raise.
   */
  markerRaisedChatIds?: readonly string[];
}

export interface ChatMutationOptions {
  source: ChatJournalRecord['source'];
  mutationId?: string;
  commandResult?: Omit<PersistedCommandReceipt, 'revision'>;
  checkpoint?: boolean;
  expectedRevision?: number;
  /** Reserved for the semantic removal committed by deleteScope itself. */
  allowDuringScopeDeletion?: boolean;
  /** Explicit transcript selection used by the per-chat storage backend. */
  chatIds?: readonly string[];
  fullTranscript?: boolean;
  /**
   * Set by a turn start that must move an already-committed prompt to its
   * dispatch position (phase 25): the full rewrite it causes is reported
   * with this reason instead of a patch or removal.
   */
  rewriteReason?: 'prompt_relocation';
  /**
   * An initiated send's `chat.initiated` change (CAN-4174), published with
   * this commit when it applies; never journaled.
   */
  initiated?: Extract<ChatStateChange, { type: 'chat.initiated' }>;
  /** Async preparation performed after durable payload staging. */
  preparePublish?: () => Promise<void>;
  /** Synchronous guard immediately before durable publication starts. */
  beforePublish?: () => void;
  /**
   * Synchronous notification once durable publication succeeds (v2 journal
   * rename succeeded) or reaches the uncertain write boundary (delta journal
   * append started). Never fires on a definite pre-publication refusal or
   * v2 journal rename failure.
   */
  onPublished?: () => void;
}

export class ChatStateRevisionConflictError extends Error {
  public override readonly name = 'ChatStateRevisionConflictError';

  public constructor(
    public readonly expectedRevision: number,
    public readonly actualRevision: number,
  ) {
    super(
      `Expected revision ${expectedRevision}, current revision is ${actualRevision}`,
    );
  }
}

export interface ScopePaths {
  tabs: string;
  archives: string;
  journal: string;
}

export interface ChatStateRepositoryOptions {
  resolvePaths?: (scope: ChatScopeKey) => ScopePaths;
  now?: () => number;
  createId?: () => string;
  onCommit?: ChatStateCommitListener;
  hasLiveDependency?: (scope: ChatScopeKey) => boolean;
  /** Injectable checkpoint writer for deterministic cooperative-abort tests. */
  writeSyncedJsonTemp?: typeof writeSyncedJsonTemp;
  checkpointIdleMs?: number;
  checkpointBoundaryDelayMs?: number;
  maxCheckpointAborts?: number;
  maxCheckpointDeferralMs?: number;
  onStorageDiagnostic?: (diagnostic: ChatStateStorageDiagnostic) => void;
}

export interface ChatStateStorageDiagnostic {
  kind:
    | 'journal_loaded'
    | 'journal_growth'
    | 'transcript_bearing_mutation'
    | 'checkpoint_aborted'
    | 'checkpoint_starvation'
    | 'checkpoint_forced'
    | 'checkpoint_completed'
    | 'artifact_maintenance_failed'
    | 'transcript_preview_close_failed'
    | 'legacy_chat_revision_gap_recovered'
    /**
     * A delta-journal record this build does not know (written by a newer
     * build) stopped the load; the scope is in `recovery_error`.
     */
    | 'delta_journal_newer_format'
    /**
     * Unacknowledged bytes after a delta journal's last verified record were
     * excluded from replay (`recordBytes`), never treated as committed.
     */
    | 'delta_journal_torn_tail_dropped'
    /**
     * Startup recovery copied active rows it could not reconcile with the
     * committed history to a quarantine file (`journalQuarantineFile`,
     * `recordCount` rows) and replayed the journal without them (CAN-6902).
     */
    | 'delta_journal_conflicting_echo_quarantined'
    /** The scope moved to the delta journal (storage manifest version 3). */
    | 'delta_journal_promoted'
    /** Promotion failed; the scope stays version 2; retried with backoff. */
    | 'delta_journal_promotion_failed'
    /** The scope returned to version 2 storage; its journal was removed. */
    | 'delta_journal_demoted'
    /**
     * Demotion failed; the scope stays version 3, readable and writable
     * through its journal, and a later sweep or load retries.
     */
    | 'delta_journal_demotion_failed'
    /** The scope moved from format 3 to storage format 4 (manifest version 4). */
    | 'format4_promoted'
    /** A format 4 promotion attempt failed; the scope stays format 3. */
    | 'format4_promotion_failed'
    /** Every format 4 promotion retry is spent until the next process. */
    | 'format4_promotion_exhausted';
  occurredAt: string;
  /** The rollback-safe initial release remains entirely v1-authoritative. */
  storageAuthority: 'v1' | 'v2';
  projectId: string;
  worktreeId: string;
  journalBytes: number;
  recordBytes?: number;
  recordCount?: number;
  maxRecordBytes?: number;
  meanRecordBytes?: number;
  checkpointDurationMs?: number;
  checkpointAbortCount?: number;
  maintenanceReason?:
    | 'io'
    | 'capacity'
    | 'pending_replay'
    | 'invalid_sidecar'
    | 'unknown';
  /**
   * `delta_journal_torn_tail_dropped` only: why the tail was not a frame
   * (`incomplete`: cut short; `checksum_mismatch`: complete but invalid).
   */
  journalTailReason?: 'incomplete' | 'checksum_mismatch';
  /**
   * `delta_journal_torn_tail_dropped`: base name of the quarantine copy in
   * the scope directory, when the tail was kept for inspection.
   * `delta_journal_conflicting_echo_quarantined`: the quarantined rows' copy.
   */
  journalQuarantineFile?: string;
  /** `legacy_chat_revision_gap_recovered` only; revisions, never content. */
  revisionGap?: LegacyChatRevisionGapRecovery;
}

export interface ChatStateTransactionContext {
  readonly activeTabRevision: number;
  getRemoteControlSendReceipt(
    userMessageId: string,
  ): PersistedCommandReceipt | undefined;
  hasRemovedTab(tabId: string): boolean;
  hasRemovedArchiveEntry(archiveEntryId: string): boolean;
  /** Omitting chatId retains the legacy scope-wide fence. */
  hasRemovedMessage(messageId: string, chatId?: string): boolean;
  /**
   * The scope's chat turn launch attempts (CAN-9909 8-C D2), staged into this
   * transaction's commit; absent in repositories that do not keep them.
   */
  readonly turnLaunchAttempts?: ChatTurnLaunchAttemptsView;
  /**
   * Runs `effect` once this transaction has marked the approval-state changes
   * of its own mutations, still inside the transaction and before its commit
   * (CAN-9909 m2). A launch attempt minted here records its admitted revision
   * through it, so a send that changes approval state in its own commit is
   * checked against the revision that commit leaves. Absent in repositories
   * that mark no approval state.
   */
  afterApprovalStateMarks?(effect: () => void): void;
  /**
   * Format 4 scopes only; absent otherwise and in older repositories. Lets
   * ingest publish a final body from chunks inside the transaction, under its
   * rollback, instead of building the whole body string.
   */
  transcriptFields?: TranscriptFieldPreparation;
}

export interface TranscriptFieldPreparation {
  readonly format: 4;
  /** The reference `ChatTranscriptArtifacts.put` would give the joined chunks. */
  publish(
    chatId: string,
    chunks: Iterable<string> | AsyncIterable<string>,
    signal?: AbortSignal,
  ): Promise<PersistedToolOutputReference>;
}

export class ChatStateRepositoryLoadError
  extends Error
  implements ChatStateLoadError
{
  public override readonly name = 'ChatStateLoadError';
  public readonly code = 'recovery_error' as const;
  public readonly retryable = false;
  // `declare`: only some programs' libs (via type-fest) give Error a `cause`.
  declare public readonly cause?: unknown;

  public constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    if (options && 'cause' in options) {
      this.cause = options.cause;
    }
  }
}

/**
 * Prepares a child stream write inside the scope lease turn that commits it:
 * receives the stream's descriptor (undefined when it is not registered) and
 * a point read of a stored row at that descriptor's revision, and returns the
 * rows to commit. Returning none commits nothing; throwing refuses the write.
 */
export type ChildStreamWritePreparation = (
  descriptor: TranscriptStreamDescriptor | undefined,
  storedRow: (messageId: string) => Promise<DelegationChildRow | undefined>,
) => Promise<readonly DelegationChildRow[]>;

/** The outcome of a prepared child stream write. */
export type PreparedChildStreamCommit =
  | {
      readonly committed: false;
      readonly prepared: TranscriptStreamDescriptor | undefined;
    }
  | {
      readonly committed: true;
      readonly prepared: TranscriptStreamDescriptor | undefined;
      readonly applied: boolean;
      readonly revision: number;
      readonly descriptor: TranscriptStreamDescriptor;
    };

/** Structural restatement of desktop's `ChatFormat4Reason` (CAN-9199 S5b). */
export type ChatFormat4Reason =
  | 'none'
  | 'disk_full'
  | 'permission'
  | 'io'
  | 'integrity'
  | 'unrecoverable'
  | 'unrecoverable_journal'
  | 'other';

/** Structural restatement of desktop's `ChatFormat4PauseReason` (CAN-9199 S5b). */
export type ChatFormat4PauseReason =
  | 'activity'
  | 'battery'
  | 'disk'
  | 'switch_off'
  | 'sweep_switch_off';

/** Structural restatement of desktop's `ChatFormat4Trigger` (CAN-9199 S5b). */
export type ChatFormat4Trigger = 'sweep' | 'load' | 'pre-handoff';

/**
 * Structural restatement of desktop's `ChatFormat4Outcome` (CAN-9199 S5b) so
 * core-runtime chat state modules can emit format-4 telemetry callbacks
 * without importing Electron main's instrumentation module.
 */
export type ChatFormat4Outcome = (
  | { readonly event: 'promoted'; readonly attempt: number }
  | {
      readonly event: 'promotion_failed';
      readonly attempt: number;
      readonly error: unknown;
    }
  | { readonly event: 'retries_exhausted'; readonly attempt: number }
  | { readonly event: 'newer_format_refused' }
  | { readonly event: 'slow_checkpoint'; readonly durationMs: number }
  | { readonly event: 'sweep_pass_completed'; readonly remaining: number }
  | { readonly event: 'sweep_paused'; readonly reason: ChatFormat4PauseReason }
  | {
      readonly event: 'sweep_scope_backed_off';
      readonly reason: ChatFormat4Reason;
    }
  | { readonly event: 'sweep_scope_quarantined'; readonly lostRecords: number }
  | {
      readonly event: 'prehandoff_completed' | 'prehandoff_bound_exceeded';
      readonly durationMs: number;
      readonly remaining: number | undefined;
    }
) & {
  readonly trigger?: ChatFormat4Trigger;
};

/**
 * Structural restatement of desktop's `ChatStorageFailure` (CAN-9199 S5b) so
 * core-runtime chat state modules can emit storage failure callbacks without
 * importing Electron main's instrumentation module.
 */
export type ChatStorageFailure =
  | { kind: 'load'; error: unknown; newerFormat: boolean }
  | { kind: 'checkpoint' | 'promotion'; error: unknown };
