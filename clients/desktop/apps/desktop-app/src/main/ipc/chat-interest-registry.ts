import type { WebContents } from 'electron';
import type {
  ChatInterestChatRef,
  ChatInterestDeclaration,
  ChatInterestRunRef,
} from '@canopy/desktop-shared/types';
import {
  canonicalDaemonChatScope,
  resolveCoworkWorkspaceId,
} from '../lib/cowork-migration-map';
import { logMainProcessError } from '../lib/main-process-logging';
import { rendererContentsOf } from '../lib/renderer-surface';

type ChatInterestContents = Pick<WebContents, 'id' | 'isDestroyed'>;

type ChatInterestLookup = (
  contents: ChatInterestContents,
) => ChatInterestDeclaration | undefined;

interface ChatWindow<Contents extends ChatInterestContents> {
  isDestroyed(): boolean;
  readonly webContents: Contents;
}

interface RemoteChatWindows<Contents extends ChatInterestContents> {
  readonly isRemote: (contents: Contents) => boolean;
  readonly mayRead: (contents: Contents, chat: ChatInterestChatRef) => boolean;
}

let installedLookup: ChatInterestLookup | null = null;
type RunsEnteringInterestListener = (
  runs: readonly ChatInterestRunRef[],
) => void;

let installedRunsEnteringInterestListener: RunsEnteringInterestListener | null =
  null;

export function recordedChatInterest(
  contents: ChatInterestContents,
): ChatInterestDeclaration | undefined {
  return installedLookup?.(contents);
}

function chatRefKey(chat: ChatInterestChatRef): string {
  const { projectId, worktreeId, chatId } = canonicalDaemonChatScope(chat);
  return JSON.stringify([
    resolveCoworkWorkspaceId(projectId),
    worktreeId,
    chatId,
  ]);
}

export function isChatOnScreen<Contents extends ChatInterestContents>(
  windows: readonly (ChatWindow<Contents> | null)[],
  target: ChatInterestChatRef,
  { isRemote, mayRead }: RemoteChatWindows<Contents>,
): boolean | undefined {
  const targetKey = chatRefKey(target);
  const shows = (chats: ChatInterestDeclaration['focused']): boolean =>
    chats.some(({ chatId }) => chatId === target.chatId);
  const showsExactly = (chats: ChatInterestDeclaration['focused']): boolean =>
    chats.some((chat) => chatRefKey(chat) === targetKey);
  const own: ChatInterestDeclaration['focused'][] = [];
  for (const window of windows) {
    if (!window || window.isDestroyed() || window.webContents.isDestroyed())
      continue;
    const { webContents } = window;
    const { focused = [], warm = [] } =
      recordedChatInterest(rendererContentsOf(webContents)) ?? {};
    if (!isRemote(webContents)) own.push(focused.length > 0 ? focused : warm);
    else if (showsExactly(focused) && mayRead(webContents, target)) return true;
  }
  if (own.some(shows)) return true;
  return own.length === 0 || own.some((chats) => chats.length === 0)
    ? undefined
    : false;
}

const shownChatsListeners = new Set<() => void>();

export function onShownChatsChanged(listener: () => void): () => void {
  shownChatsListeners.add(listener);
  return (): void => {
    shownChatsListeners.delete(listener);
  };
}

export function notifyShownChatsChanged(): void {
  for (const listener of Array.from(shownChatsListeners)) {
    try {
      listener();
    } catch (error) {
      logMainProcessError('Shown chats listener failed', error);
    }
  }
}

export function installChatInterestLookup(
  lookup: ChatInterestLookup,
): () => void {
  installedLookup = lookup;
  return (): void => {
    if (installedLookup === lookup) installedLookup = null;
  };
}

export function installRunsEnteringInterestListener(
  listener: RunsEnteringInterestListener,
): () => void {
  installedRunsEnteringInterestListener = listener;
  return (): void => {
    if (installedRunsEnteringInterestListener === listener) {
      installedRunsEnteringInterestListener = null;
    }
  };
}

export function notifyRunsEnteringInterest(
  runs: readonly ChatInterestRunRef[],
): void {
  const listener = installedRunsEnteringInterestListener;
  if (!listener) return;
  try {
    listener(runs);
  } catch (error) {
    logMainProcessError('Chat interest listener failed', error);
  }
}
