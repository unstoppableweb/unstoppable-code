import { AsyncLocalStorage } from 'node:async_hooks';
import type { ArchiveChatCapture } from './daemon-chat-scope-route-helpers';

/*
 * CAN-9908 fix round 1 (S-I2): the daemon fence a W5 worktree removal holds
 * for its whole callback (ChatScopeDeletion.runWithScopeDeletionLifecycle),
 * ambient to that callback, so every destructive step it runs
 * (w5-destructive-recovery.ts `destructiveStep`) first proves the fence is
 * still held and stops before its effect when it is not. Outside such a
 * callback there is no hold and the check passes. Kept apart from the scope
 * route so the destructive step runner imports nothing that reaches the
 * daemon client.
 */

/** What the check needs of a held fence (daemon-chat-scope-route.ts). */
export interface AmbientChatScopeFenceHold {
  assertHeld(): Promise<void>;
  /**
   * CAN-9912 L6: captures the fenced scope's chats into its archived
   * container on core-daemon, inside the held fence
   * (`ChatScopeFenceHold.captureArchivedContainer`).
   */
  readonly captureArchivedContainer?: ArchiveChatCapture;
}

const holds = new AsyncLocalStorage<AmbientChatScopeFenceHold>();

/** Runs `operation` with `hold` as its ambient fence hold. */
export function runWithChatScopeFenceHold<T>(
  hold: AmbientChatScopeFenceHold,
  operation: () => Promise<T>,
): Promise<T> {
  return holds.run(hold, operation);
}

/**
 * The ambient removal's fence check: a promise that rejects, with the
 * daemon's typed failure, when its fence is no longer held. Undefined
 * outside such a removal, so a caller there adds no await at all.
 */
export function assertChatScopeFenceHeld(): Promise<void> | undefined {
  return holds.getStore()?.assertHeld();
}

/**
 * CAN-9912 L6: the ambient removal's archive capture on core-daemon, or
 * undefined outside a removal that holds a daemon fence (chats in process,
 * where main's own capture runs as before).
 */
export function ambientArchivedContainerCapture():
  | AmbientChatScopeFenceHold['captureArchivedContainer']
  | undefined {
  return holds.getStore()?.captureArchivedContainer;
}
