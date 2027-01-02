export interface WorkEntryRemovalHostTypes {
  readonly entry: unknown;
  readonly chatCapture: unknown;
}

export interface WorkEntryRemovalTarget {
  readonly workspaceId: string;
  readonly entryId: string;
}

export interface WorkEntryRemovalEntryView {
  readonly createdAt: string;
  readonly lastTouchedAt?: string;
}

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

export interface WorkEntryRemovalHostPort<T extends WorkEntryRemovalHostTypes> {
  assertCanBeRemoved(target: WorkEntryRemovalTarget): void;
  beginQueueDeletion(target: WorkEntryRemovalTarget): WorkEntryQueueDeletion;
  teardownCheckpoint(target: WorkEntryRemovalTarget): Promise<void>;
  destroySessions(target: WorkEntryRemovalTarget): Promise<void>;
  suspendModeWrites(
    target: WorkEntryRemovalTarget,
  ): Promise<WorkEntryModeWriteHold>;
  capture(input: {
    target: WorkEntryRemovalTarget;
    entry: T['entry'];
    retentionDays: number;
    lockAfterArchive?: boolean;
    chatCapture?: T['chatCapture'];
  }): Promise<void>;
  drainTelemetry(target: WorkEntryRemovalTarget): Promise<void>;
  holdDataForCleanup(target: WorkEntryRemovalTarget): Promise<() => void>;
  cleanupData(
    target: WorkEntryRemovalTarget,
    input: {
      chatSearchDisposition: 'container-archived' | 'delete';
      archivedChatsWiped: boolean;
    },
  ): Promise<readonly string[] | undefined>;
  removeRow(target: WorkEntryRemovalTarget): Promise<void>;
  notifyLedger(
    target: WorkEntryRemovalTarget,
    entry: T['entry'],
    retained: boolean,
  ): void;
  endLiveShare(target: WorkEntryRemovalTarget): void;
  commitWatcherCancellation(target: WorkEntryRemovalTarget): Promise<void>;
  structureChanged(): void;
  emitStandaloneRemovals(): Promise<void>;
  archivedChanged(workspaceId: string): void;
}

export interface WorkEntryArchiveHostPort<
  T extends WorkEntryRemovalHostTypes,
> extends WorkEntryRemovalHostPort<T> {
  primaryProtected(): Promise<Error>;
  legacySlotProtected(): Error;
  unknownEntry(entryId: string): Error;
  identityChanged(): Error;
  eligibilityChanged(): Error;
  readEntry(target: WorkEntryRemovalTarget): Promise<
    | {
        handle: T['entry'];
        view: WorkEntryRemovalEntryView;
      }
    | undefined
  >;
  retentionDays(workspaceId: string): Promise<number>;
  markTeardownCause(target: WorkEntryRemovalTarget): void;
  releaseWatcherFence(target: WorkEntryRemovalTarget): Promise<void>;
}
