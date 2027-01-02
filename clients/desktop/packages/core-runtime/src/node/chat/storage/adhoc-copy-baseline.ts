import { createHash } from 'node:crypto';
import type {
  ChatTabsFile,
  PersistedChatTab,
} from '@canopy/agent-transcript/chat-state/types';
import type { TranscriptStreamDescriptor } from '@canopy/protocol/canopy-core';
import { stableStringify } from '@canopy/protocol/plans';
import type { ChatDelegationLogs, DelegationRun } from './chat-delegation-log';

export type CopySource = NonNullable<
  PersistedChatTab['adhocMigrationSource']
> & {
  tabSha256?: string;
  sourceVersion?: string;
  streamVersion?: string;
};
type CopyTab = Omit<PersistedChatTab, 'messages' | 'adhocMigrationSource'> & {
  messages?: PersistedChatTab['messages'];
  adhocMigrationSource?: CopySource;
};

export async function adhocStreamVersion(
  streams: readonly TranscriptStreamDescriptor[],
  legacyRuns: ReadonlyMap<string, DelegationRun>,
  logs: ChatDelegationLogs,
  chatId: string,
  missing?: DelegationRun[],
): Promise<string | undefined> {
  if (!streams.length && !legacyRuns.size) return undefined;
  const versions = streams.map(
    ({ target, streamRevision, status, cardState }) =>
      stableStringify([
        target.delegationId,
        target.runGeneration,
        streamRevision,
        status,
        cardState,
      ]),
  );
  for (const [key, run] of legacyRuns) {
    const items = await logs.read(chatId, run, { forMigration: true });
    if (!items.length) {
      missing?.push(run);
      versions.push(stableStringify(['chat-log-v1', key, null]));
      continue;
    }
    const digest = createHash('sha256')
      .update(stableStringify(items))
      .digest('hex');
    versions.push(stableStringify(['chat-log-v1', key, digest]));
  }
  return createHash('sha256')
    .update(JSON.stringify(versions.sort()))
    .digest('hex');
}

function copyHash(tab: CopyTab): string {
  return createHash('sha256')
    .update(
      stableStringify({
        ...tab,
        copiedFrom: undefined,
        adhocMigrationSource: {
          ...tab.adhocMigrationSource,
          tabSha256: undefined,
        },
        unread: undefined,
        unreadMarkedManually: undefined,
        attentionDismissedAt: undefined,
        markerRevision: undefined,
        messages: tab.transcript ? undefined : tab.messages,
        transcriptLoaded: undefined,
        transcriptWindow: undefined,
      }),
    )
    .digest('hex');
}

export function markAdhocCopy(tab: CopyTab, copyingTranscript: boolean): void {
  if (!tab.adhocMigrationSource || tab.kind === 'file') return;
  tab.adhocMigrationSource = {
    ...tab.adhocMigrationSource,
    tabSha256: copyingTranscript ? 'pending' : copyHash(tab),
  };
}

export function finalizeAdhocCopy(tab: CopyTab): void {
  if (tab.adhocMigrationSource?.tabSha256 !== 'pending') return;
  tab.adhocMigrationSource = {
    ...tab.adhocMigrationSource,
    tabSha256: copyHash(tab),
  };
}

export function isUnchangedAdhocCopy(
  tab: CopyTab,
  file: ChatTabsFile,
  protectedCopies?: ReadonlySet<string>,
): boolean {
  const baseline = tab.adhocMigrationSource?.tabSha256;
  return (
    !!baseline &&
    !protectedCopies?.has(tab.id) &&
    (tab.transcript
      ? !!tab.transcript.committedDigest && !tab.transcript.hasActiveSidecar
      : Array.isArray(tab.messages)) &&
    !file.pendingQuestions?.some(({ chatId }) => chatId === tab.id) &&
    !file.pendingApprovals?.some(({ chatId }) => chatId === tab.id) &&
    copyHash(tab) === baseline
  );
}
