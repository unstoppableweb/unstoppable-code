import { lstat, readdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { readCommittedChatIndexes } from '@canopy/core-runtime/node/chat/storage/chat-storage-read';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import type { SharedRunCommentTarget } from '@canopy/core-runtime/node/publication/run-comment-keys';
import type { SharedChatStanding } from '@canopy/core-runtime/node/publication/run-comment-watch';
import {
  isErrnoException,
  isRecord,
} from '@canopy/core-runtime/node/type-guards';
import { worktreeStorageKey } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  APP_SCOPE_PROJECT_IDS,
  CODE_REVIEW_CHAT_PROJECT_ID,
  isBotProjectId,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import { readArchivedContainerManifestsStrict } from './archive-reads-source';
import { writeDaemonWarning } from './chat-host-diagnostics';
import {
  chatStorageScopeIds,
  chatsHeldInProject,
  resolveDaemonChatLegacyPaths,
} from './chat-host-ports';
import { isDaemonWorkflowChatScope } from './chat-host-events';
import { assertDerivedChatStorageConfined } from './chat-host-reads';
import { checkWorktreePresenceInDataRoot } from './telemetry-sync/data-root-readers';

const PROJECTS_STORED_ELSEWHERE: ReadonlySet<string> = new Set([
  ...Object.values(APP_SCOPE_PROJECT_IDS),
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
]);

async function isDirectory(path: string): Promise<boolean> {
  try {
    const stats = await lstat(path);
    if (!stats.isDirectory()) throw new Error('Not a directory.');
    return true;
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return false;
    throw error;
  }
}

function indexesHold(
  read: NonNullable<Awaited<ReturnType<typeof readCommittedChatIndexes>>>,
  chatId: string,
): boolean {
  return (
    read.live.tabs.some(({ id }) => id === chatId) ||
    read.archive.archived.some(({ tab }) => tab.id === chatId)
  );
}

function projectsRoot(dataRoot: string, projectId: string): string {
  return join(
    dataRoot,
    isBotProjectId(projectId) ? 'app-workspaces' : 'workspaces',
  );
}

async function isProjectDeleted(
  dataRoot: string,
  projectId: string,
): Promise<boolean> {
  const projects = projectsRoot(dataRoot, projectId);
  if (!(await isDirectory(projects)))
    throw new Error('The projects folder is missing.');
  return !(await isDirectory(join(projects, projectId)));
}

async function heldInOwnScope(
  dataRoot: string,
  chat: SharedRunCommentTarget,
): Promise<boolean> {
  await assertDerivedChatStorageConfined(dataRoot, {
    workspaceId: chat.projectId,
    worktreeId: chat.worktreeId,
  });
  const read = await readCommittedChatIndexes(
    resolveDaemonChatLegacyPaths(chat.projectId, chat.worktreeId),
  );
  return read !== null && indexesHold(read, chat.chatId);
}

async function readTextIfPresent(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return null;
    throw error;
  }
}

function assertOlderIndexesWhole(
  tabs: string,
  archives: string | null | undefined,
): void {
  const index: unknown = JSON.parse(tabs);
  if (!isRecord(index) || !Array.isArray(index.tabs))
    throw new Error('The archived chat index is damaged.');
  if (typeof archives === 'string') JSON.parse(archives);
}

type StandingOf = (chatId: string) => SharedChatStanding;

async function readContainer(containerDir: string): Promise<StandingOf> {
  const paths = {
    tabs: join(containerDir, 'chats.json'),
    archives: join(containerDir, 'chat-archives.json'),
    journal: join(containerDir, 'chat-journal.jsonl'),
  };
  const read = await readCommittedChatIndexes(paths, {
    containerDir,
    containerId: basename(containerDir),
  });
  if (read !== null)
    return (chatId) => (indexesHold(read, chatId) ? 'kept' : 'deleted');
  const older = await Promise.all(Object.values(paths).map(readTextIfPresent));
  const [tabs, archives] = older;
  let whole = false;
  return (chatId) => {
    if (older.some((text) => text?.includes(chatId))) return 'kept';
    if (typeof tabs !== 'string') return 'unknown';
    if (!whole) assertOlderIndexesWhole(tabs, archives);
    whole = true;
    return 'deleted';
  };
}

function standingInContainers(
  containers: readonly StandingOf[],
  chatId: string,
): SharedChatStanding {
  const standings = containers.map((standingOf) => standingOf(chatId));
  return (
    standings.find((standing) => standing === 'kept') ??
    standings.find((standing) => standing === 'unknown') ??
    'deleted'
  );
}

async function archivedContainers(
  root: string,
  projectId: string,
): Promise<{
  readonly byWorktree: Map<string, Set<string>>;
  readonly dirs: Set<string>;
}> {
  const byWorktree = new Map<string, Set<string>>();
  const containers = join(root, 'archived-containers');
  if (!(await isDirectory(containers))) return { byWorktree, dirs: new Set() };
  const { manifests, unfinished } = await readArchivedContainerManifestsStrict(
    containers,
    projectId,
  );
  const dirs = new Set(unfinished.map((id) => join(containers, id)));
  for (const manifest of manifests) {
    if (manifest.lockedAt === undefined || manifest.restoredTo !== undefined)
      continue;
    const dir = join(containers, manifest.id);
    dirs.add(dir);
    const { originalWorktree, originalEntry } = manifest;
    for (const id of [
      manifest.id,
      originalWorktree?.uuid,
      originalWorktree?.storageKey,
      originalWorktree?.displayName,
      originalEntry?.id,
    ])
      if (id !== undefined)
        byWorktree.set(id, (byWorktree.get(id) ?? new Set()).add(dir));
  }
  return { byWorktree, dirs };
}

async function sharedChatStandings(
  dataRoot: string,
  projectId: string,
  chats: readonly SharedRunCommentTarget[],
): Promise<SharedChatStanding[]> {
  const root = join(projectsRoot(dataRoot, projectId), projectId);
  const { byWorktree } = await archivedContainers(root, projectId);
  const reads = new Map<string, Promise<StandingOf>>();
  const readOnce = (dir: string): Promise<StandingOf> => {
    const read = reads.get(dir) ?? readContainer(dir);
    reads.set(dir, read);
    return read;
  };
  const inContainers = await Promise.all(
    chats.map(
      async ({
        worktreeId,
        chatId,
      }): Promise<SharedChatStanding | undefined> => {
        const containerDirs = byWorktree.get(worktreeId);
        return (
          containerDirs &&
          standingInContainers(
            await Promise.all(Array.from(containerDirs, readOnce)),
            chatId,
          )
        );
      },
    ),
  );
  const held = await chatsHeldInProject(
    root,
    new Set(
      chats
        .filter((_, index) => inContainers[index] !== 'kept')
        .map(({ chatId }) => chatId),
    ),
  );
  const scopeIds = new Set(await chatStorageScopeIds(root));
  return Promise.all(
    chats.map(
      async ({ worktreeId, chatId }, index): Promise<SharedChatStanding> => {
        const inContainer = inContainers[index];
        if (held.has(chatId) || inContainer === 'kept') return 'kept';
        const scopeId = worktreeStorageKey(projectId, worktreeId);
        const isListed = scopeIds.has(scopeId);
        if (
          !isListed &&
          (await isDirectory(join(root, 'chat-storage-v2', scopeId)))
        )
          return 'unknown';
        if (inContainer) return inContainer;
        if (isListed) return 'deleted';
        const worktree = await checkWorktreePresenceInDataRoot(
          dataRoot,
          projectId,
          worktreeId,
        );
        return worktree === 'missing' ? 'deleted' : 'unknown';
      },
    ),
  );
}

async function chatsHeldAnywhere(
  dataRoot: string,
  gone: readonly SharedRunCommentTarget[],
  reportUnreadable: (chat: SharedRunCommentTarget, error: unknown) => void,
): Promise<Map<string, SharedChatStanding>> {
  const found = new Map<string, SharedChatStanding>();
  const failures = new Map<string, Error>();
  const chatIds = new Set(gone.map(({ chatId }) => chatId));
  const unlisted = {
    onUnconfirmed: (id: string, error?: Error): void => {
      if (!found.has(id)) found.set(id, 'unknown');
      if (error) failures.set(id, error);
    },
    warn: writeDaemonWarning,
  };
  for (const namespace of ['workspaces', 'app-workspaces']) {
    const projects = join(dataRoot, namespace);
    if (!(await isDirectory(projects))) continue;
    for (const project of await readdir(projects, { withFileTypes: true })) {
      if (!project.isDirectory()) continue;
      const root = join(projects, project.name);
      for (const id of await chatsHeldInProject(root, chatIds, unlisted))
        found.set(id, 'kept');
      const { dirs } = await archivedContainers(root, project.name);
      const containers = await Promise.all(Array.from(dirs, readContainer));
      for (const dir of dirs)
        for (const id of await chatsHeldInProject(dir, chatIds, unlisted))
          found.set(id, 'kept');
      for (const id of chatIds)
        if (standingInContainers(containers, id) === 'kept')
          found.set(id, 'kept');
    }
  }
  for (const chat of gone) {
    const error = failures.get(chat.chatId);
    if (error && found.get(chat.chatId) === 'unknown')
      reportUnreadable(chat, error);
  }
  return found;
}

export async function readSharedChatStandings(
  dataRoot: string,
  chats: readonly SharedRunCommentTarget[],
  reportUnreadable: (chat: SharedRunCommentTarget, error: unknown) => void,
): Promise<SharedChatStanding[]> {
  const standings = new Map<SharedRunCommentTarget, SharedChatStanding>();
  const absent = new Map<string, SharedRunCommentTarget[]>();
  for (const chat of chats) {
    if (
      !isValidId(chat.projectId) ||
      !isValidId(chat.worktreeId) ||
      !isValidId(chat.chatId) ||
      PROJECTS_STORED_ELSEWHERE.has(chat.projectId) ||
      isDaemonWorkflowChatScope(chat.projectId, chat.worktreeId)
    )
      continue;
    try {
      if (await isProjectDeleted(dataRoot, chat.projectId))
        standings.set(chat, 'deleted');
      else if (await heldInOwnScope(dataRoot, chat))
        standings.set(chat, 'kept');
      else
        absent.set(chat.projectId, [
          ...(absent.get(chat.projectId) ?? []),
          chat,
        ]);
    } catch (error) {
      reportUnreadable(chat, error);
    }
  }
  for (const [projectId, missing] of absent) {
    try {
      const read = await sharedChatStandings(dataRoot, projectId, missing);
      missing.forEach((chat, index) =>
        standings.set(chat, read[index] ?? 'unknown'),
      );
    } catch (error) {
      for (const chat of missing) reportUnreadable(chat, error);
    }
  }
  const gone = chats.filter((chat) => standings.get(chat) === 'deleted');
  if (gone.length > 0) {
    try {
      const found = await chatsHeldAnywhere(dataRoot, gone, reportUnreadable);
      for (const chat of gone)
        standings.set(chat, found.get(chat.chatId) ?? 'deleted');
    } catch (error) {
      for (const chat of gone) {
        standings.set(chat, 'unknown');
        reportUnreadable(chat, error);
      }
    }
  }
  return chats.map((chat) => standings.get(chat) ?? 'unknown');
}
