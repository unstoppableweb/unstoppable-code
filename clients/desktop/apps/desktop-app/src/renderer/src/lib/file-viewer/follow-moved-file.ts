import { fileViewerKey } from '@canopy/app-state';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { RemoteControlFileReadPayload } from '@canopy/protocol/remote-control/shell';
import { waitForChatScopeLive } from '@/stores/chat/slices/revisioned';
import { isAcceptedFilePick, saveMovedFilePick } from '@/stores/chat/tab-utils';
import type { ChatTab } from '@/stores/chat/types';
import { worktreeKey } from '@/stores/chat/utils';
import { relabelFileTabs } from '@/stores/chat/persisted-tabs';
import { useChatStore } from '@/stores/chatStore';
import { useFileTabUiStore } from '@/stores/fileTabUiStore';
import { desktopFileSessionController as controller } from './desktop-file-session-controller';

interface MovedFile {
  projectId: string;
  worktreeId: string;
  source: {
    absolutePath: string;
    relativePath: string;
    root: { repoId: string; absolutePath: string };
  };
  toRoot: { repoId: string; absolutePath: string };
  toRelativePath: string;
}

const isWindowsPath = (path: string): boolean =>
  /^[a-z]:[\\/]/i.test(path) || path.startsWith('\\\\');

function movedPath(path: string, from: string, to: string): string | null {
  const fold = (value: string): string =>
    isWindowsPath(from) ? value.replace(/\\/g, '/').toLowerCase() : value;
  if (fold(path) !== fold(from) && !fold(path).startsWith(`${fold(from)}/`))
    return null;
  return to + path.slice(from.length);
}

const nameOf = (path: string): string => path.split(/[\\/]/).pop() ?? path;

function tabsUnder(moved: MovedFile): Array<ChatTab & { filePath: string }> {
  const tabs =
    useChatStore.getState().worktreeChats[worktreeKey(moved)]?.tabs ?? [];
  return tabs.flatMap((tab) =>
    tab.kind === 'file' &&
    tab.filePath &&
    movedPath(tab.filePath, moved.source.absolutePath, '') !== null
      ? [{ ...tab, filePath: tab.filePath }]
      : [],
  );
}

async function saveOrRefuse(moved: MovedFile): Promise<void> {
  const { source, toRoot, toRelativePath } = moved;
  const parent = (path: string): string =>
    path.slice(0, Math.max(0, path.lastIndexOf('/')));
  const verb =
    toRoot.repoId === source.root.repoId &&
    parent(source.relativePath) === parent(toRelativePath)
      ? 'rename'
      : 'move';
  const headline = `Couldn't ${verb} ${nameOf(source.relativePath)}.`;
  const refusal = (path: string): Error =>
    new Error(
      `${headline} Save or discard your changes to ${nameOf(path)} first.`,
    );
  for (const tab of tabsUnder(moved)) {
    if (!controller.isDirty(tab.id)) continue;
    if (!useFileTabUiStore.getState().autoSaveEnabled)
      throw refusal(tab.filePath);
    if (!(await controller.saveTab(tab.id)) || controller.isDirty(tab.id)) {
      const session = controller.getSession(tab.id);
      if (session && session.status !== 'error' && !session.saveConflict)
        throw refusal(tab.filePath);
      throw new Error(
        `${headline} Saving your changes to ${nameOf(tab.filePath)} failed.`,
      );
    }
  }
  const edited = tabsUnder(moved).find((tab) => controller.isDirty(tab.id));
  if (edited) throw refusal(edited.filePath);
}

function storedTab(
  target: { projectId: string; worktreeId: string },
  tabId: string,
): ChatTab | undefined {
  return useChatStore
    .getState()
    .worktreeChats[worktreeKey(target)]?.tabs.find(({ id }) => id === tabId);
}

const followed = new Map<
  string,
  {
    target: { projectId: string; worktreeId: string };
    absolutePath: string;
    fileDiffContext: ChatTab['fileDiffContext'];
  }
>();

function pointTabAtMovedPath(
  target: { projectId: string; worktreeId: string },
  tabId: string,
  before: ChatTab | undefined,
  movedFrom: string,
  absolutePath: string,
  fileDiffContext?: ChatTab['fileDiffContext'],
): void {
  const scope = worktreeKey(target);
  useChatStore.setState((state) => {
    const chats = state.worktreeChats[scope];
    const tab = chats?.tabs.find((candidate) => candidate.id === tabId);
    if (
      !chats ||
      !tab ||
      tab.kind !== 'file' ||
      (tab.filePath !== absolutePath &&
        (tab.filePath !== movedFrom ||
          (tab !== before && !isAcceptedFilePick(before, tab))))
    )
      return {};
    return {
      worktreeChats: {
        ...state.worktreeChats,
        [scope]: {
          ...chats,
          tabs: relabelFileTabs(
            chats.tabs.map((candidate) => {
              if (candidate.id !== tabId) return candidate;
              const moved = {
                ...candidate,
                filePath: absolutePath,
                description: absolutePath,
                ...(fileDiffContext === undefined ? {} : { fileDiffContext }),
              };
              if (candidate.filePath !== absolutePath)
                delete moved.pendingFilePick;
              else saveMovedFilePick(moved);
              return moved;
            }),
          ),
        },
      },
    };
  });
}

export function registerFileTab(
  tabId: string,
  request: RemoteControlFileReadPayload,
  shownPath: string,
): boolean {
  const previous = controller.getFileKey(tabId);
  const key = controller.registerTab(tabId, request);
  if (key === fileViewerKey(request)) {
    if (key !== previous) followed.delete(tabId);
    return true;
  }
  const back = followed.get(tabId);
  if (back) {
    const before = storedTab(back.target, tabId);
    void useChatStore
      .getState()
      .retargetFileTab(
        tabId,
        {
          absolutePath: back.absolutePath,
          filename: nameOf(back.absolutePath),
          ...(back.fileDiffContext
            ? { fileDiffContext: back.fileDiffContext }
            : {}),
        },
        back.target,
      )
      .then((accepted) => {
        if (accepted)
          pointTabAtMovedPath(
            back.target,
            tabId,
            before,
            shownPath,
            back.absolutePath,
            back.fileDiffContext,
          );
      })
      .catch(reportClientAppError);
  }
  return false;
}

function tabCommitted(
  scope: string,
  tabId: string,
  path: string,
): Promise<void> {
  const settled = (): boolean => {
    const tab = useChatStore
      .getState()
      .worktreeChats[scope]?.tabs.find((each) => each.id === tabId);
    return tab === undefined || tab.filePath === path;
  };
  if (settled()) return Promise.resolve();
  return new Promise((resolve) => {
    let unsubscribe = (): void => undefined;
    const finish = (): void => {
      clearTimeout(timer);
      unsubscribe();
      resolve();
    };
    const timer = setTimeout(finish, 15_000);
    unsubscribe = useChatStore.subscribe(() => {
      if (settled()) finish();
    });
  });
}

async function follow(moved: MovedFile): Promise<void> {
  const { projectId, worktreeId, source, toRoot, toRelativePath } = moved;
  const target = { projectId, worktreeId };
  if (!(await waitForChatScopeLive(projectId, worktreeId))) return;
  const separator = isWindowsPath(toRoot.absolutePath) ? '\\' : '/';
  const toAbsolute =
    toRoot.absolutePath.replace(separator === '\\' ? /[\\/]+$/ : /\/+$/, '') +
    separator +
    toRelativePath.split('/').join(separator);
  await Promise.all(
    tabsUnder(moved).map(async (tab) => {
      if (controller.isDirty(tab.id)) return;
      const absolutePath = movedPath(
        tab.filePath,
        source.absolutePath,
        toAbsolute,
      );
      if (absolutePath === null) return;
      const diff = tab.fileDiffContext;
      const diffPath =
        diff &&
        diff.source !== 'turn' &&
        (diff.repoId ?? source.root.repoId) === source.root.repoId
          ? movedPath(diff.path, source.relativePath, toRelativePath)
          : null;
      if (!followed.has(tab.id))
        followed.set(tab.id, {
          target,
          absolutePath: tab.filePath,
          fileDiffContext: diff,
        });
      const before = storedTab(target, tab.id);
      const movedFrom = tab.filePath;
      const accepted = await useChatStore.getState().retargetFileTab(
        tab.id,
        {
          absolutePath,
          filename: nameOf(absolutePath),
          ...(diff && diffPath !== null
            ? {
                fileDiffContext: {
                  ...diff,
                  path: diffPath,
                  ...(toRoot.repoId === source.root.repoId
                    ? {}
                    : { repoId: toRoot.repoId }),
                },
              }
            : {}),
        },
        target,
      );
      if (accepted) {
        pointTabAtMovedPath(
          target,
          tab.id,
          before,
          movedFrom,
          absolutePath,
          diff && diffPath !== null
            ? {
                ...diff,
                path: diffPath,
                ...(toRoot.repoId === source.root.repoId
                  ? {}
                  : { repoId: toRoot.repoId }),
              }
            : undefined,
        );
        await tabCommitted(worktreeKey(target), tab.id, absolutePath);
      }
    }),
  );
}

let queue: Promise<unknown> = Promise.resolve();

export function moveWithFileTabs<T>(
  moved: MovedFile,
  mutate: () => Promise<T>,
): Promise<T> {
  const moving = queue.then(async () => {
    await saveOrRefuse(moved);
    return mutate();
  });
  queue = moving.then(
    () => follow(moved).catch(reportClientAppError),
    () => undefined,
  );
  return moving;
}
