import { AsyncLocalStorage } from 'node:async_hooks';
import type { ArchiveChatCapture } from './daemon-chat-scope-route-helpers';

export interface AmbientChatScopeFenceHold {
  assertHeld(): Promise<void>;
  readonly captureArchivedContainer?: ArchiveChatCapture;
}

const holds = new AsyncLocalStorage<AmbientChatScopeFenceHold>();

export function runWithChatScopeFenceHold<T>(
  hold: AmbientChatScopeFenceHold,
  operation: () => Promise<T>,
): Promise<T> {
  return holds.run(hold, operation);
}

export function assertChatScopeFenceHeld(): Promise<void> | undefined {
  return holds.getStore()?.assertHeld();
}

export function ambientArchivedContainerCapture():
  | AmbientChatScopeFenceHold['captureArchivedContainer']
  | undefined {
  return holds.getStore()?.captureArchivedContainer;
}
