import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/*
 * CAN-9199 S37: the standalone (cowork) chat-history archive read, shared by
 * the desktop `standalone-chat:read-archive` channel and, once the
 * `chat_history_legacy` ownership row lands, `core.chat.history.archive.get`.
 *
 * Only the plain reads live here. Opening a legacy snapshot migrates it into
 * chat_storage_v2 (`store.migrate()`), and the unified fallback admits the
 * scope through the chat state repository. Both are writes, so they stay
 * behind {@link StandaloneHistoryArchiveStoragePort}, which the host injects.
 * Electron main injects its in-process storage today. Nothing serves this
 * from the daemon until the L3 agent-host flip, the store.migrate ruling and
 * the chat_history_legacy row land.
 */

/** The summary text a reader gets when an archive has no readable summary. */
export const STANDALONE_HISTORY_SUMMARY_UNAVAILABLE = 'Summary not available.';

/** One id segment of a chat-history path: no separators, never `.`/`..`. */
function assertPathSegment(value: string, label: string): void {
  if (
    value.length === 0 ||
    value === '.' ||
    value === '..' ||
    /[\\/\0]/.test(value)
  )
    throw new Error(`Invalid standalone history ${label}`);
}

/**
 * `{workspacesRoot}/{workspaceId}/chat-history/{chatId}/summary.md`, the
 * layout desktop `getWorkspaceChatHistorySummaryFilePath` writes.
 */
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

/**
 * An archived chat's summary. A missing or unreadable summary, or an id that
 * is not one path segment (nothing is read then), reads as
 * {@link STANDALONE_HISTORY_SUMMARY_UNAVAILABLE}, as it always has.
 */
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

/** The archived tab fields this read itself looks at. */
export interface StandaloneHistoryArchiveTab {
  readonly description?: string;
}

/** A legacy standalone archive snapshot (`conversation.json`, version 1). */
export interface StandaloneHistoryArchiveSnapshot<
  Tab extends StandaloneHistoryArchiveTab,
> {
  version: 1;
  projectId: string;
  chatId: string;
  archivedAt: string;
  tab: Tab;
}

/** An archive entry of the unified cowork chat scope. */
export interface StandaloneHistoryUnifiedArchive<
  Tab extends StandaloneHistoryArchiveTab,
> {
  archivedAt: string;
  tab: Tab;
}

/**
 * The storage this read needs from its host. Both reads may write (the
 * legacy snapshot migrates, the unified scope is admitted), so the host
 * decides which process does them.
 */
export interface StandaloneHistoryArchiveStoragePort<
  Tab extends StandaloneHistoryArchiveTab,
> {
  /** The cowork workspace a legacy standalone project id now lives in. */
  workspaceId(projectId: string): string;
  /** The worktree scope that holds the project's pre-entry archives. */
  archiveWorktreeId(projectId: string): string;
  /** The chat's legacy snapshot page, or null when there is none. */
  openSnapshot(
    projectId: string,
    chatId: string,
  ): Promise<StandaloneHistoryArchiveSnapshot<Tab> | null>;
  /** The chat's entry in the unified archive scope, or null. */
  readUnifiedArchive(
    workspaceId: string,
    worktreeId: string,
    chatId: string,
  ): Promise<StandaloneHistoryUnifiedArchive<Tab> | null>;
  /**
   * The chat's summary text for a legacy standalone project id (see
   * {@link readStandaloneHistorySummary}).
   */
  readSummary(projectId: string, chatId: string): Promise<string>;
}

export interface StandaloneHistoryArchiveRequest {
  projectId: string;
  chatId: string;
}

/** Mirrors desktop `StandaloneArchiveReadResponse`. */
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

/**
 * One standalone archive: the legacy snapshot when it exists, else the
 * unified cowork archive entry, else the summary alone.
 */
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
