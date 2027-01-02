import { useSyncExternalStore } from 'react';
import { isWebCoreScope } from '@/lib/chat-authority';
import type { ChatTab } from '../types';

type Scope = { readonly projectId: string; readonly worktreeId: string };

const deleted = new Set<string>();
const deletedChats = new Map<
  string,
  { readonly scope: Scope; readonly chatId: string }
>();
const keptChatTabs = new Map<string, ChatTab>();
const chatKeyOf = (scope: Scope, chatId: string): string =>
  `${scope.projectId}/${scope.worktreeId}/${chatId}`;
const listeners = new Set<() => void>();
let version = 0;

const keyOf = (scope: Scope): string =>
  `${scope.projectId}/${scope.worktreeId}`;

function changed(): void {
  version += 1;
  for (const listener of [...listeners]) listener();
}

export function markCloudTaskDeleted(scope: Scope): boolean {
  if (!isWebCoreScope(scope.projectId) || !isWebCoreScope(scope.worktreeId))
    return false;
  const key = keyOf(scope);
  if (deleted.has(key)) return false;
  deleted.add(key);
  changed();
  return true;
}

export function isCloudTaskDeleted(scope: Scope): boolean {
  return deleted.has(keyOf(scope));
}

export function markCloudChatDeleted(scope: Scope, chatId: string): boolean {
  if (!isWebCoreScope(scope.projectId) || !isWebCoreScope(scope.worktreeId))
    return false;
  const key = chatKeyOf(scope, chatId);
  if (deletedChats.has(key)) return false;
  deletedChats.set(key, { scope, chatId });
  changed();
  return true;
}

export function isCloudChatDeleted(scope: Scope, chatId: string): boolean {
  return (
    isCloudTaskDeleted(scope) || deletedChats.has(chatKeyOf(scope, chatId))
  );
}

export function forgetCloudChatDeletion(scope: Scope, chatId: string): void {
  keptChatTabs.delete(chatKeyOf(scope, chatId));
  if (deletedChats.delete(chatKeyOf(scope, chatId))) changed();
}

export function listDeletedCloudChats(): {
  readonly scope: Scope;
  readonly chatId: string;
}[] {
  return [...deletedChats.values()];
}

export function keepDeletedChatTab(scope: Scope, tab: ChatTab): void {
  keptChatTabs.set(chatKeyOf(scope, tab.id), tab);
}

export function keptDeletedChatTab(
  scope: Scope,
  chatId: string,
): ChatTab | undefined {
  return keptChatTabs.get(chatKeyOf(scope, chatId));
}

export function keptDeletedChatTabs(scope: Scope): ChatTab[] {
  return [...deletedChats.entries()].flatMap(([key, chat]) => {
    const tab = keptChatTabs.get(key);
    return tab !== undefined &&
      chat.scope.projectId === scope.projectId &&
      chat.scope.worktreeId === scope.worktreeId
      ? [tab]
      : [];
  });
}

export function forgetCloudTaskDeletion(scope: Scope): void {
  let forgot = deleted.delete(keyOf(scope));
  for (const key of [...deletedChats.keys()])
    if (key.startsWith(`${keyOf(scope)}/`)) {
      keptChatTabs.delete(key);
      forgot = deletedChats.delete(key);
    }
  if (forgot) changed();
}

export function forgetCloudTaskMark(scope: Scope): void {
  if (deleted.delete(keyOf(scope))) changed();
}

export function clearCloudTaskDeletions(): void {
  if (deleted.size === 0 && deletedChats.size === 0) return;
  deleted.clear();
  deletedChats.clear();
  keptChatTabs.clear();
  changed();
}

export function subscribeCloudTaskDeletions(listener: () => void): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

export function cloudTaskDeletionsVersion(): number {
  return version;
}

export function useCloudChatDeleted(
  projectId: string | undefined,
  worktreeId: string | undefined,
  chatId: string | undefined,
): boolean {
  useSyncExternalStore(subscribeCloudTaskDeletions, cloudTaskDeletionsVersion);
  return (
    projectId !== undefined &&
    worktreeId !== undefined &&
    chatId !== undefined &&
    isCloudChatDeleted({ projectId, worktreeId }, chatId)
  );
}
