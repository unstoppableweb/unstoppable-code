/*
 * The host side of a Work Entry removal in core (CAN-9998): what the
 * automatic archive (`archiveWorkEntryInCore`) and the manual delete read or
 * do that core does not own. Host state (the registry row, the routed chat
 * capture) stays opaque: core decides on the path-free views the host
 * projects, and the host builds every typed refusal its callers match by
 * class. Live sessions, E2E seams and lazy imports stay host-side. Members
 * are append-only.
 */

export interface WorkEntryRemovalHostTypes {
  /** The host's registry row: a meta row or a strict list row. */
  readonly entry: unknown;
  /** The routed chat capture the daemon route hands the publication. */
  readonly chatCapture: unknown;
}

export interface WorkEntryRemovalTarget {
  readonly workspaceId: string;
  readonly entryId: string;
}

/** The facts of a registry row the removal decides on. */
export interface WorkEntryRemovalEntryView {
  readonly createdAt: string;
  readonly lastTouchedAt?: string;
}

/**
 * The scope's chat archive, selected once per removal. Read `wiped` only
 * after `publish` resolves.
 */
export interface WorkEntryRemovalChats<T extends WorkEntryRemovalHostTypes> {
  runWithScopeDeletionLifecycle<R>(run: () => Promise<R>): Promise<R>;
  runWithScopeDeletion(run: () => Promise<void>): Promise<void>;
  publish(run: (capture?: T['chatCapture']) => Promise<void>): Promise<void>;
  readonly wiped: boolean;
}

export interface WorkEntryQueueDeletion {
  commit(): void;
  rollback(options: { sessionsDestroyed: boolean }): void;
}

export interface WorkEntryModeWriteHold {
  commitDiscard(): Promise<void>;
  release(): void;
}

/** The members the archive and the delete share. */
export interface WorkEntryRemovalHostPort<T extends WorkEntryRemovalHostTypes> {
  /** Refuses active agent or workflow work (`LiveDelegationsError`). */
  assertCanBeRemoved(target: WorkEntryRemovalTarget): void;
  /** The scope's chat queue half; refuses an unserved scope, typed. */
  beginQueueDeletion(target: WorkEntryRemovalTarget): WorkEntryQueueDeletion;
  /** The host's E2E seams, run before the session teardown. */
  teardownCheckpoint(target: WorkEntryRemovalTarget): Promise<void>;
  destroySessions(target: WorkEntryRemovalTarget): Promise<void>;
  suspendModeWrites(
    target: WorkEntryRemovalTarget,
  ): Promise<WorkEntryModeWriteHold>;
  /** Captures and commits the archived container. */
  capture(input: {
    target: WorkEntryRemovalTarget;
    entry: T['entry'];
    retentionDays: number;
    lockAfterArchive?: boolean;
    chatCapture?: T['chatCapture'];
  }): Promise<void>;
  /** Best effort: core ignores its failure. */
  drainTelemetry(target: WorkEntryRemovalTarget): Promise<void>;
  /** Resolves to the hold's release. */
  holdDataForCleanup(target: WorkEntryRemovalTarget): Promise<() => void>;
  /** Purges the entry's persisted data; resolves to its warnings. */
  cleanupData(
    target: WorkEntryRemovalTarget,
    input: {
      chatSearchDisposition: 'container-archived' | 'delete';
      archivedChatsWiped: boolean;
    },
  ): Promise<readonly string[] | undefined>;
  /** The commit point: the registry row's removal. */
  removeRow(target: WorkEntryRemovalTarget): Promise<void>;
  /** Never throws: the host keeps its own swallow and log. */
  notifyLedger(
    target: WorkEntryRemovalTarget,
    entry: T['entry'],
    retained: boolean,
  ): void;
  endLiveShare(target: WorkEntryRemovalTarget): void;
  commitWatcherCancellation(target: WorkEntryRemovalTarget): Promise<void>;
  /** The host binds its own structural source. */
  structureChanged(): void;
  emitStandaloneRemovals(): Promise<void>;
  archivedChanged(workspaceId: string): void;
}

/** The automatic archive's members. */
export interface WorkEntryArchiveHostPort<
  T extends WorkEntryRemovalHostTypes,
> extends WorkEntryRemovalHostPort<T> {
  /** `PrimaryChatProtectedError('archive')`. */
  primaryProtected(): Promise<Error>;
  legacySlotProtected(): Error;
  unknownEntry(entryId: string): Error;
  /** `WorkspaceTargetAutoArchiveExcludedError` with the identity message. */
  identityChanged(): Error;
  /** `WorkspaceTargetAutoArchiveExcludedError` with the eligibility message. */
  eligibilityChanged(): Error;
  /** A pure read: nothing is written before the first admission. */
  readEntry(target: WorkEntryRemovalTarget): Promise<
    | {
        handle: T['entry'];
        view: WorkEntryRemovalEntryView;
      }
    | undefined
  >;
  retentionDays(workspaceId: string): Promise<number>;
  /** Best effort per session; core ignores its failure. */
  markTeardownCause(target: WorkEntryRemovalTarget): void;
  releaseWatcherFence(target: WorkEntryRemovalTarget): Promise<void>;
}
