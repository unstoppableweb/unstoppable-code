import { execFile, spawn } from 'node:child_process';
import type { Dirent } from 'node:fs';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { extname, isAbsolute, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  CanopyOperationError,
  type CanopyDispatcherHandlerMap,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  archiveChangesFingerprint,
  archiveGitEnv,
  validWorkspaceId,
  type CoreArchiveHost,
} from '@canopy/core-runtime/node/archive/core-archive-list';
import {
  createDaemonArchiveWorkspaceNames,
  type CoreArchiveChatGetHandler,
  type CoreArchiveChatReadHandlers,
} from '@canopy/core-runtime/node/archive/daemon-archive-reads';
import {
  readCommittedChatCountsOfDirectory,
  readCommittedChatStateOfDirectory,
} from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  githubRepositoryOfRemote,
  recordedWorkspaceType,
} from '@canopy/core-runtime/node/github/daemon-pull-request-host';
import { readCommittedChatIndexes } from '@canopy/core-runtime/node/chat/storage/chat-storage-read';
import { normalizeCoreWorkspaceActivitySectionOrder } from '@canopy/core-runtime/node/workspace/core-workspace-projection';
import { isGitHubBrokerError } from '@canopy/core-runtime/node/github/broker/errors';
import type { PrStatusData } from '@canopy/core-runtime/node/github/pr-tracking-model';
import type { PrTrackingReader } from '@canopy/core-runtime/node/github/pr-tracking-snapshot';
import { isValidId, validateId } from '@canopy/core-runtime/node/identifiers';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { createW5RecordImageReaders } from '@canopy/core-runtime/node/w5/record-image-repositories';
import { CORE_ARCHIVE_PULL_REQUEST_QUERY_DEFINITIONS } from '@canopy/protocol/canopy-core';
import { CHAT_UNIT_LABEL, chatDisplayLabel } from '@canopy/protocol';
import { COWORK_HOME_WORKTREE_ID } from '@canopy/protocol/chat-targets';
import { SINGLE_REPO_USAGE_REPO_ID } from '@canopy/protocol/github-pr-state';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import {
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import { archivedChatPage } from '@canopy/desktop-shared/lib/chat-history-serialization';
import { isArchivedContainerExpired } from '@canopy/desktop-shared/lib/archive-retention';
import { toArchivedContainerSummary } from '@canopy/desktop-shared/lib/archived-container-contracts';
import {
  assertArchivedGitStateManifestIdentity,
  listArchivedContainerManifestsIn,
  readArchivedContainerManifestFile,
} from '@canopy/desktop-shared/node/archive/archived-container-manifest-reader';
import {
  ArchiveChatSummariesListResultSchema,
  type ArchiveChangedFile,
  type ArchiveChatSummaryEntry,
  type ArchiveWorkEntryListResult,
} from '@canopy/protocol/canopy-core';
import { portableDaemonArchivedTab } from './chat-host-transcript-projection';

const APPEND_INTENT_FILENAME = '.append-intent.json';

// Keep the daemon archive reader and writer on one disk contract.
export { isArchivedContainerManifest } from '@canopy/desktop-shared/node/archive/archived-container-manifest-reader';

function parseAppendIntent(value: unknown):
  | {
      readonly createdAt: string;
      readonly projectMcpServers?: readonly {
        readonly serverId: string;
        readonly configId: string;
        readonly connectionId?: string;
      }[];
    }
  | undefined {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    typeof value.createdAt !== 'string' ||
    value.createdAt.length === 0
  )
    return undefined;
  const rawServers = value.projectMcpServers;
  if (rawServers === undefined) return { createdAt: value.createdAt };
  if (!Array.isArray(rawServers)) return undefined;
  const projectMcpServers: {
    serverId: string;
    configId: string;
    connectionId?: string;
  }[] = [];
  for (const item of rawServers) {
    if (
      !isRecord(item) ||
      typeof item.serverId !== 'string' ||
      item.serverId.length === 0 ||
      typeof item.configId !== 'string' ||
      item.configId.length === 0 ||
      (item.connectionId !== undefined &&
        (typeof item.connectionId !== 'string' ||
          item.connectionId.length === 0))
    )
      return undefined;
    projectMcpServers.push({
      serverId: item.serverId,
      configId: item.configId,
      ...(item.connectionId !== undefined
        ? { connectionId: item.connectionId }
        : {}),
    });
  }
  return { createdAt: value.createdAt, projectMcpServers };
}

async function listReconciledArchiveManifests(
  dataRoot: string,
  workspaceId: string,
  ownership: readonly StorageOwnershipRow[],
): Promise<Awaited<ReturnType<typeof listArchivedContainerManifestsIn>>> {
  const archiveRoot = (projectId: string): string => {
    validateId(projectId, 'workspaceId');
    return join(dataRoot, 'workspaces', projectId, 'archived-containers');
  };
  const containerDir = (projectId: string, containerId: string): string => {
    validateId(containerId, 'containerId');
    return join(archiveRoot(projectId), containerId);
  };
  const manifestPath = (projectId: string, containerId: string): string =>
    join(containerDir(projectId, containerId), 'container.json');
  return listArchivedContainerManifestsIn(
    workspaceId,
    archiveRoot,
    async (projectId, containerId) => {
      const manifest = await readArchivedContainerManifestFile(
        projectId,
        containerId,
        manifestPath(projectId, containerId),
      );
      const dir = containerDir(projectId, containerId);
      const intentPath = join(dir, APPEND_INTENT_FILENAME);
      try {
        const stats = await lstat(intentPath);
        if (!stats.isFile()) return manifest;
        const intent = parseAppendIntent(
          JSON.parse(await readFile(intentPath, 'utf8')),
        );
        if (!intent || intent.createdAt !== manifest.createdAt) return manifest;
        const counts = await readCommittedChatCountsOfDirectory(
          dir,
          containerId,
          {
            tabs: join(dir, 'chats.json'),
            archives: join(dir, 'chat-archives.json'),
            journal: join(dir, 'chat-journal.jsonl'),
          },
          ownership,
        );
        if (
          !counts ||
          (counts.chatCount === manifest.chatCount &&
            counts.archivedChatCount === manifest.archivedChatCount)
        )
          return manifest;
        const sameMcp = isDeepStrictEqual(
          manifest.projectMcpServers,
          intent.projectMcpServers,
        );
        const { projectMcpServers: _dropped, ...base } = manifest;
        void _dropped;
        return {
          ...base,
          ...(sameMcp && manifest.projectMcpServers
            ? { projectMcpServers: manifest.projectMcpServers }
            : {}),
          chatCount: counts.chatCount,
          archivedChatCount: counts.archivedChatCount,
        };
      } catch {
        // Missing or unreadable intent falls back to raw container.json.
        return manifest;
      }
    },
  );
}

/**
 * The archive Electron main writes, read under the same data root with the
 * manifest reader main uses (CAN-4098). It writes nothing: an expired
 * container is left for main's retention sweep and no disk usage is measured.
 * When `.append-intent.json` remains from an interrupted retry append, counts
 * and MCP defaults are reconciled read-only against committed chat storage so
 * `core.archive.container.list` matches `core.archive.chat.summaries.list`.
 */
export function createDaemonArchiveListHost(options: {
  /** The canonical data root the daemon serves. */
  readonly dataRoot: string;
  /** The clock the expiry filter reads; `Date.now` by default. */
  readonly now?: () => number;
  /** Storage ownership rows for read-only committed count projection. */
  readonly ownership?: readonly StorageOwnershipRow[];
}): CoreArchiveHost {
  const { dataRoot } = options;
  const now = options.now ?? Date.now;
  const ownership = options.ownership ?? STORAGE_OWNERSHIP;
  return {
    async list(workspaceId) {
      const at = now();
      const manifests = await listReconciledArchiveManifests(
        dataRoot,
        workspaceId,
        ownership,
      );
      return manifests
        .filter((manifest) => !isArchivedContainerExpired(manifest, at))
        .map(toArchivedContainerSummary);
    },
    workspaceName: createDaemonArchiveWorkspaceNames(dataRoot),
  };
}

function notFound(
  code: 'core.archive.container.notFound' | 'core.archive.chat.notFound',
  message: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    message,
    code,
    retry: { kind: 'never' },
  });
}

/**
 * `core.archive.chat.get` over the archive main writes (CAN-9908), with main's
 * answers: the container must be listed (unexpired), its chat is read from
 * its live tabs or archived chats, and the page is main's. The chats are read
 * from committed v2 storage through the lease-free view: nothing is migrated,
 * leased or repaired. A legacy archive is main's to migrate; main reads one
 * in process and never routes it here, so one is refused as unavailable.
 */
export function createDaemonArchiveChatGet(
  options: ArchiveChatSource,
): CoreArchiveChatGetHandler {
  const read = committedArchiveChatReader(options);
  return async (params) => {
    const { chatId } = params;
    const { workspaceId, archiveId, state } = await read(params, {
      chatIds: [chatId],
      pageOnly: true,
    });
    return {
      workspaceId,
      archiveId,
      chatId,
      ...archivedChatPage(chatTabOf(state, chatId), params.limit),
    };
  };
}

type CommittedChatState = NonNullable<
  Awaited<ReturnType<typeof readCommittedChatStateOfDirectory>>
>;
type ChatSelection = Parameters<typeof readCommittedChatStateOfDirectory>[4];

/**
 * A listed container's committed v2 chat state, read lease-free (nothing is
 * migrated, leased or repaired); a legacy one is main's, refused unavailable.
 */
interface ArchiveChatSource {
  readonly dataRoot: string;
  readonly host: Pick<CoreArchiveHost, 'list'>;
  readonly ownership: readonly StorageOwnershipRow[];
}
type ArchiveChatReader = (
  params: { readonly workspaceId: string; readonly archiveId: string },
  selection: ChatSelection,
) => Promise<{
  workspaceId: string;
  archiveId: string;
  container: { readonly archivedAt: string };
  state: CommittedChatState;
}>;

function committedArchiveChatReader(
  options: ArchiveChatSource,
): ArchiveChatReader {
  const { dataRoot, host, ownership } = options;
  return async (params, selection) => {
    const workspaceId = validWorkspaceId(params.workspaceId);
    const { archiveId } = params;
    const container = (await host.list(workspaceId)).find(
      (entry) => entry.id === archiveId,
    );
    if (!container)
      throw notFound(
        'core.archive.container.notFound',
        `Archived container ${archiveId} was not found in project ${workspaceId}.`,
      );
    // Main's reader refuses a restored container the same way (internal).
    if (container.restoredTo)
      throw new Error('Archived chat payloads have already been restored');
    validateId(archiveId, 'containerId');
    const dir = join(
      dataRoot,
      'workspaces',
      workspaceId,
      'archived-containers',
      archiveId,
    );
    const state = await readCommittedChatStateOfDirectory(
      dir,
      archiveId,
      {
        tabs: join(dir, 'chats.json'),
        archives: join(dir, 'chat-archives.json'),
        journal: join(dir, 'chat-journal.jsonl'),
      },
      ownership,
      selection,
    );
    if (!state)
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'This archive is read by the desktop app until it migrates.',
        retry: { kind: 'never' },
      });
    return { workspaceId, archiveId, container, state };
  };
}

/** The chat as a live tab or an archived chat of the container. */
function chatTabOf(state: CommittedChatState, chatId: string): ChatTab {
  const tab =
    state.tabsFile.tabs.find((entry) => entry.id === chatId) ??
    state.archivesFile.archived.find((entry) => entry.tab.id === chatId)?.tab;
  if (!tab)
    throw notFound(
      'core.archive.chat.notFound',
      `Archived chat ${chatId} was not found.`,
    );
  return tab;
}

type ChatTab = CommittedChatState['tabsFile']['tabs'][number];
const PROVIDER =
  ArchiveChatSummariesListResultSchema.shape.chats.element.shape.providerType;

/** Main's last activity: the newest message timestamp, else the creation time. */
function lastActivityOf(tab: ChatTab): number {
  const created = Date.parse(tab.createdAt);
  const latest = Number.isFinite(created) ? Math.max(created, 0) : 0;
  if (tab.transcript)
    return Math.max(latest, tab.transcript.lastMessageAt ?? 0);
  for (let index = tab.messages.length - 1; index >= 0; index -= 1) {
    const timestamp = tab.messages[index]?.timestamp;
    if (typeof timestamp === 'number' && Number.isFinite(timestamp))
      return Math.max(latest, timestamp);
  }
  return latest;
}

function summaryOf(
  tab: ChatTab,
  entry: { archivedAt: string; turnCount: number; unread?: boolean },
): ArchiveChatSummaryEntry {
  const provider = PROVIDER.safeParse(tab.providerType);
  const providerType = provider.success ? provider.data : undefined;
  return {
    chatId: tab.id,
    title: tab.title,
    ...(tab.customTitle !== undefined ? { customTitle: tab.customTitle } : {}),
    ...(tab.description ? { description: tab.description } : {}),
    ...(providerType ? { providerType } : {}),
    ...(tab.model ? { model: tab.model } : {}),
    turnCount: entry.turnCount,
    archivedAt: entry.archivedAt,
    createdAt: tab.createdAt,
    lastActivityAt: lastActivityOf(tab),
    unread: entry.unread === true,
  };
}

/**
 * The archived container chat list and viewer tab (CAN-9912) over the same
 * committed read, with main's answers; the tab is projected to portable fields.
 */
export function createDaemonArchiveChatReads(
  options: ArchiveChatSource,
): CoreArchiveChatReadHandlers {
  const read = committedArchiveChatReader(options);
  return {
    'core.archive.chat.tab.get': async (params) => {
      const { state } = await read(params, {
        chatIds: [params.chatId],
        pageOnly: true,
      });
      const tab = portableDaemonArchivedTab(chatTabOf(state, params.chatId));
      if (!tab)
        throw new CanopyOperationError({
          kind: 'failed_precondition',
          code: 'core.archive.chat.unportable',
          message: 'This archived chat is read by the desktop app.',
          retry: { kind: 'never' },
        });
      return { tab };
    },
    'core.archive.chat.summaries.list': async (params) => {
      // Index metadata only, as main lists them: no transcript is read.
      const { container, state } = await read(params, {});
      const summaries = new Map<string, ArchiveChatSummaryEntry>(
        state.archivesFile.archived.map((entry) => [
          entry.tab.id,
          { ...summaryOf(entry.tab, entry), archived: true as const },
        ]),
      );
      for (const tab of state.tabsFile.tabs) {
        if ((tab.kind ?? 'chat') !== 'chat') continue;
        summaries.set(
          tab.id,
          summaryOf(tab, {
            archivedAt: container.archivedAt,
            // Main's count: the transcript's user messages, else the stored ones.
            turnCount:
              tab.transcript?.userMessageCount ??
              tab.messages.filter((row) => row.role === 'user').length,
            ...(tab.unread ? { unread: true } : {}),
          }),
        );
      }
      return {
        chats: Array.from(summaries.values()).sort((left, right) =>
          right.archivedAt.localeCompare(left.archivedAt),
        ),
      };
    },
    'core.archive.workEntry.list': createDaemonArchivedWorkEntryList(options),
  };
}

/** work-entries:list-archived's tunnel frame budget (main's ARCHIVED_WORK_ENTRIES_MAX_BYTES). */
export const ARCHIVED_WORK_ENTRIES_MAX_BYTES = 256 * 1024;

type WorkEntryListHandler =
  CoreArchiveChatReadHandlers['core.archive.workEntry.list'];
type ArchivedWorkEntry = ArchiveWorkEntryListResult['items'][number];

/** A legacy chat's history metadata, as main's listChats keeps it. */
interface LegacyChatRow {
  readonly id: string;
  readonly title?: string;
  readonly customTitle?: string;
  readonly description?: string;
  readonly createdAt: string;
  readonly lastMessageAt?: string;
  readonly archived?: boolean;
  readonly archivedAt?: string;
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * The cowork project's `chat-history/<chatId>/meta.json` rows, as main's
 * listChats reads them: an unreadable or malformed file is skipped. A
 * symbolic link is never followed (main has no reason to write one).
 */
async function readLegacyHistoryMetas(
  dataRoot: string,
  workspaceId: string,
): Promise<LegacyChatRow[]> {
  const historyDir = join(dataRoot, 'workspaces', workspaceId, 'chat-history');
  let entries: Dirent[];
  try {
    entries = await readdir(historyDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const rows: LegacyChatRow[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const metaPath = join(historyDir, entry.name, 'meta.json');
    try {
      if (!(await lstat(metaPath)).isFile()) continue;
      const meta: unknown = JSON.parse(await readFile(metaPath, 'utf8'));
      if (!isRecord(meta) || typeof meta.id !== 'string') continue;
      const title = optionalText(meta.title);
      const customTitle = optionalText(meta.customTitle);
      const lastMessageAt = optionalText(meta.lastMessageAt);
      const archivedAt = optionalText(meta.archivedAt);
      rows.push({
        id: meta.id,
        ...(title ? { title } : {}),
        ...(customTitle !== undefined ? { customTitle } : {}),
        ...(typeof meta.description === 'string'
          ? { description: meta.description }
          : {}),
        createdAt: typeof meta.createdAt === 'string' ? meta.createdAt : '',
        ...(lastMessageAt ? { lastMessageAt } : {}),
        ...(meta.archived === true ? { archived: true } : {}),
        ...(archivedAt ? { archivedAt } : {}),
      });
    } catch {
      // Main's listChats skips an invalid meta file the same way.
    }
  }
  return rows;
}

function legacyChatsUnread(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.archive.workEntry.legacyChats',
    message: "This project's archived chats are read by the desktop app.",
    retry: { kind: 'never' },
  });
}

/**
 * The cowork home scope's archived chats from its committed v2 indexes,
 * read lease-free as main's readChatArchiveMetadata reads them. A scope
 * still on legacy (v1) files whose archive file exists is main's to read,
 * refused as legacyChats; a v1 scope with no archive file has none.
 */
async function readHomeArchivedChats(
  dataRoot: string,
  workspaceId: string,
): Promise<LegacyChatRow[]> {
  const root = join(dataRoot, 'workspaces', workspaceId);
  const file = `${COWORK_HOME_WORKTREE_ID}.json`;
  const paths = {
    tabs: join(root, 'chats', file),
    archives: join(root, 'chat-archives', file),
    journal: join(root, 'chat-journals', `${COWORK_HOME_WORKTREE_ID}.jsonl`),
  };
  const read = await readCommittedChatIndexes(paths);
  if (!read) {
    try {
      await lstat(paths.archives);
    } catch (error) {
      if (isRecord(error) && error.code === 'ENOENT') return [];
      throw error;
    }
    throw legacyChatsUnread();
  }
  return read.archive.archived.map(({ tab, archivedAt }) => {
    // Main's metadata read drops the messages, so only a transcript dates it.
    const lastMessageAt = tab.transcript
      ? tab.transcript.lastMessageAt
      : undefined;
    return {
      id: tab.id,
      title: tab.title,
      ...(tab.customTitle !== undefined
        ? { customTitle: tab.customTitle }
        : {}),
      description: tab.description ?? tab.title,
      createdAt: tab.createdAt,
      ...(lastMessageAt !== undefined
        ? { lastMessageAt: new Date(lastMessageAt).toISOString() }
        : {}),
      archived: true,
      archivedAt,
    };
  });
}

/** Main's listChats order: newest archive, last message or creation first. */
function newestFirst(left: LegacyChatRow, right: LegacyChatRow): number {
  const a = left.archivedAt ?? left.lastMessageAt ?? left.createdAt;
  const b = right.archivedAt ?? right.lastMessageAt ?? right.createdAt;
  return new Date(b).getTime() - new Date(a).getTime();
}

/**
 * `core.archive.workEntry.list` (CAN-9912, work-entries:list-archived): a
 * cowork project's unexpired Work Entry containers and its archived legacy
 * chats, with main's answers. The project must be a cowork project in the
 * W5 index, else projectNotFound. Nothing is written, leased or migrated.
 */
export function createDaemonArchivedWorkEntryList(
  options: ArchiveChatSource,
): WorkEntryListHandler {
  const { dataRoot, host } = options;
  const index = createW5RecordImageReaders({
    root: () => join(dataRoot, 'workspaces'),
    store: { read: readNodeW5File },
  }).index(normalizeCoreWorkspaceActivitySectionOrder);
  return async (params) => {
    const workspaceId = validWorkspaceId(params.workspaceId);
    const listed = (await index.read()).entries.some(
      (entry) => entry.id === workspaceId && entry.type === 'cowork',
    );
    if (!listed)
      throw new CanopyOperationError({
        kind: 'not_found',
        code: 'core.archive.workEntry.projectNotFound',
        message: 'The cowork project is unavailable.',
        retry: { kind: 'never' },
      });
    const [containers, metas, homeArchives] = await Promise.all([
      host.list(workspaceId),
      readLegacyHistoryMetas(dataRoot, workspaceId),
      readHomeArchivedChats(dataRoot, workspaceId),
    ]);
    const items: ArchivedWorkEntry[] = [];
    for (const container of containers) {
      if (container.kind !== 'work-entry') continue;
      items.push({
        id: container.id,
        title: container.name.slice(0, 512),
        state: container.lockedAt === undefined ? 'deleted' : 'archived',
        archivedAt: container.lockedAt ?? container.archivedAt,
        expiresAt: container.expiresAt,
      });
    }
    const seen = new Set(metas.map((row) => row.id));
    const chats = [
      ...metas,
      ...homeArchives.filter((row) => !seen.has(row.id)),
    ].sort(newestFirst);
    for (const chat of chats) {
      if (chat.archived !== true) continue;
      items.push({
        id: chat.id,
        title: chatDisplayLabel({
          customTitle: chat.customTitle,
          title: chat.title,
          description: chat.description,
          fallback: `New ${CHAT_UNIT_LABEL}`,
        }).slice(0, 512),
        state: 'archived',
        archivedAt: chat.archivedAt ?? chat.lastMessageAt ?? chat.createdAt,
        legacyChat: true,
      });
    }
    const result = { items, nextOffset: null };
    if (
      Buffer.byteLength(JSON.stringify(result), 'utf8') >
      ARCHIVED_WORK_ENTRIES_MAX_BYTES
    )
      throw new CanopyOperationError({
        kind: 'resource_exhausted',
        code: 'core.archive.workEntry.tooLarge',
        message: 'The archive overview is larger than one response.',
        retry: { kind: 'never' },
      });
    return result;
  };
}

const REFRESH = 'core.archive.container.pullRequests.refresh';
const SUMMARIES = 'core.archive.container.summaries.list';
const CHANGES_LIST = 'core.archive.container.changes.list';
const CHANGE_DIFF_READ = 'core.archive.container.changeDiff.read';
type ArchiveContainerReadHandlers = CanopyDispatcherHandlerMap<
  typeof CORE_ARCHIVE_PULL_REQUEST_QUERY_DEFINITIONS
>;
type RefreshHandler = ArchiveContainerReadHandlers[typeof REFRESH];
type SummariesHandler = ArchiveContainerReadHandlers[typeof SUMMARIES];
type ChangesHandlers = Pick<
  ArchiveContainerReadHandlers,
  typeof CHANGES_LIST | typeof CHANGE_DIFF_READ
>;

const ARCHIVED_CONTAINER_CHANGES_DEFAULT_PAGE_SIZE = 250;
const ARCHIVED_CONTAINER_CHANGES_MAX_PAGE_SIZE = 500;
const ARCHIVED_CONTAINER_CHANGES_MAX_EXPLORABLE_RECORDS = 50_000;
const ARCHIVE_DIFF_TIMEOUT_MS = 60_000;
const GIT_PROBE_TIMEOUT_MS = 30_000;
const ARCHIVE_CACHE_MAX_ENTRIES = 4;
const ARCHIVE_CACHE_MAX_RECORDS = 100_000;
const MAX_FILE_CONTENT_CHARS = 500_000;
const MAX_BLOB_READ_BYTES = 16 * 1024 * 1024;
const MAX_IMAGE_DIFF_PREVIEW_BYTES = 5 * 1024 * 1024;
const MAX_IMAGE_DIFF_WIRE_BYTES = 6 * 1024 * 1024;
const BINARY_SNIFF_BYTES = 8_000;
const GIT_OBJECT_ID_RE = /^[0-9a-f]{40,64}$/;

const IMAGE_DIFF_MIME_MAP: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
};

export type ArchivedManifest = Awaited<
  ReturnType<typeof readArchivedContainerManifestFile>
>;
type ArchivedManifestV2 = Extract<ArchivedManifest, { version: 2 }>;
type ArchivedGitRepoState =
  ArchivedManifestV2['gitState']['repositories'][number];
type ArchivedChangedFileStatus = ArchiveChangedFile['status'];

interface CachedArchiveChanges {
  readonly key: string;
  readonly fingerprint: string;
  readonly files: readonly ArchiveChangedFile[];
  readonly totalCount: number;
}

interface InFlightArchiveChanges {
  readonly token: symbol;
  readonly promise: Promise<CachedArchiveChanges>;
}

interface ChangesCursor {
  readonly version: 1;
  readonly fingerprint: string;
  readonly offset: number;
}

function changesUnavailable(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.archive.changes.unavailable',
    message,
    retry: { kind: 'never' },
  });
}

function invalidCursor(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    code: 'core.archive.changes.invalidCursor',
    message: 'Invalid or stale archived changes cursor.',
    retry: { kind: 'never' },
  });
}

function invalidPath(
  message = 'Invalid archived file path.',
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    code: 'core.archive.changes.invalidPath',
    message,
    retry: { kind: 'never' },
  });
}

function fileNotFound(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    code: 'core.archive.changes.fileNotFound',
    message: 'The requested file is not part of this archived change set.',
    retry: { kind: 'never' },
  });
}

function assertSafeRelativeFilePath(filePath: string): void {
  if (
    !filePath ||
    filePath.includes('\0') ||
    isAbsolute(filePath) ||
    /^[A-Za-z]:[\\/]/.test(filePath) ||
    filePath.startsWith('\\\\')
  ) {
    throw invalidPath();
  }
  const segments = filePath.split(/[\\/]+/);
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    throw invalidPath();
  }
}

function assertValidRepoId(repoId: string): void {
  if (
    repoId !== WORKSPACE_ROOT_REPO_ID &&
    repoId !== SINGLE_REPO_USAGE_REPO_ID &&
    !isValidId(repoId)
  ) {
    throw invalidPath('Invalid archived repository id.');
  }
}

function runGitBuffer(
  gitBin: string,
  repoPath: string,
  args: readonly string[],
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<Buffer> {
  return new Promise((resolveOut, reject) => {
    execFile(
      gitBin,
      ['-c', 'core.fsmonitor=false', '--no-replace-objects', ...args],
      {
        cwd: repoPath,
        env,
        encoding: 'buffer',
        maxBuffer: MAX_BLOB_READ_BYTES,
        timeout: timeoutMs,
        signal,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) {
          reject(
            error instanceof Error
              ? error
              : new Error('Archived Git command failed.'),
          );
          return;
        }
        resolveOut(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout));
      },
    );
  });
}

async function runGitText(
  gitBin: string,
  repoPath: string,
  args: readonly string[],
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<string> {
  const buffer = await runGitBuffer(
    gitBin,
    repoPath,
    args,
    timeoutMs,
    env,
    signal,
  );
  return buffer.toString('utf8');
}

function streamGitNulTokens(args: {
  gitBin: string;
  repoPath: string;
  gitArgs: readonly string[];
  timeoutMs: number;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  onToken: (token: string) => void;
}): Promise<void> {
  return new Promise((resolveStream, reject) => {
    if (args.signal?.aborted) {
      reject(new Error('Archived Git diff was cancelled.'));
      return;
    }
    const timeoutMs = Math.max(1, args.timeoutMs);
    const child = spawn(
      args.gitBin,
      ['-c', 'core.fsmonitor=false', '--no-replace-objects', ...args.gitArgs],
      {
        cwd: args.repoPath,
        env: args.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    let settled = false;
    let remainder: Buffer = Buffer.alloc(0);
    let stderr = '';

    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      args.signal?.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolveStream();
    };

    const onAbort = (): void => {
      child.kill();
      finish(new Error('Archived Git diff was cancelled.'));
    };

    const timer = setTimeout(() => {
      child.kill();
      finish(new Error('Archived Git diff timed out.'));
    }, timeoutMs);

    args.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return;
      try {
        const combined =
          remainder.length > 0 ? Buffer.concat([remainder, chunk]) : chunk;
        let start = 0;
        let nulIndex = combined.indexOf(0, start);
        while (nulIndex !== -1) {
          args.onToken(combined.subarray(start, nulIndex).toString('utf8'));
          start = nulIndex + 1;
          nulIndex = combined.indexOf(0, start);
        }
        remainder =
          start < combined.length
            ? Buffer.from(combined.subarray(start))
            : Buffer.alloc(0);
      } catch (error) {
        child.kill();
        finish(
          error instanceof Error
            ? error
            : new Error('Archived Git diff parsing failed.'),
        );
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 4096) {
        stderr += chunk.toString('utf8');
      }
    });

    child.on('error', (error) => {
      finish(error);
    });

    child.on('close', (code) => {
      if (settled) return;
      if (code !== 0) {
        finish(
          new Error(
            stderr.trim() ||
              `Archived Git diff exited with code ${String(code)}`,
          ),
        );
        return;
      }
      try {
        if (remainder.length > 0) {
          args.onToken(remainder.toString('utf8'));
        }
        finish();
      } catch (error) {
        finish(
          error instanceof Error
            ? error
            : new Error('Archived Git diff parsing failed.'),
        );
      }
    });
  });
}

function mapDiffStatus(statusCode: string): ArchivedChangedFileStatus {
  const code = statusCode.charAt(0).toUpperCase();
  switch (code) {
    case 'A':
      return 'added';
    case 'M':
      return 'modified';
    case 'D':
      return 'deleted';
    case 'R':
      return 'renamed';
    case 'C':
      return 'copied';
    case 'U':
      return 'unmerged';
    case 'T':
      return 'type-changed';
    case '?':
      return 'untracked';
    default:
      return 'unknown';
  }
}

function parseNumstatCount(raw: string): number {
  if (raw === '-') return 0;
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
}

async function streamArchiveTreeDiff(args: {
  gitBin: string;
  repoPath: string;
  startTree: string;
  endTree: string;
  maxRecords: number;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}): Promise<{ files: ArchiveChangedFile[]; totalCount: number }> {
  const deadline = Date.now() + ARCHIVE_DIFF_TIMEOUT_MS;
  const baseArgs = [
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--find-renames',
    '--find-copies',
    '-z',
    '--end-of-options',
    `${args.startTree}^{tree}`,
    `${args.endTree}^{tree}`,
  ];
  const files: ArchiveChangedFile[] = [];
  let totalCount = 0;
  let statusCode: string | null = null;
  let previousPath: string | null = null;

  await streamGitNulTokens({
    gitBin: args.gitBin,
    repoPath: args.repoPath,
    gitArgs: [...baseArgs.slice(0, 1), '--name-status', ...baseArgs.slice(1)],
    timeoutMs: deadline - Date.now(),
    env: args.env,
    signal: args.signal,
    onToken(token) {
      if (statusCode === null) {
        if (!token) return;
        statusCode = token;
        return;
      }
      if (
        (statusCode.startsWith('R') || statusCode.startsWith('C')) &&
        previousPath === null
      ) {
        previousPath = token;
        return;
      }
      totalCount += 1;
      if (files.length < args.maxRecords) {
        files.push({
          path: token,
          status: mapDiffStatus(statusCode),
          insertions: 0,
          deletions: 0,
          ...(previousPath !== null ? { previousPath } : {}),
        });
      }
      statusCode = null;
      previousPath = null;
    },
  });
  if (statusCode !== null || previousPath !== null) {
    throw new Error('Archived Git name-status output was incomplete.');
  }

  let numstatCount = 0;
  let pendingCounts: [number, number] | null = null;
  let pendingOldPath: string | null = null;
  const applyNumstat = (
    path: string,
    oldPath: string | undefined,
    counts: [number, number],
  ): void => {
    if (numstatCount < files.length) {
      const record = files[numstatCount];
      if (!record || record.path !== path || record.previousPath !== oldPath) {
        throw new Error(
          'Archived Git diff streams returned different ordering.',
        );
      }
      files[numstatCount] = {
        ...record,
        insertions: counts[0],
        deletions: counts[1],
      };
    }
    numstatCount += 1;
  };

  await streamGitNulTokens({
    gitBin: args.gitBin,
    repoPath: args.repoPath,
    gitArgs: [...baseArgs.slice(0, 1), '--numstat', ...baseArgs.slice(1)],
    timeoutMs: deadline - Date.now(),
    env: args.env,
    signal: args.signal,
    onToken(token) {
      if (pendingCounts !== null) {
        if (pendingOldPath === null) {
          pendingOldPath = token;
          return;
        }
        applyNumstat(token, pendingOldPath, pendingCounts);
        pendingCounts = null;
        pendingOldPath = null;
        return;
      }
      if (!token) return;
      const firstTab = token.indexOf('\t');
      const secondTab = token.indexOf('\t', firstTab + 1);
      if (firstTab < 0 || secondTab < 0) {
        throw new Error('Archived Git numstat output was malformed.');
      }
      const counts: [number, number] = [
        parseNumstatCount(token.slice(0, firstTab)),
        parseNumstatCount(token.slice(firstTab + 1, secondTab)),
      ];
      const path = token.slice(secondTab + 1);
      if (path.length === 0) {
        pendingCounts = counts;
        return;
      }
      applyNumstat(path, undefined, counts);
    },
  });
  if (pendingCounts !== null || pendingOldPath !== null) {
    throw new Error('Archived Git numstat output was incomplete.');
  }
  if (numstatCount !== totalCount) {
    throw new Error(
      'Archived Git diff streams returned different record counts.',
    );
  }
  return { files, totalCount };
}

function compareChangedFiles(
  left: ArchiveChangedFile,
  right: ArchiveChangedFile,
): number {
  return (
    (left.repoName ?? '').localeCompare(right.repoName ?? '') ||
    (left.repoId ?? '').localeCompare(right.repoId ?? '') ||
    left.path.localeCompare(right.path)
  );
}

function encodeCursor(cursor: ChangesCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function decodeCursor(raw: string): ChangesCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw invalidCursor();
  }
  if (
    !isRecord(parsed) ||
    parsed.version !== 1 ||
    typeof parsed.fingerprint !== 'string' ||
    typeof parsed.offset !== 'number' ||
    !Number.isInteger(parsed.offset) ||
    parsed.offset < 0
  ) {
    throw invalidCursor();
  }
  return {
    version: 1,
    fingerprint: parsed.fingerprint,
    offset: parsed.offset,
  };
}

function truncateContent(value: string): { value: string; truncated: boolean } {
  if (value.length <= MAX_FILE_CONTENT_CHARS) {
    return { value, truncated: false };
  }
  return {
    value: value.slice(0, MAX_FILE_CONTENT_CHARS),
    truncated: true,
  };
}

function isPreviewableImagePath(filePath: string): boolean {
  return extname(filePath).toLowerCase() in IMAGE_DIFF_MIME_MAP;
}

function encodeImageDataUrl(
  filePath: string,
  buffer: Buffer | null,
): string | undefined {
  if (
    !buffer ||
    buffer.length === 0 ||
    buffer.length > MAX_IMAGE_DIFF_PREVIEW_BYTES
  ) {
    return undefined;
  }
  const mime = IMAGE_DIFF_MIME_MAP[extname(filePath).toLowerCase()];
  if (!mime) return undefined;
  return `data:${mime};base64,${buffer.toString('base64')}`;
}

function hasBinaryNul(buffer: Buffer | null): boolean {
  if (!buffer || buffer.length === 0) return false;
  const end = Math.min(buffer.length, BINARY_SNIFF_BYTES);
  return buffer.subarray(0, end).includes(0);
}

type GitBlobReadResult =
  | { readonly status: 'ok'; readonly buffer: Buffer }
  | { readonly status: 'missing' }
  | { readonly status: 'truncated' };

function isMaxBufferError(error: unknown): boolean {
  return isRecord(error) && error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
}

async function readGitBlob(
  gitBin: string,
  repoPath: string,
  commit: string,
  filePath: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<GitBlobReadResult> {
  try {
    const buffer = await runGitBuffer(
      gitBin,
      repoPath,
      ['cat-file', '-p', '--end-of-options', `${commit}:${filePath}`],
      GIT_PROBE_TIMEOUT_MS,
      env,
      signal,
    );
    return { status: 'ok', buffer };
  } catch (error) {
    if (isMaxBufferError(error)) return { status: 'truncated' };
    return { status: 'missing' };
  }
}

function awaitWithSignal<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new Error('Archived Git diff was cancelled.'));
  }
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = (): void => {
      rejectPromise(new Error('Archived Git diff was cancelled.'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolvePromise(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        rejectPromise(
          error instanceof Error
            ? error
            : new Error('Archived Git diff failed.'),
        );
      },
    );
  });
}

function createDaemonArchiveChangesHandlers(options: {
  readonly dataRoot: string;
  readonly referenceRoot: (repoPath: string) => Promise<string>;
  readonly now?: () => number;
  readonly resolveGitExecutable?: (signal: AbortSignal) => Promise<string>;
  readonly gitEnvironment?: () => NodeJS.ProcessEnv;
}): ChangesHandlers {
  const { dataRoot, referenceRoot } = options;
  const now = options.now ?? Date.now;
  const gitEnv = (): NodeJS.ProcessEnv =>
    archiveGitEnv(options.gitEnvironment?.() ?? process.env);
  const resolveValidatedGit = async (signal?: AbortSignal): Promise<string> => {
    const resolver = options.resolveGitExecutable;
    if (!resolver) {
      throw changesUnavailable(
        'Git executable is unavailable for archived changes.',
      );
    }
    const probeSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(GIT_PROBE_TIMEOUT_MS)])
      : AbortSignal.timeout(GIT_PROBE_TIMEOUT_MS);
    let candidate: string;
    try {
      candidate = (await resolver(probeSignal)).trim();
    } catch {
      throw changesUnavailable(
        'Git executable is unavailable for archived changes.',
      );
    }
    if (!candidate || !isAbsolute(candidate)) {
      throw changesUnavailable(
        'Git executable is unavailable for archived changes.',
      );
    }
    return candidate;
  };
  const archivesRoot = join(dataRoot, 'workspaces');
  const manifests = createW5RecordImageReaders({
    root: () => archivesRoot,
    store: { read: readNodeW5File },
  }).manifest();

  const cache = new Map<string, CachedArchiveChanges>();
  const inFlight = new Map<string, InFlightArchiveChanges>();

  function touchCache(entry: CachedArchiveChanges): CachedArchiveChanges {
    cache.delete(entry.key);
    cache.set(entry.key, entry);
    return entry;
  }

  function trimCache(): void {
    let totalRecords = 0;
    for (const entry of cache.values()) totalRecords += entry.files.length;
    while (
      cache.size > ARCHIVE_CACHE_MAX_ENTRIES ||
      (cache.size > 1 && totalRecords > ARCHIVE_CACHE_MAX_RECORDS)
    ) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = cache.get(oldestKey);
      cache.delete(oldestKey);
      if (oldest) totalRecords -= oldest.files.length;
    }
  }

  async function verifyPinnedRepository(
    gitBin: string,
    repoPath: string,
    repo: ArchivedGitRepoState,
    env: NodeJS.ProcessEnv,
    signal?: AbortSignal,
  ): Promise<void> {
    if (
      !GIT_OBJECT_ID_RE.test(repo.comparisonBaseCommit) ||
      !GIT_OBJECT_ID_RE.test(repo.worktreeSnapshotCommit)
    ) {
      throw changesUnavailable('Archived Git commit identifiers are invalid.');
    }
    try {
      const resolvedRef = (
        await runGitText(
          gitBin,
          repoPath,
          [
            'rev-parse',
            '--verify',
            '--end-of-options',
            `${repo.snapshotRef}^{commit}`,
          ],
          GIT_PROBE_TIMEOUT_MS,
          env,
          signal,
        )
      ).trim();
      if (resolvedRef !== repo.worktreeSnapshotCommit) {
        throw changesUnavailable(
          'Archived Git snapshot reference no longer matches the manifest.',
        );
      }
      await runGitText(
        gitBin,
        repoPath,
        [
          'rev-parse',
          '--verify',
          '--end-of-options',
          `${repo.comparisonBaseCommit}^{tree}`,
        ],
        GIT_PROBE_TIMEOUT_MS,
        env,
        signal,
      );
      await runGitText(
        gitBin,
        repoPath,
        [
          'rev-parse',
          '--verify',
          '--end-of-options',
          `${repo.worktreeSnapshotCommit}^{tree}`,
        ],
        GIT_PROBE_TIMEOUT_MS,
        env,
        signal,
      );
    } catch (error) {
      if (error instanceof CanopyOperationError) throw error;
      throw changesUnavailable(
        'Archived Git snapshot objects could not be verified.',
      );
    }
  }

  async function verifyManifestAndRepositories(
    workspaceId: string,
    archiveId: string,
    gitBin: string,
    env: NodeJS.ProcessEnv,
    signal?: AbortSignal,
  ): Promise<{
    manifest: ArchivedManifestV2;
    verifiedRepoPaths: Map<string, string>;
  }> {
    const validWs = validWorkspaceId(workspaceId);
    const missing = notFound(
      'core.archive.container.notFound',
      `Archived container ${archiveId} was not found in project ${validWs}.`,
    );
    if (!isValidId(archiveId)) throw missing;
    const manifestPath = join(
      archivesRoot,
      validWs,
      'archived-containers',
      archiveId,
      'container.json',
    );
    const manifest = await readArchivedContainerManifestFile(
      validWs,
      archiveId,
      manifestPath,
    ).catch((error: unknown) => {
      throw isRecord(error) && error.code === 'ENOENT' ? missing : error;
    });
    if (isArchivedContainerExpired(manifest, now())) throw missing;
    if (manifest.version !== 2 || manifest.kind !== 'worktree') {
      throw changesUnavailable(
        'Archived Git changes are unavailable for this container.',
      );
    }
    if (manifest.restoredTo) {
      throw changesUnavailable(
        'Archived Git changes are unavailable after a partial restore.',
      );
    }
    try {
      assertArchivedGitStateManifestIdentity({
        workspaceId: manifest.projectId,
        containerId: manifest.id,
        workspaceType: manifest.workspaceType,
        gitState: manifest.gitState,
        allowEmptyRepositories: manifest.restoreScope === 'workspace-root-only',
      });
    } catch {
      throw changesUnavailable(
        'Archived Git state failed integrity verification.',
      );
    }

    const recorded = await manifests.read(validWs).catch(() => null);
    if (!recorded || recorded.authority !== 'ok') {
      throw changesUnavailable(
        'Workspace manifest is unavailable for archived Git verification.',
      );
    }

    const verifiedRepoPaths = new Map<string, string>();
    for (const repo of manifest.gitState.repositories) {
      const configuredPath = recordedRepoPath(
        recorded.document,
        manifest.workspaceType,
        repo.repoId,
      );
      if (configuredPath === null) {
        throw changesUnavailable(
          'Archived repository is no longer recorded by this project.',
        );
      }
      const rootPath =
        repo.relativePath === '.'
          ? await referenceRoot(configuredPath)
          : configuredPath;
      if (resolve(rootPath) !== resolve(repo.referenceRepoPath)) {
        throw changesUnavailable(
          'Archived repository path no longer matches the recorded checkout.',
        );
      }
      await verifyPinnedRepository(gitBin, rootPath, repo, env, signal);
      verifiedRepoPaths.set(repo.repoId, rootPath);
    }

    return { manifest, verifiedRepoPaths };
  }

  async function getCachedChanges(
    manifest: ArchivedManifestV2,
    verifiedRepoPaths: ReadonlyMap<string, string>,
    gitBin: string,
    env: NodeJS.ProcessEnv,
    signal?: AbortSignal,
  ): Promise<CachedArchiveChanges> {
    const fingerprint = archiveChangesFingerprint(manifest.gitState);
    const key = `${manifest.projectId}:${manifest.id}:${fingerprint}`;
    const existing = cache.get(key);
    if (existing) return touchCache(existing);

    const active = inFlight.get(key);
    if (active) return awaitWithSignal(active.promise, signal);

    const token = Symbol(key);
    // Use a detached controller so one aborted caller never fails concurrent
    // callers sharing the same immutable archive generation.
    const generationController = new AbortController();
    const promise = (async (): Promise<CachedArchiveChanges> => {
      const repositories = [...manifest.gitState.repositories].sort(
        (left, right) =>
          left.repoName.localeCompare(right.repoName) ||
          left.repoId.localeCompare(right.repoId),
      );
      const files: ArchiveChangedFile[] = [];
      let totalCount = 0;
      for (const repository of repositories) {
        const repoPath = verifiedRepoPaths.get(repository.repoId);
        if (!repoPath) {
          throw changesUnavailable(
            'Archived repository could not be resolved.',
          );
        }
        const remaining = Math.max(
          0,
          ARCHIVED_CONTAINER_CHANGES_MAX_EXPLORABLE_RECORDS - files.length,
        );
        const diff = await streamArchiveTreeDiff({
          gitBin,
          repoPath,
          startTree: repository.comparisonBaseCommit,
          endTree: repository.worktreeSnapshotCommit,
          maxRecords: remaining,
          env,
          signal: generationController.signal,
        });
        totalCount += diff.totalCount;
        for (const file of diff.files) {
          files.push({
            ...file,
            repoId: repository.repoId,
            repoName: repository.repoName,
          });
        }
      }
      files.sort(compareChangedFiles);
      const entry: CachedArchiveChanges = {
        key,
        fingerprint,
        files,
        totalCount,
      };
      if (inFlight.get(key)?.token === token) {
        cache.set(key, entry);
        trimCache();
      }
      return entry;
    })().finally(() => {
      if (inFlight.get(key)?.token === token) {
        inFlight.delete(key);
      }
    });

    inFlight.set(key, { token, promise });
    return awaitWithSignal(promise, signal);
  }

  return {
    [CHANGES_LIST]: async (params, context) => {
      const limit =
        params.limit ?? ARCHIVED_CONTAINER_CHANGES_DEFAULT_PAGE_SIZE;
      if (
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > ARCHIVED_CONTAINER_CHANGES_MAX_PAGE_SIZE
      ) {
        throw new CanopyOperationError({
          kind: 'invalid_argument',
          message: 'Invalid archived changes page size.',
          retry: { kind: 'never' },
        });
      }
      const cursor = params.cursor ? decodeCursor(params.cursor) : null;
      const gitBin = await resolveValidatedGit(context.signal);
      const env = gitEnv();
      const { manifest, verifiedRepoPaths } =
        await verifyManifestAndRepositories(
          params.workspaceId,
          params.archiveId,
          gitBin,
          env,
          context.signal,
        );
      const entry = await getCachedChanges(
        manifest,
        verifiedRepoPaths,
        gitBin,
        env,
        context.signal,
      );
      let offset = 0;
      if (cursor !== null) {
        if (
          cursor.fingerprint !== entry.fingerprint ||
          cursor.offset > entry.files.length
        ) {
          throw invalidCursor();
        }
        offset = cursor.offset;
      }
      const files = entry.files.slice(offset, offset + limit);
      const nextOffset = offset + files.length;
      return {
        workspaceId: manifest.projectId,
        archiveId: manifest.id,
        files,
        totalCount: entry.totalCount,
        nextCursor:
          nextOffset < entry.files.length
            ? encodeCursor({
                version: 1,
                fingerprint: entry.fingerprint,
                offset: nextOffset,
              })
            : null,
        truncated:
          entry.totalCount > ARCHIVED_CONTAINER_CHANGES_MAX_EXPLORABLE_RECORDS,
      };
    },

    [CHANGE_DIFF_READ]: async (params, context) => {
      assertValidRepoId(params.repoId);
      assertSafeRelativeFilePath(params.filePath);
      const gitBin = await resolveValidatedGit(context.signal);
      const env = gitEnv();
      const { manifest, verifiedRepoPaths } =
        await verifyManifestAndRepositories(
          params.workspaceId,
          params.archiveId,
          gitBin,
          env,
          context.signal,
        );
      const entry = await getCachedChanges(
        manifest,
        verifiedRepoPaths,
        gitBin,
        env,
        context.signal,
      );
      const file = entry.files.find(
        (candidate) =>
          candidate.repoId === params.repoId &&
          candidate.path === params.filePath,
      );
      if (!file) throw fileNotFound();
      const repository = manifest.gitState.repositories.find(
        (candidate) => candidate.repoId === params.repoId,
      );
      const repoPath = verifiedRepoPaths.get(params.repoId);
      if (!repository || !repoPath) throw fileNotFound();

      const oldPath = file.previousPath ?? file.path;
      const newPath = file.path;
      const startTree = repository.comparisonBaseCommit;
      const endTree = repository.worktreeSnapshotCommit;

      if (isPreviewableImagePath(oldPath) || isPreviewableImagePath(newPath)) {
        const [oldRead, newRead] = await Promise.all([
          readGitBlob(
            gitBin,
            repoPath,
            startTree,
            oldPath,
            env,
            context.signal,
          ),
          readGitBlob(gitBin, repoPath, endTree, newPath, env, context.signal),
        ]);
        const oldBuf = oldRead.status === 'ok' ? oldRead.buffer : null;
        const newBuf = newRead.status === 'ok' ? newRead.buffer : null;
        const oldDataUrl = encodeImageDataUrl(oldPath, oldBuf);
        const newDataUrl = encodeImageDataUrl(newPath, newBuf);
        const wireBytes =
          (oldDataUrl ? Buffer.byteLength(oldDataUrl, 'utf8') : 0) +
          (newDataUrl ? Buffer.byteLength(newDataUrl, 'utf8') : 0);
        const imagePreview =
          wireBytes <= MAX_IMAGE_DIFF_WIRE_BYTES &&
          (oldDataUrl !== undefined || newDataUrl !== undefined)
            ? {
                ...(oldDataUrl !== undefined ? { oldDataUrl } : {}),
                ...(newDataUrl !== undefined ? { newDataUrl } : {}),
              }
            : undefined;
        return {
          workspaceId: manifest.projectId,
          archiveId: manifest.id,
          oldValue: '',
          newValue: '',
          filePath: file.path,
          source: 'combined',
          truncated:
            oldRead.status === 'truncated' || newRead.status === 'truncated',
          binary: true,
          ...(imagePreview !== undefined ? { imagePreview } : {}),
        };
      }

      const numstat = await runGitText(
        gitBin,
        repoPath,
        [
          'diff',
          '--numstat',
          '--no-ext-diff',
          '--no-textconv',
          '--end-of-options',
          startTree,
          endTree,
          '--',
          ...(oldPath === newPath ? [newPath] : [oldPath, newPath]),
        ],
        GIT_PROBE_TIMEOUT_MS,
        env,
        context.signal,
      ).catch(() => '');
      if (numstat.split('\n').some((line) => line.startsWith('-\t-\t'))) {
        return {
          workspaceId: manifest.projectId,
          archiveId: manifest.id,
          oldValue: '',
          newValue: '',
          filePath: file.path,
          source: 'combined',
          truncated: false,
          binary: true,
        };
      }

      const [oldRead, newRead] = await Promise.all([
        readGitBlob(gitBin, repoPath, startTree, oldPath, env, context.signal),
        readGitBlob(gitBin, repoPath, endTree, newPath, env, context.signal),
      ]);
      const oldBuf = oldRead.status === 'ok' ? oldRead.buffer : null;
      const newBuf = newRead.status === 'ok' ? newRead.buffer : null;
      if (hasBinaryNul(oldBuf) || hasBinaryNul(newBuf)) {
        return {
          workspaceId: manifest.projectId,
          archiveId: manifest.id,
          oldValue: '',
          newValue: '',
          filePath: file.path,
          source: 'combined',
          truncated: false,
          binary: true,
        };
      }

      const oldTrunc = truncateContent(oldBuf ? oldBuf.toString('utf8') : '');
      const newTrunc = truncateContent(newBuf ? newBuf.toString('utf8') : '');
      return {
        workspaceId: manifest.projectId,
        archiveId: manifest.id,
        oldValue: oldTrunc.value,
        newValue: newTrunc.value,
        filePath: file.path,
        source: 'combined',
        truncated:
          oldRead.status === 'truncated' ||
          newRead.status === 'truncated' ||
          oldTrunc.truncated ||
          newTrunc.truncated,
        binary: false,
      };
    },
  };
}

const CREDENTIAL = /^(?:not_authenticated|credential_reset)$/;
const text = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' ? value : null;

const noGitHub = (): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'unavailable',
    message: 'GitHub reads are unavailable in the background service.',
    retry: { kind: 'never' },
  });

/** Where the project records `repoId` now (the reader checked its folder). */
function recordedRepoPath(
  doc: Record<string, unknown>,
  type: string,
  repoId: string,
): string | null {
  if (recordedWorkspaceType(doc) !== type) return null;
  if (type === 'single-repo')
    return repoId === SINGLE_REPO_USAGE_REPO_ID ? text(doc.repoPath) : null;
  if (repoId === WORKSPACE_ROOT_REPO_ID) return text(doc.sourceRepoPath);
  const repos: unknown[] = Array.isArray(doc.repos) ? doc.repos : [];
  const member = repos.find((entry) => isRecord(entry) && entry.id === repoId);
  return isRecord(member) ? text(member.repoPath) : null;
}

/**
 * `module` with `core.archive.container.pullRequests.refresh` (CAN-9912), read
 * live by S2c's tracking reader on the daemon broker. As main: expired is not
 * found, v1 has none, a repository is read only where the project still records
 * its checkout (else null) and a failed lookup is null. No broker: unavailable.
 */
export function withDaemonArchivePullRequestRefresh(
  module: RuntimeModule,
  options: {
    readonly dataRoot: string;
    readonly readOriginUrl: (repoPath: string) => Promise<string>;
    readonly referenceRoot: (repoPath: string) => Promise<string>;
    readonly prTrackingReader: () => PrTrackingReader | undefined;
    readonly resolveGitExecutable?: (signal: AbortSignal) => Promise<string>;
    readonly gitEnvironment?: () => NodeJS.ProcessEnv;
  },
): RuntimeModule {
  const { dataRoot, readOriginUrl, referenceRoot } = options;
  const archives = join(dataRoot, 'workspaces');
  const manifests = createW5RecordImageReaders({
    root: () => archives,
    store: { read: readNodeW5File },
  }).manifest();
  const refresh: RefreshHandler = async (params, context) => {
    const workspaceId = validWorkspaceId(params.workspaceId);
    const { archiveId } = params;
    const missing = notFound(
      'core.archive.container.notFound',
      `Archived container ${archiveId} was not found in project ${workspaceId}.`,
    );
    if (!isValidId(archiveId)) throw missing;
    const dir = join(archives, workspaceId, 'archived-containers', archiveId);
    const manifest = await readArchivedContainerManifestFile(
      workspaceId,
      archiveId,
      join(dir, 'container.json'),
    ).catch((error: unknown) => {
      throw isRecord(error) && error.code === 'ENOENT' ? missing : error;
    });
    if (isArchivedContainerExpired(manifest, Date.now())) throw missing;
    const ids = { workspaceId, archiveId };
    if (manifest.version !== 2)
      return { ...ids, repos: [], fetchedAt: new Date().toISOString() };
    const reader = options.prTrackingReader();
    if (!reader) throw noGitHub();
    const recorded = await manifests.read(workspaceId).catch(() => null);
    const { signal } = context;
    const read = { priority: 'high', caller: REFRESH, signal } as const;
    const lookup = async (
      repo: (typeof manifest.gitState.repositories)[number],
      branch: string,
    ): Promise<PrStatusData | null> => {
      const type = manifest.workspaceType;
      const path =
        recorded?.authority === 'ok'
          ? recordedRepoPath(recorded.document, type, repo.repoId)
          : null;
      if (path === null) return null;
      const root = repo.relativePath === '.' ? await referenceRoot(path) : path;
      if (resolve(root) !== resolve(repo.referenceRepoPath)) return null;
      const remote = githubRepositoryOfRemote(await readOriginUrl(root));
      return remote
        ? (await reader.fetchRepoPrTrackingDataForRemote(remote, branch, read))
            .status
        : null;
    };
    const repos = await Promise.all(
      manifest.gitState.repositories.map(async (repo) => ({
        repoId: repo.repoId,
        repoName: repo.repoName,
        // A failed lookup reads as none: the renderer shows the capture.
        status: repo.branchName
          ? await lookup(repo, repo.branchName).catch((error: unknown) => {
              if (isGitHubBrokerError(error) && CREDENTIAL.test(error.code))
                throw noGitHub();
              return null;
            })
          : null,
      })),
    );
    return { ...ids, repos, fetchedAt: new Date().toISOString() };
  };
  const summaries: SummariesHandler = async (params) => {
    const workspaceId = validWorkspaceId(params.workspaceId);
    const at = Date.now();
    const allManifests = await listReconciledArchiveManifests(
      dataRoot,
      workspaceId,
      STORAGE_OWNERSHIP,
    );
    const containers = [];
    const expiredIds: string[] = [];
    for (const manifest of allManifests) {
      if (isArchivedContainerExpired(manifest, at)) {
        expiredIds.push(manifest.id);
      } else {
        containers.push(toArchivedContainerSummary(manifest));
      }
    }
    return {
      workspaceId,
      containers,
      expiredIds,
    };
  };
  const changesHandlers = createDaemonArchiveChangesHandlers({
    dataRoot,
    referenceRoot,
    ...(options.resolveGitExecutable
      ? { resolveGitExecutable: options.resolveGitExecutable }
      : {}),
    ...(options.gitEnvironment
      ? { gitEnvironment: options.gitEnvironment }
      : {}),
  });
  const { definitions: defs, handlers } = module;
  const queries = CORE_ARCHIVE_PULL_REQUEST_QUERY_DEFINITIONS;
  return {
    ...module,
    definitions: { ...defs, queries: { ...defs.queries, ...queries } },
    handlers: {
      ...handlers,
      queries: {
        ...handlers.queries,
        [REFRESH]: refresh,
        [SUMMARIES]: summaries,
        [CHANGES_LIST]: changesHandlers[CHANGES_LIST],
        [CHANGE_DIFF_READ]: changesHandlers[CHANGE_DIFF_READ],
      },
    },
  };
}
