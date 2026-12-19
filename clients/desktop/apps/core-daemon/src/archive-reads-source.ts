import { lstat, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  CanopyOperationError,
  type CanopyDispatcherHandlerMap,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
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
import { isGitHubBrokerError } from '@canopy/core-runtime/node/github/broker/errors';
import type { PrStatusData } from '@canopy/core-runtime/node/github/pr-tracking-model';
import type { PrTrackingReader } from '@canopy/core-runtime/node/github/pr-tracking-snapshot';
import { isValidId, validateId } from '@canopy/core-runtime/node/identifiers';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { createW5RecordImageReaders } from '@canopy/core-runtime/node/w5/record-image-repositories';
import { CORE_ARCHIVE_PULL_REQUEST_QUERY_DEFINITIONS } from '@canopy/protocol/canopy-core';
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
  listArchivedContainerManifestsIn,
  readArchivedContainerManifestFile,
} from '@canopy/desktop-shared/node/archive/archived-container-manifest-reader';
import {
  ArchiveChatSummariesListResultSchema,
  type ArchiveChatSummaryEntry,
} from '@canopy/protocol/canopy-core';
import { portableDaemonArchivedTab } from './chat-host-transcript-projection';

const APPEND_INTENT_FILENAME = '.append-intent.json';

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
  const archiveRoot = (workspaceId: string): string => {
    validateId(workspaceId, 'workspaceId');
    return join(dataRoot, 'workspaces', workspaceId, 'archived-containers');
  };
  const containerDir = (workspaceId: string, containerId: string): string => {
    validateId(containerId, 'containerId');
    return join(archiveRoot(workspaceId), containerId);
  };
  const manifestPath = (workspaceId: string, containerId: string): string =>
    join(containerDir(workspaceId, containerId), 'container.json');
  return {
    async list(workspaceId) {
      const at = now();
      const manifests = await listArchivedContainerManifestsIn(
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
            if (!intent || intent.createdAt !== manifest.createdAt)
              return manifest;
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
  };
}

const REFRESH = 'core.archive.container.pullRequests.refresh';
type RefreshHandler = CanopyDispatcherHandlerMap<
  typeof CORE_ARCHIVE_PULL_REQUEST_QUERY_DEFINITIONS
>[typeof REFRESH];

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
  const { definitions: defs, handlers } = module;
  const queries = CORE_ARCHIVE_PULL_REQUEST_QUERY_DEFINITIONS;
  return {
    ...module,
    definitions: { ...defs, queries: { ...defs.queries, ...queries } },
    handlers: {
      ...handlers,
      queries: { ...handlers.queries, [REFRESH]: refresh },
    },
  };
}
