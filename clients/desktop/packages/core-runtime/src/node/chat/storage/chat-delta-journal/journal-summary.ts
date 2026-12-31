import { dirname, join } from 'node:path';
import {
  chatManifestRecord,
  chatScopeSealingForDirectory,
  readChatScopeRecordText,
} from '../chat-scope-file-codec';
import {
  assertNoNewerChatStorageManifest,
  journalFileFor,
  type DeltaJournalTornTail,
} from './format';
import { readDeltaJournal } from './replay';

export function scopeManifestPath(scope: {
  directory: string;
  scopeId: string;
}): string {
  return join(
    dirname(dirname(scope.directory)),
    'chat-storage-manifests',
    `${scope.scopeId}.json`,
  );
}

export interface DeltaJournalSummary {
  journalBytes: number;
  validEnd: number;
  recordCount: number;
  tornTail?: DeltaJournalTornTail;
}

export async function summarizeDeltaJournal(scope: {
  directory: string;
  scopeId: string;
  maxManifestVersion?: 3 | 4;
}): Promise<DeltaJournalSummary> {
  const manifest: unknown = JSON.parse(
    await readChatScopeRecordText(
      chatManifestRecord(
        chatScopeSealingForDirectory(scope.directory, scope.scopeId),
      ),
      scopeManifestPath(scope),
    ),
  );
  assertNoNewerChatStorageManifest(
    manifest,
    scope.scopeId,
    scope.maxManifestVersion ?? 4,
  );
  const journal = await readDeltaJournal(
    scope.directory,
    scope.scopeId,
    journalFileFor(manifest) ? manifest : undefined,
  );
  return {
    journalBytes: journal.fileBytes,
    validEnd: journal.validEnd,
    recordCount: journal.records.length,
    ...(journal.tornTail ? { tornTail: journal.tornTail } : {}),
  };
}
