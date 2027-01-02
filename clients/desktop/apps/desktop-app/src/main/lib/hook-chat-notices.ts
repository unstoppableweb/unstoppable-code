import type { BrowserWindow } from 'electron';
import { getHookTriggerDisplayName } from '@canopy/desktop-shared/hooks';
import type { HookChatStartNoticeEvent } from '@canopy/desktop-shared/lib/hook-chat-start-notice';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { sendToWindow } from './window-send';

export type HookChatStartProblem =
  | 'not_started'
  | 'prompt_not_run'
  | 'prompt_missing'
  | 'unknown'
  | 'unconfirmed';

export interface HookChatNoticeTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly triggerName: string;
  readonly queueId?: string;
}

let windowReady = false;
const waitingForWindow: (() => void)[] = [];
const held: HookChatStartNoticeEvent[] = [];

export function hookChatProblemMessage(
  triggerName: string,
  problem: HookChatStartProblem,
  reason: string,
): string {
  const hook = `"${getHookTriggerDisplayName(triggerName)}" hook`;
  if (problem === 'prompt_missing')
    return `The chat for the ${hook} opened, but its prompt is missing. The app won't retry it. Check the chat before running the hook again.`;
  if (problem === 'unconfirmed')
    return [
      `Couldn't confirm whether the chat for the ${hook} started.`,
      'The app is still settling it, and if the app closes first, it may start when it opens again.',
      "Don't run it again yet.",
    ].join(' ');
  if (problem === 'unknown')
    return [
      `The chat for the ${hook} may have started.`,
      reason.replace(/, so (?:it|the queued work) was not run\.$/, '.'),
      'Check the chats here before you run it again.',
    ]
      .filter(Boolean)
      .join(' ');
  return problem === 'prompt_not_run'
    ? `The chat for the ${hook} opened, but its prompt didn't run. ${reason}`
    : `Couldn't start the chat for the ${hook}. ${reason}`;
}

export function reportHookChatProblem(
  window: BrowserWindow | null,
  target: HookChatNoticeTarget,
  problem: HookChatStartProblem,
  reason: string,
): void {
  const { projectId, worktreeId, chatId, triggerName, queueId } = target;
  if (queueId !== undefined)
    sendToWindow(window, IPC_CHANNELS.chatHookQueueRemoved, {
      projectId,
      worktreeId,
      chatId,
      queueId,
    });
  const message = hookChatProblemMessage(triggerName, problem, reason);
  const event: HookChatStartNoticeEvent = {
    projectId,
    worktreeId,
    hook: {
      hookKey: `hook-chat:${chatId}`,
      triggerName,
      label: getHookTriggerDisplayName(triggerName),
      actions: [],
      target: 'project',
    },
    result: {
      success: false,
      exitCode: null,
      output: message,
      timedOut: false,
      durationMs: 0,
    },
    hookChatStartNotice: message,
  };
  if (!windowReady || !sendToWindow(window, IPC_CHANNELS.hookComplete, event))
    held.push(event);
}

export function holdHookChatNotices(): void {
  windowReady = false;
}

export function whenHookChatNoticesShow(): Promise<void> {
  return windowReady
    ? Promise.resolve()
    : new Promise((resolve) => waitingForWindow.push(resolve));
}

export function flushHookChatNotices(window: BrowserWindow | null): void {
  windowReady = true;
  for (const resolve of waitingForWindow.splice(0)) resolve();
  while (held.length > 0) {
    if (!sendToWindow(window, IPC_CHANNELS.hookComplete, held[0])) return;
    held.shift();
  }
}
