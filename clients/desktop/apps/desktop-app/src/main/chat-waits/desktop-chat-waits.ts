import {
  ChatWaitLifecycle,
  type ChatWaitNoClientMode,
} from '@canopy/core-runtime/node/agent/waits/chat-wait-lifecycle';
import { logMainProcessWarn } from '../lib/main-process-logging';

export interface DesktopChatWaitPresenceSource {
  getMainWindow(): { isDestroyed(): boolean } | null;
  remoteControllerAttached?(): boolean;
}

let presenceSource: DesktopChatWaitPresenceSource | null = null;
let lifecycle: ChatWaitLifecycle | null = null;
let noClientModeForTest: ChatWaitNoClientMode | undefined;

export function setDesktopChatWaitPresence(
  source: DesktopChatWaitPresenceSource | null,
): void {
  presenceSource = source;
}

export function getDesktopChatWaits(): ChatWaitLifecycle {
  lifecycle ??= new ChatWaitLifecycle({
    presence: {
      attached: (): boolean => {
        const source = presenceSource;
        if (!source) return false;
        const window = source.getMainWindow();
        return (
          (window !== null && !window.isDestroyed()) ||
          source.remoteControllerAttached?.() === true
        );
      },
    },
    ...(noClientModeForTest !== undefined
      ? { noClientMode: noClientModeForTest }
      : {}),
    onError: (error, context): void =>
      logMainProcessWarn(`[chat-waits] ${context} failed`, error),
  });
  return lifecycle;
}

export function isChatClientPresenceAttached(): boolean {
  const source = presenceSource;
  if (!source) return false;
  const win = source.getMainWindow();
  return (
    (win !== null && !win.isDestroyed()) ||
    source.remoteControllerAttached?.() === true
  );
}

export function resetDesktopChatWaitsForTest(options?: {
  noClientMode?: ChatWaitNoClientMode;
}): void {
  lifecycle = null;
  noClientModeForTest = options?.noClientMode;
}
