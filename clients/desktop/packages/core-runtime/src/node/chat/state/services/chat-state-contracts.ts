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

interface LegacyChatRevisionGapRecovery {
  expectedRevision: number;
  foundRevision?: number;
  newestRevision: number;
  tabsRevision: number;
  archiveRevision: number;
  staleComponent: 'tabs' | 'archives' | 'journal';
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
  attributeOwner(scope: ChatWaitScope): void;
  enterQueue(queueDepth: number, owner: ChatWaitQueueOwner): void;
  failPhase(): void;
  claim(): void;
  finish(outcome: 'completed' | 'failed' | 'released'): void;
  noteProjectInventoryCall(): void;
}

export type ChatStateCommitListener = (
  commit: ChatStateCommit,
  wait?: ChatWaitOperation,
) => void | Promise<void>;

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

export interface PinnedChatScopeKey extends ChatScopeKey {
  readonly storageDirectory?: string;
}

export interface ChatStateCommit {
  cardChanges?: Extract<
    ChatStateChange,
    { type: 'delegation.card_state_updated' }
  >[];
  initiatedChanges?: Extract<ChatStateChange, { type: 'chat.initiated' }>[];
  projectId: string;
  worktreeId: string;
  baseRevision: number;
  revision: number;
  record: ChatJournalRecord;
  state: CanonicalChatState;
  applied: boolean;
  transcriptResets?: readonly string[];
  advancedChatIds?: readonly string[];
  markerRaisedChatIds?: readonly string[];
}

export interface ChatMutationOptions {
  source: ChatJournalRecord['source'];
  mutationId?: string;
  additionalMutationIds?: readonly string[];
  commandResult?: Omit<PersistedCommandReceipt, 'revision'>;
  checkpoint?: boolean;
  expectedRevision?: number;
  allowDuringScopeDeletion?: boolean;
  chatIds?: readonly string[];
  fullTranscript?: boolean;
  rewriteReason?: 'prompt_relocation';
  initiated?: Extract<ChatStateChange, { type: 'chat.initiated' }>;
  preparePublish?: () => Promise<void>;
  beforePublish?: () => void;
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
    | 'delta_journal_newer_format'
    | 'delta_journal_torn_tail_dropped'
    | 'delta_journal_conflicting_echo_quarantined'
    | 'delta_journal_promoted'
    | 'delta_journal_promotion_failed'
    | 'delta_journal_demoted'
    | 'delta_journal_demotion_failed'
    | 'format4_promoted'
    | 'format4_promotion_failed'
    | 'format4_promotion_exhausted';
  occurredAt: string;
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
  journalTailReason?: 'incomplete' | 'checksum_mismatch';
  journalQuarantineFile?: string;
  revisionGap?: LegacyChatRevisionGapRecovery;
}

export interface ChatStateTransactionContext {
  readonly storageDirectory?: string;
  readonly activeTabRevision: number;
  getRemoteControlSendReceipt(
    userMessageId: string,
  ): PersistedCommandReceipt | undefined;
  hasRemovedTab(tabId: string): boolean;
  hasRemovedArchiveEntry(archiveEntryId: string): boolean;
  hasRemovedMessage(messageId: string, chatId?: string): boolean;
  readonly turnLaunchAttempts?: ChatTurnLaunchAttemptsView;
  afterApprovalStateMarks?(effect: () => void): void;
  transcriptFields?: TranscriptFieldPreparation;
}

export interface TranscriptFieldPreparation {
  readonly format: 4;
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
  declare public readonly cause?: unknown;
  public readonly lasting: boolean;

  public constructor(
    message: string,
    options?: { cause?: unknown; lasting?: boolean },
  ) {
    super(message);
    this.lasting = options?.lasting === true;
    if (options && 'cause' in options) {
      this.cause = options.cause;
    }
  }
}

export type ChildStreamWritePreparation = (
  descriptor: TranscriptStreamDescriptor | undefined,
  storedRow: (messageId: string) => Promise<DelegationChildRow | undefined>,
) => Promise<readonly DelegationChildRow[]>;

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

export type ChatFormat4Reason =
  | 'none'
  | 'disk_full'
  | 'permission'
  | 'io'
  | 'integrity'
  | 'unrecoverable'
  | 'unrecoverable_journal'
  | 'other';

export type ChatFormat4PauseReason =
  | 'activity'
  | 'battery'
  | 'disk'
  | 'switch_off'
  | 'sweep_switch_off';

export type ChatFormat4Trigger = 'sweep' | 'load' | 'pre-handoff';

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

export type ChatStorageFailure =
  | { kind: 'load'; error: unknown; newerFormat: boolean }
  | { kind: 'checkpoint' | 'promotion'; error: unknown };
