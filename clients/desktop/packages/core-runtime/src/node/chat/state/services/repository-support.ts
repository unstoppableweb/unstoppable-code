import type { ChatStateV2BackendOptions } from './chat-state-v2-backend';
import type {
  ChatScopeKey,
  ChatStateStorageDiagnostic,
} from './chat-state-contracts';
import type { DeltaJournalDiagnostic } from '../../storage/chat-delta-journal/writer';

export interface DeltaJournalRepositorySettings {
  deltaJournalCheckpointBytes?: number;
  deltaJournalIncrementalStreamMetadata?: boolean;
  deltaJournalLargeRecordBytes?: number;
  deltaJournalPromotionRetryMs?: number;
  deltaJournalPromotionRetryLimit?: number;
}

export function deltaJournalBackendOptions(
  settings: DeltaJournalRepositorySettings,
  onDiagnostic: (diagnostic: DeltaJournalDiagnostic) => void,
): NonNullable<ChatStateV2BackendOptions['deltaJournal']> {
  return {
    onDiagnostic,
    ...(settings.deltaJournalCheckpointBytes !== undefined
      ? { checkpointJournalBytes: settings.deltaJournalCheckpointBytes }
      : {}),
    ...(settings.deltaJournalLargeRecordBytes !== undefined
      ? { largeRecordBytes: settings.deltaJournalLargeRecordBytes }
      : {}),
    ...(settings.deltaJournalIncrementalStreamMetadata
      ? { incrementalStreamMetadata: true }
      : {}),
    promotionRetry: {
      delayMs: settings.deltaJournalPromotionRetryMs,
      limit: settings.deltaJournalPromotionRetryLimit,
    },
  };
}

export function deltaJournalLifecycleDiagnostic(
  scope: ChatScopeKey,
  kind: ChatStateStorageDiagnostic['kind'],
): ChatStateStorageDiagnostic {
  return {
    kind,
    occurredAt: new Date().toISOString(),
    storageAuthority: 'v2',
    ...scope,
    journalBytes: 0,
  };
}

export function deltaJournalWriterDiagnostic(
  scope: ChatScopeKey,
  diagnostic: DeltaJournalDiagnostic,
): ChatStateStorageDiagnostic {
  const common = {
    occurredAt: new Date().toISOString(),
    storageAuthority: 'v2' as const,
    ...scope,
  };
  if (diagnostic.kind === 'delta_journal_conflicting_echo_quarantined')
    return {
      ...common,
      kind: diagnostic.kind,
      journalBytes: 0,
      recordCount: diagnostic.rowCount,
      journalQuarantineFile: diagnostic.journalQuarantineFile,
    };
  return { ...common, ...diagnostic };
}
