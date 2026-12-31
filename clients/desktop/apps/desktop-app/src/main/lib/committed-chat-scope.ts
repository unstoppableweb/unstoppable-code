import './chat-storage-host-ports';
import {
  readCommittedChatIndexes,
  readCommittedChatIndexMetadata,
  type CommittedChatIndexIdentity,
  type CommittedChatIndexMetadata,
} from '@canopy/core-runtime/node/chat/storage/chat-storage-read';
import {
  readChatTurnLaunchAttemptLedger,
  type ChatTurnLaunchAttemptRecord,
} from '@canopy/core-runtime/node/chat/storage/chat-turn-launch-attempts';
import type {
  ChatRuntimeState,
  ChatTabsFile,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import {
  resolveChatArchivesFilePath,
  resolveChatJournalFilePath,
  resolveChatTabsFilePath,
} from './resolve-worktree';

export interface CommittedChatScope {
  readonly revision: number;
  readonly tabsFile: ChatTabsFile;
  readonly runtimeByChatId: Readonly<Record<string, ChatRuntimeState>>;
}

export async function readCommittedChatScope(scope: {
  readonly projectId: string;
  readonly worktreeId: string;
}): Promise<CommittedChatScope | null> {
  const indexes = await readCommittedChatIndexes(legacyPaths(scope));
  return indexes ? committedScope(indexes.live) : null;
}

export interface CommittedChatMetadata extends CommittedChatScope {
  readonly transcriptsBehind: ReadonlySet<string>;
}

export async function readCommittedChatMetadata(scope: {
  readonly projectId: string;
  readonly worktreeId: string;
}): Promise<CommittedChatMetadata | null> {
  const metadata = await readCommittedChatIndexMetadata(legacyPaths(scope));
  return metadata ? committedMetadata(metadata) : null;
}

function committedMetadata(
  metadata: CommittedChatIndexMetadata,
): CommittedChatMetadata {
  return {
    ...committedScope(metadata.live),
    transcriptsBehind: metadata.transcriptsBehind,
  };
}

export async function readCommittedChatStatus(
  scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  },
  readIndexes: ReadChatIndexes = readIndexesOf,
): Promise<CommittedChatScope | null> {
  const metadata = await readIndexes(scope);
  const state = metadata && committedMetadata(metadata);
  return state?.tabsFile.tabs.some(
    ({ id, unread }) => unread === true && state.transcriptsBehind.has(id),
  )
    ? readCommittedChatScope(scope)
    : state;
}

export type ReadChatIndexes = (scope: {
  readonly projectId: string;
  readonly worktreeId: string;
}) => Promise<CommittedChatIndexMetadata | null>;

const readIndexesOf: ReadChatIndexes = (scope) =>
  readCommittedChatIndexMetadata(legacyPaths(scope));

export function legacyPaths({
  projectId,
  worktreeId,
}: {
  readonly projectId: string;
  readonly worktreeId: string;
}): { tabs: string; archives: string; journal: string } {
  return {
    tabs: resolveChatTabsFilePath(projectId, worktreeId),
    archives: resolveChatArchivesFilePath(projectId, worktreeId),
    journal: resolveChatJournalFilePath(projectId, worktreeId),
  };
}

function committedScope(
  live: NonNullable<
    Awaited<ReturnType<typeof readCommittedChatIndexes>>
  >['live'],
): CommittedChatScope {
  const { runtimeByChatId, tabs, ...fields } = live;
  return {
    revision: fields.revision,
    tabsFile: {
      ...fields,
      version: 1,
      tabs: tabs.map((tab) => ({ ...tab, messages: [] })),
    },
    runtimeByChatId,
  };
}

export interface CommittedChatTurns extends CommittedChatScope {
  readonly archivedTabs: readonly PersistedChatTab[];
  readonly launchAttempts: readonly ChatTurnLaunchAttemptRecord[];
  readonly attemptsDropped: boolean;
  readonly identity?: CommittedChatIndexIdentity;
}

export async function readCommittedChatTurns(
  scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  },
  readIndexes: ReadChatIndexes = readIndexesOf,
): Promise<CommittedChatTurns | null> {
  const metadata = await readIndexes(scope);
  if (!metadata) return null;
  const { live, archive, recovery } = metadata;
  const stored = recovery.turnLaunchAttempts;
  const ledger =
    stored === undefined ? null : readChatTurnLaunchAttemptLedger(stored);
  if (ledger === undefined)
    throw new Error('The chat turn launch attempts are unreadable');
  return {
    ...committedScope(live),
    archivedTabs: archive.archived.map(({ tab }) => ({ ...tab, messages: [] })),
    launchAttempts: ledger?.records ?? [],
    attemptsDropped: (ledger?.floor ?? 0) > 0,
    ...(metadata.identity ? { identity: metadata.identity } : {}),
  };
}
