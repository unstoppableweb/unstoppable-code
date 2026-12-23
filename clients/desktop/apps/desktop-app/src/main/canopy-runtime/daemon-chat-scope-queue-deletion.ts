import { CanopyOperationError } from '@canopy/core-runtime';
import type { ChatQueueWorktreeDeletion } from '@canopy/core-runtime/node/chat/queue/chat-queue-service';
import {
  getChatQueueService,
  isMainChatQueueAdmitted,
} from '../services/chat-queue-service';
import { readDaemonChatQueueSnapshot } from './daemon-chat-live-turns-route';
import {
  createChatScopeRoute,
  daemonServesChatScope,
} from './daemon-chat-scope-route';
import { daemonOnly } from './daemon-chat-session';

/*
 * CAN-9199 CQ-2c-0: the chat queue half of a Work Entry or worktree
 * deletion. It lives apart from daemon-chat-scope-route.ts because it reads
 * main's chat queue, and the queue service reaches ChatStateService, which
 * imports the scope route: kept there, the route and the queue service
 * would import each other.
 */

type ScopeKey = { readonly projectId: string; readonly worktreeId: string };

/** Why a scope's queue fence is refused under the daemon route (CQ-2c-0). */
export const CHAT_SCOPE_QUEUE_UNSERVED_REASON = 'scope_queue_unserved';

const DAEMON_FENCED_QUEUE_DELETION: ChatQueueWorktreeDeletion = Object.freeze({
  commit: (): void => undefined,
  rollback: (): void => undefined,
});

/**
 * CAN-9199 CQ-2c-0: the chat queue half of a Work Entry or worktree
 * deletion. In process, main's own queue freezes the scope as before. Under
 * the daemon route main holds no queue (CQ-1): a scope the daemon serves is
 * fenced by the daemon's `core.chat.scope.deletion.*` fence its caller takes
 * (`runWithScopeDeletionLifecycle` / `runWithScopeDeletion`), and that fence
 * freezes the daemon queue's half of the scope, discarding its queued sends
 * when the fence completes (chat-host-scope.ts `queueDeletion`), so main has
 * nothing to freeze or commit here. Until S27b, ChatStateService refuses
 * those fences for such a scope (`scope_writes_unserved`) before this runs.
 * Any other scope has no daemon queue yet (Ruling 19:57 Q1, CAN-9909 8a-H),
 * so its deletion is refused typed before any teardown.
 */
export function beginChatQueueScopeDeletion(
  scope: ScopeKey,
): ChatQueueWorktreeDeletion {
  assertChatQueueScopeDeletable(scope);
  if (isMainChatQueueAdmitted())
    return getChatQueueService().beginWorktreeDeletion(
      scope.projectId,
      scope.worktreeId,
    );
  return DAEMON_FENCED_QUEUE_DELETION;
}

/**
 * CAN-9199 CQ-2c-0: refuses, typed and with no I/O, a deletion whose chat
 * queue half {@link beginChatQueueScopeDeletion} would refuse. A caller that
 * tears anything down first (a Work Entry delete disposes the entry's browser
 * views) runs this before that teardown, so the refusal comes first.
 */
export function assertChatQueueScopeDeletable(scope: ScopeKey): void {
  if (isMainChatQueueAdmitted() || daemonServesChatScope(scope)) return;
  throw new CanopyOperationError({
    kind: 'capability_unavailable',
    message:
      'Removing these chats is not available from the background service yet.',
    details: { reason: CHAT_SCOPE_QUEUE_UNSERVED_REASON },
    retry: { kind: 'never' },
  });
}

/**
 * CAN-9913 7.11bq: a scope's queued sends on core-daemon, a fenced scope's
 * frozen rows included. A daemon that cannot answer throws typed; nothing
 * reads main's queue.
 */
export async function countDaemonScopeQueue(scope: ScopeKey): Promise<number> {
  const snapshots = await readDaemonChatQueueSnapshot(scope);
  // Only an unselected platform reads in process: fail closed, never count 0.
  if (snapshots === null) throw daemonOnly('core.chat.queue.snapshot.get');
  return snapshots.reduce((sum, { queue }) => sum + queue.length, 0);
}

/**
 * CAN-9913 7.11bq: holds a scope's daemon queue for a Bot archive under a
 * `service` scope deletion fence (`withFence`, nothing written inside it),
 * which freezes its queued sends and admits no new turn there. Resolves once
 * the fence is held, to its release: `true` completes the fence (the daemon
 * discards the sends), `false` aborts it (they stay). A begin the daemon
 * refuses (a live turn of the scope, another build) or cannot receive
 * rejects typed, with no fence left.
 */
export async function holdDaemonScopeQueue(
  scope: ScopeKey,
): Promise<(commit: boolean) => Promise<void>> {
  // Rejects the held operation so `withFence` aborts the fence.
  const released = new Error();
  let held!: () => void;
  let settle!: (commit: boolean) => void;
  const begun = new Promise<void>((resolve) => {
    held = resolve;
  });
  const fence = createChatScopeRoute().withFence(scope, 'service', () => {
    held();
    return new Promise<void>((resolve, reject) => {
      settle = (commit): void => (commit ? resolve() : reject(released));
    });
  });
  await Promise.race([begun, fence]);
  return (commit) => {
    settle(commit);
    return fence.catch((error: unknown) => {
      if (error !== released) throw error;
    });
  };
}
