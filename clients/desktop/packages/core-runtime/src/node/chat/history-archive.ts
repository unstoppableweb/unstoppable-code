import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const STANDALONE_HISTORY_SUMMARY_UNAVAILABLE = 'Summary not available.';

function assertPathSegment(value: string, label: string): void {
  if (
    value.length === 0 ||
    value === '.' ||
    value === '..' ||
    /[\\/\0]/.test(value)
  )
    throw new Error(`Invalid standalone history ${label}`);
}

export function standaloneHistorySummaryFilePath(
  workspacesRoot: string,
  workspaceId: string,
  chatId: string,
): string {
  assertPathSegment(workspaceId, 'workspace id');
  assertPathSegment(chatId, 'chat id');
  return join(
    workspacesRoot,
    workspaceId,
    'chat-history',
    chatId,
    'summary.md',
  );
}

export async function readStandaloneHistorySummary(
  workspacesRoot: string,
  workspaceId: string,
  chatId: string,
): Promise<string> {
  try {
    return await readFile(
      standaloneHistorySummaryFilePath(workspacesRoot, workspaceId, chatId),
      'utf8',
    );
  } catch {
    return STANDALONE_HISTORY_SUMMARY_UNAVAILABLE;
  }
}

export interface StandaloneHistoryArchiveTab {
  readonly description?: string;
}

export interface StandaloneHistoryArchiveSnapshot<
  Tab extends StandaloneHistoryArchiveTab,
> {
  version: 1;
  projectId: string;
  chatId: string;
  archivedAt: string;
  tab: Tab;
}

export interface StandaloneHistoryUnifiedArchive<
  Tab extends StandaloneHistoryArchiveTab,
> {
  archivedAt: string;
  tab: Tab;
}

export interface StandaloneHistoryArchiveStoragePort<
  Tab extends StandaloneHistoryArchiveTab,
> {
  workspaceId(projectId: string): string;
  archiveWorktreeId(projectId: string): string;
  openSnapshot(
    projectId: string,
    chatId: string,
  ): Promise<StandaloneHistoryArchiveSnapshot<Tab> | null>;
  readUnifiedArchive(
    workspaceId: string,
    worktreeId: string,
    chatId: string,
  ): Promise<StandaloneHistoryUnifiedArchive<Tab> | null>;
  readSummary(projectId: string, chatId: string): Promise<string>;
}

export interface StandaloneHistoryArchiveRequest {
  projectId: string;
  chatId: string;
}

export interface StandaloneHistoryArchiveReadResult<
  Tab extends StandaloneHistoryArchiveTab,
> {
  snapshot: StandaloneHistoryArchiveSnapshot<Tab> | null;
  transcriptScope: {
    projectId: string;
    worktreeId: string;
    chatId: string;
    standaloneHistory?: true;
  };
  summary: string;
  legacySummaryOnly: boolean;
}

export async function readStandaloneHistoryArchive<
  Tab extends StandaloneHistoryArchiveTab,
>(
  request: StandaloneHistoryArchiveRequest,
  storage: StandaloneHistoryArchiveStoragePort<Tab>,
): Promise<StandaloneHistoryArchiveReadResult<Tab>> {
  const { projectId, chatId } = request;
  const workspaceId = storage.workspaceId(projectId);
  const worktreeId = storage.archiveWorktreeId(projectId);
  const snapshot = await storage.openSnapshot(projectId, chatId);
  if (snapshot) {
    return {
      snapshot,
      transcriptScope: {
        projectId,
        worktreeId,
        chatId,
        standaloneHistory: true,
      },
      summary: await storage.readSummary(projectId, chatId),
      legacySummaryOnly: false,
    };
  }
  const entry = await storage.readUnifiedArchive(
    workspaceId,
    worktreeId,
    chatId,
  );
  return {
    transcriptScope: { projectId: workspaceId, worktreeId, chatId },
    snapshot: entry
      ? {
          version: 1,
          projectId,
          chatId,
          archivedAt: entry.archivedAt,
          tab: entry.tab,
        }
      : null,
    summary:
      entry?.tab.description ?? (await storage.readSummary(projectId, chatId)),
    legacySummaryOnly: entry === null,
  };
}
