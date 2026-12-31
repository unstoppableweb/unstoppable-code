import {
  MEMORY_SYNC_LIMITS,
  type MemoryDocumentChange,
  type MemoryUsageAggregate,
} from '@canopy/protocol/memory-sync';
import type { MemoryConsolidationResult } from '@canopy/memory-consolidation/run';
import type { MemoryConsolidationMeasurement } from '@canopy/protocol/local-memory/metrics';

export interface LocalMemoryNoteOrigin {
  projectId?: string;
  organizationId?: string;
}

export type LocalMemoryNoteChange =
  | { kind: 'put'; fileKey: string; content: string }
  | {
      kind: 'replace';
      fileKey: string;
      previousContent: string;
      content: string;
    }
  | { kind: 'tombstone'; fileKey: string; content: string };

export class LocalMemoryReplicaUnavailableError extends Error {
  constructor() {
    super('Memory changed since you opened it. Refresh and try again.');
    this.name = 'LocalMemoryReplicaUnavailableError';
  }
}

export type LocalMemoryNoteUnsyncableReason = 'too_large' | 'empty' | 'invalid';

const UNSYNCABLE_NOTE_MESSAGES: Record<
  LocalMemoryNoteUnsyncableReason,
  string
> = {
  too_large: `This note is too large to sync. Shorten it to ${MEMORY_SYNC_LIMITS.noteBodyMaxBytes / 1024} KiB or less and try again.`,
  empty: "This note can't sync without any text. Add text, or delete the note.",
  invalid: "This note can't sync as edited. Change it and try again.",
};

export class LocalMemoryNoteUnsyncableError extends Error {
  constructor(readonly reason: LocalMemoryNoteUnsyncableReason) {
    super(UNSYNCABLE_NOTE_MESSAGES[reason]);
    this.name = 'LocalMemoryNoteUnsyncableError';
  }
}

export type LocalMemorySyncedCommitOutcome =
  | 'committed'
  | 'changed'
  | 'lost'
  | 'refused';

export interface LocalMemorySyncedNote {
  noteId: string;
  contentHash: string | null;
}

export interface LocalMemorySyncedConsolidation {
  consumable: ReadonlyMap<string, LocalMemorySyncedNote>;
  listConsumable(): Promise<ReadonlyMap<string, LocalMemorySyncedNote>>;
  usage: MemoryUsageAggregate;
  shouldContinue(): boolean;
  commit(request: {
    consolidation: MemoryConsolidationMeasurement;
    changes: MemoryDocumentChange[];
    consumedNoteIds: string[];
    prunedTopicPaths: string[];
    model: { modelId: string; thinkingLevel?: string } | null;
    inputHash: string | null;
    inputsCurrent: () => Promise<boolean>;
  }): Promise<LocalMemorySyncedCommitOutcome>;
}

export interface LocalMemoryReplicaHooks {
  noteFields(scopeDir: string): Readonly<Record<string, string>> | null;
  replicaAccountId(scopeDir: string): string | null;
  queueNoteChange(
    scopeDir: string,
    change: LocalMemoryNoteChange,
  ): Promise<void>;
  settleNoteChanges(scopeDir: string): Promise<void>;
  dropNoteChange(scopeDir: string, noteId: string): Promise<void>;
  noteChanged(scopeDir: string): void;
  usageRecorded(
    scopeDir: string,
    counts: ReadonlyMap<string, number>,
    usedAt: string,
  ): void;
  recordUsageDeltas?(
    scopeDir: string,
    counts: ReadonlyMap<string, number>,
    usedAt: string,
    shouldContinue: () => boolean | Promise<boolean>,
  ): Promise<boolean>;
  runSyncedConsolidation(
    scopeDir: string,
    reason: 'scheduled' | 'manual',
    run: (
      consolidation: LocalMemorySyncedConsolidation,
    ) => Promise<MemoryConsolidationResult>,
    signal?: AbortSignal,
  ): Promise<MemoryConsolidationResult>;
}
