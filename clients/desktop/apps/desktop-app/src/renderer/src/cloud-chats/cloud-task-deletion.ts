import { useSyncExternalStore } from 'react';
import type { Descendant } from 'slate';
import type { AttachmentMeta } from '@canopy/desktop-shared/types';
import type { ChatTab } from '@/stores/chat/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { webCoreLocalId } from '@/lib/chat-authority';
import { serializeEditorValue } from '@canopy/ui-rich/editor';
import { draftHasContent } from '@/lib/chat-draft-content';
import { saveOpenChatDrafts } from '@/lib/chatDrafts';
import { importWebCoreChatFiles } from '@/lib/chatAttachments';
import {
  setWebCoreTaskDeletionHandler,
  setWebCoreUnsentWorkCheck,
  webCoreTaskRestored,
} from '@/stores/chat/web-core';
import {
  forgetCloudChatDeletion,
  forgetCloudTaskDeletion,
  forgetCloudTaskMark,
  isCloudChatDeleted,
  isCloudTaskDeleted,
  keepDeletedChatTab,
  keptDeletedChatTab,
  listDeletedCloudChats,
  markCloudChatDeleted,
  subscribeCloudTaskDeletions,
  markCloudTaskDeleted,
} from '@/stores/chat/web-core/task-deletions';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { useChatStore } from '@/stores/chatStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { openCoworkWorkEntryFromSidebar } from '@/lib/openCoworkWorkEntryFromSidebar';
import { cloudAttachmentSource } from './cloud-chat-attachments';
import { cloudCoworkStore } from './cloud-cowork-store';
import { beginCloudTask } from './useCloudCoworkSidebar';

type Scope = { readonly projectId: string; readonly worktreeId: string };

const keyOf = (scope: Scope): string =>
  `${scope.projectId}/${scope.worktreeId}`;

type ChatContents = Pick<
  ReturnType<typeof useChatStore.getState>,
  'tabDrafts' | 'worktreeChats'
>;

export function deletedTaskContents(
  state: ChatContents,
  scope: Scope,
  tabId: string = scope.worktreeId,
): {
  readonly draft: Descendant[] | undefined;
  readonly attachments: readonly AttachmentMeta[];
} {
  const draft = state.tabDrafts[tabId];
  return {
    draft: draft !== undefined && draftHasContent(draft) ? draft : undefined,
    attachments:
      state.worktreeChats[keyOf(scope)]?.tabs.find((tab) => tab.id === tabId)
        ?.pendingAttachments ?? [],
  };
}

function currentChatContents(): ChatContents {
  saveOpenChatDrafts();
  return useChatStore.getState();
}

export function deletedChatHasDraft(scope: Scope, tabId: string): boolean {
  return (
    deletedTaskContents(currentChatContents(), scope, tabId).draft !== undefined
  );
}

function unsentWorkKey(contents: {
  readonly draft: Descendant[] | undefined;
  readonly attachments: readonly AttachmentMeta[];
}): string {
  const draft =
    contents.draft === undefined ? null : serializeEditorValue(contents.draft);
  return JSON.stringify([
    draft?.text ?? '',
    draft?.fileReferences ?? [],
    contents.attachments.map((attachment) => attachment.absolutePath),
  ]);
}

function chatsWithUnsentWork(state: ChatContents, scope: Scope): string[] {
  return (state.worktreeChats[keyOf(scope)]?.tabs ?? [])
    .map((tab) => tab.id)
    .filter((tabId) => {
      const { draft, attachments } = deletedTaskContents(state, scope, tabId);
      return draft !== undefined || attachments.length > 0;
    });
}

const keptRows = new Map<
  string,
  { readonly scope: Scope; readonly title: string; readonly account: number }
>();

const currentAccount = (): number =>
  useWorkspaceContextStore.getState().accountEpoch;

function keepDeletedTaskRow(scope: Scope): void {
  const workspaceId = webCoreLocalId(scope.projectId);
  const taskId = webCoreLocalId(scope.worktreeId);
  if (workspaceId === null || taskId === null) return;
  const chat = currentChatContents();
  const tab = chat.worktreeChats[keyOf(scope)]?.tabs.find(
    (each) => each.id === scope.worktreeId,
  );
  const listed = cloudCoworkStore
    .getState()
    .tasksByProject[`web-core:${workspaceId}`]?.find(
      (task) => task.worktreeId === taskId,
    );
  const title = listed?.title ?? tab?.customTitle ?? tab?.title ?? '';
  keptRows.set(keyOf(scope), { scope, title, account: currentAccount() });
  if (chatsWithUnsentWork(chat, scope).length > 0)
    cloudCoworkStore.getState().keepDeletedTask(workspaceId, taskId, title);
}

export function showDeletedTaskRowIfUnsent(scope: Scope): void {
  const row = keptRows.get(keyOf(scope));
  if (row === undefined || !isCloudTaskDeleted(scope)) return;
  const workspaceId = webCoreLocalId(scope.projectId);
  const taskId = webCoreLocalId(scope.worktreeId);
  if (workspaceId === null || taskId === null) return;
  const cowork = cloudCoworkStore.getState();
  const shown = cowork.tasksByProject[`web-core:${workspaceId}`]?.find(
    (task) => task.worktreeId === taskId,
  );
  if (shown?.deleted === true) return;
  if (chatsWithUnsentWork(currentChatContents(), scope).length === 0) return;
  cowork.keepDeletedTask(workspaceId, taskId, row.title);
}

export function deletedTasksKeptThroughOffline(): Scope[] {
  const live = currentChatContents();
  const kept: Scope[] = [];
  for (const [key, row] of keptRows) {
    if (
      row.account === currentAccount() &&
      isCloudTaskDeleted(row.scope) &&
      live.worktreeChats[key] !== undefined &&
      chatsWithUnsentWork(live, row.scope).length > 0
    )
      kept.push(row.scope);
    else keptRows.delete(key);
  }
  return kept;
}

const chatAccounts = new Map<string, number>();
const chatKeyOf = (scope: Scope, chatId: string): string =>
  `${keyOf(scope)}/${chatId}`;

function recordDeletedChatAccounts(): void {
  for (const { scope, chatId } of listDeletedCloudChats()) {
    const key = chatKeyOf(scope, chatId);
    if (!chatAccounts.has(key)) chatAccounts.set(key, currentAccount());
  }
}

export interface KeptDeletedChat {
  readonly scope: Scope;
  readonly tab: ChatTab;
}

export function deletedChatsKeptThroughOffline(): KeptDeletedChat[] {
  const live = currentChatContents();
  return listDeletedCloudChats().flatMap(({ scope, chatId }) => {
    if (isCloudTaskDeleted(scope)) return [];
    const key = chatKeyOf(scope, chatId);
    if (chatAccounts.get(key) !== currentAccount()) {
      chatAccounts.delete(key);
      return [];
    }
    const tab =
      live.worktreeChats[keyOf(scope)]?.tabs.find(
        (each) => each.id === chatId,
      ) ?? keptDeletedChatTab(scope, chatId);
    const draft = live.tabDrafts[chatId];
    const unsent =
      (draft !== undefined && draftHasContent(draft)) ||
      (tab?.pendingAttachments?.length ?? 0) > 0;
    if (tab === undefined || !unsent) {
      chatAccounts.delete(key);
      return [];
    }
    return [{ scope, tab }];
  });
}

export function rekeepDeletedChats(chats: readonly KeptDeletedChat[]): void {
  for (const { scope, tab } of chats) {
    markCloudChatDeleted(scope, tab.id);
    keepDeletedChatTab(scope, tab);
    chatAccounts.set(chatKeyOf(scope, tab.id), currentAccount());
  }
}

export function remarkDeletedTasks(scopes: readonly Scope[]): void {
  for (const scope of scopes) markCloudTaskDeleted(scope);
}

function restoreKeptRows(): void {
  const cowork = cloudCoworkStore.getState();
  if (cowork.status !== 'online') return;
  let live: ChatContents | null = null;
  for (const { scope, title, account } of keptRows.values()) {
    if (account !== currentAccount() || !isCloudTaskDeleted(scope)) continue;
    if (restoring.has(keyOf(scope))) continue;
    const workspaceId = webCoreLocalId(scope.projectId);
    const taskId = webCoreLocalId(scope.worktreeId);
    if (workspaceId === null || taskId === null) continue;
    const projectKey = `web-core:${workspaceId}`;
    if (!cowork.projects.some((project) => project.key === projectKey))
      continue;
    const shown = cowork.tasksByProject[projectKey]?.find(
      (task) => task.worktreeId === taskId,
    );
    if (shown?.deleted === true) continue;
    live ??= currentChatContents();
    if (chatsWithUnsentWork(live, scope).length > 0)
      cowork.keepDeletedTask(workspaceId, taskId, title);
  }
}

let installed = false;

export function installCloudTaskDeletionHandler(): void {
  setWebCoreTaskDeletionHandler(keepDeletedTaskRow);
  setWebCoreUnsentWorkCheck((scope, chatId) => {
    const { draft, attachments } = deletedTaskContents(
      currentChatContents(),
      scope,
      chatId,
    );
    return draft !== undefined || attachments.length > 0;
  });
  if (installed) return;
  installed = true;
  cloudCoworkStore.subscribe(restoreKeptRows);
  subscribeCloudTaskDeletions(recordDeletedChatAccounts);
}

const restoring = new Set<string>();

export function restoringCloudTask(scope: Scope): () => void {
  const key = keyOf(scope);
  restoring.add(key);
  return (): void => {
    restoring.delete(key);
  };
}

export function restoredCloudTask(scope: Scope): void {
  keptRows.delete(keyOf(scope));
  forgetCloudTaskMark(scope);
  webCoreTaskRestored(scope);
  useChatStore
    .getState()
    .refreshChatScopeRevisioned(scope.projectId, scope.worktreeId);
}

function leaveDeletedTask(scope: Scope): void {
  keptRows.delete(keyOf(scope));
  const chat = useChatStore.getState();
  for (const tab of chat.worktreeChats[keyOf(scope)]?.tabs ?? [])
    chat.clearTabDraft(tab.id);
  chat.clearTabDraft(scope.worktreeId);
  const workspaceId = webCoreLocalId(scope.projectId);
  const taskId = webCoreLocalId(scope.worktreeId);
  if (workspaceId !== null && taskId !== null)
    cloudCoworkStore.getState().forgetTask(workspaceId, taskId);
  chat.releaseChatScopeRevisioned(scope.projectId, scope.worktreeId);
  chat.cleanupWorktree(scope.projectId, scope.worktreeId);
  forgetCloudTaskDeletion(scope);
  const standalone = useStandaloneChatStore.getState();
  if (
    standalone.activeChatProjectId === scope.projectId &&
    standalone.activeWorkEntryId === scope.worktreeId
  )
    standalone.clearActiveWorkEntry();
}

function leaveDeletedChat(scope: Scope, tabId: string): void {
  const others = chatsWithUnsentWork(currentChatContents(), scope);
  const chat = useChatStore.getState();
  chat.clearTabDraft(tabId);
  if (isCloudTaskDeleted(scope) && others.every((each) => each === tabId)) {
    leaveDeletedTask(scope);
    return;
  }
  forgetCloudChatDeletion(scope, tabId);
  const key = keyOf(scope);
  useChatStore.setState((state) => {
    const current = state.worktreeChats[key];
    if (current === undefined) return {};
    const tabs = current.tabs.filter((tab) => tab.id !== tabId);
    const activeTabId =
      current.activeTabId === tabId ? (tabs[0]?.id ?? '') : current.activeTabId;
    return {
      worktreeChats: {
        ...state.worktreeChats,
        [key]: {
          ...current,
          tabs,
          activeTabId,
          lastActiveEditableChatId:
            current.lastActiveEditableChatId === tabId
              ? activeTabId
              : current.lastActiveEditableChatId,
        },
      },
    };
  });
}

export function discardDeletedCloudTask(scope: Scope, tabId?: string): void {
  if (
    tabId === undefined
      ? !isCloudTaskDeleted(scope)
      : !isCloudChatDeleted(scope, tabId)
  )
    return;
  if (discardAsked === keyOf(scope)) setDiscardAsked(null);
  if (tabId === undefined) leaveDeletedTask(scope);
  else leaveDeletedChat(scope, tabId);
}

let discardAsked: string | null = null;
const discardListeners = new Set<() => void>();

function setDiscardAsked(key: string | null): void {
  discardAsked = key;
  for (const listener of [...discardListeners]) listener();
}

export function requestDeletedTaskDiscard(scope: Scope): void {
  if (!isCloudTaskDeleted(scope)) return;
  const state = currentChatContents();
  if (
    !chatsWithUnsentWork(state, scope).some(
      (tabId) => deletedTaskContents(state, scope, tabId).draft !== undefined,
    )
  ) {
    discardDeletedCloudTask(scope);
    return;
  }
  openCoworkWorkEntryFromSidebar(scope.projectId, scope.worktreeId);
  setDiscardAsked(keyOf(scope));
}

export function useDeletedTaskDiscardAsked(scope: Scope): boolean {
  return (
    useSyncExternalStore(
      (listener) => {
        discardListeners.add(listener);
        return (): void => {
          discardListeners.delete(listener);
        };
      },
      () => discardAsked,
    ) === keyOf(scope)
  );
}

export function dismissDeletedTaskDiscard(scope: Scope): void {
  if (discardAsked === keyOf(scope)) setDiscardAsked(null);
}

export function startNewChatFromDeletedTask(
  scope: Scope,
  tabId: string = scope.worktreeId,
): void {
  if (!isCloudChatDeleted(scope, tabId)) return;
  const moved = deletedTaskContents(currentChatContents(), scope, tabId);
  const { draft, attachments } = moved;
  const movedKey = unsentWorkKey(moved);
  const sourced = attachments.flatMap((attachment) => {
    const file = cloudAttachmentSource(attachment.absolutePath);
    return file === undefined ? [] : [{ file, name: attachment.filename }];
  });
  const unsourced = attachments
    .filter(
      (attachment) =>
        cloudAttachmentSource(attachment.absolutePath) === undefined,
    )
    .map((attachment) => attachment.filename);
  let started: ReturnType<typeof beginCloudTask>;
  try {
    started = beginCloudTask(scope.projectId, (target) => {
      if (draft !== undefined)
        useChatStore.getState().saveTabDraft(target.worktreeId, draft);
    });
  } catch (error) {
    reportClientAppError(error);
    return;
  }
  const target = {
    projectId: scope.projectId,
    worktreeId: started.worktreeId,
    chatId: started.worktreeId,
  };
  void Promise.all(
    sourced.map(async ({ file, name }) => {
      try {
        const { attachments: attached } = await importWebCoreChatFiles(target, [
          file,
        ]);
        if (attached.length === 0) return name;
        useChatStore.getState().addPendingAttachments(attached, target);
        return null;
      } catch (error) {
        reportClientAppError(error);
        return name;
      }
    }),
  ).then((failed) => {
    setFilesNotAttached(target.chatId, [
      ...unsourced,
      ...failed.filter((name): name is string => name !== null),
    ]);
  });
  void started.created.then(
    () => {
      if (!isCloudChatDeleted(scope, tabId)) return;
      const live = deletedTaskContents(currentChatContents(), scope, tabId);
      if (unsentWorkKey(live) === movedKey) leaveDeletedChat(scope, tabId);
    },
    () => undefined,
  );
}

const MAX_NOT_ATTACHED = 32;
const notAttached = new Map<string, readonly string[]>();
const notAttachedListeners = new Set<() => void>();
let notAttachedVersion = 0;

export function setFilesNotAttached(
  chatId: string,
  names: readonly string[],
): void {
  if (names.length === 0 && !notAttached.has(chatId)) return;
  notAttached.delete(chatId);
  if (names.length > 0) notAttached.set(chatId, names);
  for (const oldest of notAttached.keys()) {
    if (notAttached.size <= MAX_NOT_ATTACHED) break;
    notAttached.delete(oldest);
  }
  notAttachedVersion += 1;
  for (const listener of [...notAttachedListeners]) listener();
}

export function useFilesNotAttached(
  chatId: string | undefined,
): readonly string[] {
  useSyncExternalStore(
    (listener) => {
      notAttachedListeners.add(listener);
      return (): void => {
        notAttachedListeners.delete(listener);
      };
    },
    () => notAttachedVersion,
  );
  return (chatId === undefined ? undefined : notAttached.get(chatId)) ?? [];
}

export function dismissFilesNotAttached(chatId: string): void {
  setFilesNotAttached(chatId, []);
}
