import type { BrowserWindow } from 'electron';
import { flushHookChatNotices } from './hook-chat-notices';

export { holdHookChatNotices } from './hook-chat-notices';

type HookChatPlaceholderReplayer = (window: BrowserWindow | null) => void;
type Target = { projectId: string; worktreeId: string; chatId: string };
let waiting: ((target: Target) => boolean) | undefined;

export function isWaitingHookPlaceholder(target: Target): boolean {
  return waiting?.(target) ?? false;
}

let replayer: HookChatPlaceholderReplayer | null = null;

export function registerHookChatPlaceholderReplayer(
  next: HookChatPlaceholderReplayer,
  hasPlaceholder: (target: Target) => boolean,
): void {
  replayer = next;
  waiting = hasPlaceholder;
}

export function replayHookChatPlaceholders(window: BrowserWindow | null): void {
  flushHookChatNotices(window);
  replayer?.(window);
}
