import { CanopyOperationError } from '@canopy/core-runtime';
import type { ChatQueueWorktreeDeletion } from '@canopy/core-runtime/node/chat/queue/chat-queue-service';
import { revokeScopeChatSecrets } from '../agent-secrets/lifecycle';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  getChatQueueService,
  isMainChatQueueAdmitted,
} from '../services/chat-queue-service';
import { getAdmittedChatStateService } from '../services/chat-state-service';
import { readDaemonChatQueueSnapshot } from './daemon-chat-live-turns-route';
import {
  chatScopeWritesUnservedError,
  createChatScopeRoute,
  daemonServesChatScope,
  type ChatScopeRoute,
} from './daemon-chat-scope-route';
import { daemonOnly } from './daemon-chat-session';
import { runWithChatScopeFenceHold } from './chat-scope-fence-hold';

/*
 * CAN-9199 CQ-2c-0: the chat queue half of a Work Entry or worktree
 * deletion, and (CAN-9908, below) the chat storage half of a worktree's data
 * cleanup and a plan's cleanup. It lives apart from
 * daemon-chat-scope-route.ts because it reads main's chat queue, and the
 * queue service reaches ChatStateService, which imports the scope route:
 * kept there, the route and the queue service would import each other.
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

/*
 * CAN-9908: the chat half of a worktree's data cleanup and a plan's cleanup,
 * on whichever process writes the scope's chats.
 *
 * - While Electron main builds its chat state service (chats in process),
 *   both calls are that service's own `runWithScopeDeletion` and
 *   `deleteScope`, as before.
 * - Once the compiled rows hand chats to the daemon, main builds no chat
 *   state service (chat-state-construction-gate.ts), so neither call can
 *   reach one. For a scope the daemon serves, the cleanup runs inside the
 *   daemon's `service` fence (`core.chat.scope.deletion.*`, which closes the
 *   daemon's chat admission and drains it) and the chats go by the daemon's
 *   fenced wipe, as ChatStateService does under the daemon route; the
 *   scope's chat secrets stay in main and are revoked here once the wipe is
 *   confirmed.
 * - A scope the daemon does not serve (plan explore, the app's own scopes,
 *   a workspace whose type no chat host serves) has no chat writer at all
 *   under the daemon route: nothing can write its chats, so there is no
 *   admission to close and the cleanup runs unfenced, while its chats
 *   cannot be removed and `deleteScope` refuses typed
 *   (`scope_writes_unserved`) before any write.
 *
 * A workspace scope main's registry has not decided yet refuses retryably
 * (`chatScopeOwnerUnresolvedError`) before any fence, as the scope route does.
 */

export interface ChatScopeDeletion {
  /**
   * Runs `operation` with the scope's chat writes closed. Under the daemon
   * route the service fence's complete commits the scope's queue deletion,
   * discarding its queued sends (CQ-2c-0); `shouldCommit` answering false
   * aborts the fence instead, for an operation that decided to keep the
   * scope (CAN-6995). `keepAlive` renews the daemon fence for the whole
   * operation and makes it the operation's ambient hold, so a destructive
   * step first proves it is still held (`assertChatScopeFenceHeld`).
   */
  runWithScopeDeletion<T>(
    scope: ScopeKey,
    operation: () => Promise<T>,
    options?: {
      readonly shouldCommit?: () => boolean;
      readonly keepAlive?: boolean;
    },
  ): Promise<T>;
  /**
   * Runs `operation` with the scope's chat command admission closed and
   * drained, without holding its repository (CAN-4737: a W5 worktree
   * removal's `withScopeDeletion`). In process it is the service's own
   * `runWithScopeDeletionLifecycle`; under the daemon route it is the
   * daemon's `service` fence for a scope the daemon serves, begun with the
   * scope's live turns torn down and kept alive for the whole operation
   * (CAN-9908 fix round 1), and unfenced for a scope nothing writes, as
   * {@link runWithScopeDeletion} is.
   */
  runWithScopeDeletionLifecycle<T>(
    scope: ScopeKey,
    operation: () => Promise<T>,
  ): Promise<T>;
  /** Removes every chat of the scope and its storage. */
  deleteScope(scope: ScopeKey): Promise<void>;
  /**
   * CAN-9908 fix round 1 (S-I3): refuses, typed and with no I/O, a scope
   * {@link deleteScope} would refuse (`scope_writes_unserved`): no chat state
   * service in process and a scope the daemon does not serve. A caller that
   * removes anything the chats reference first (a plan row) runs this
   * before that removal, so the refusal keeps both.
   */
  assertScopeDeletable(scope: ScopeKey): void;
  /**
   * Whether this scope's deletion runs on core-daemon: no chat state service
   * in process and a scope the daemon serves. There {@link deleteScope}
   * opens its own service and storage fences, so a caller already inside
   * {@link runWithScopeDeletionLifecycle} runs its deletion step without
   * another service fence (as code review retirement did before CAN-9909).
   * Absent: false.
   */
  routesToDaemon?(scope: ScopeKey): boolean;
}

export interface ChatScopeDeletionOptions {
  /** The daemon scope route; tests inject one. */
  readonly route?: () => ChatScopeRoute;
  /** Revokes a wiped scope's chat secrets; tests inject it. */
  readonly revokeScopeSecrets?: (scope: ScopeKey) => Promise<void>;
}

export function createChatScopeDeletion(
  options: ChatScopeDeletionOptions = {},
): ChatScopeDeletion {
  let route: ChatScopeRoute | undefined;
  const scopeRoute = (): ChatScopeRoute =>
    (route ??= options.route?.() ?? createChatScopeRoute());
  const revokeSecrets = options.revokeScopeSecrets ?? revokeScopeChatSecrets;

  const routedDeleteScope = async (
    target: ChatScopeRoute,
    scope: ScopeKey,
  ): Promise<void> => {
    // ChatStateService.deleteScope under the daemon route: the wipe inside
    // the daemon's service fence. Once the daemon confirms the wipe, the
    // chats and their queued sends are gone, so a failed end of the service
    // fence stays a diagnostic and the secrets still go.
    let wiped = false;
    try {
      await target.withFence(scope, 'service', async () => {
        await target.wipe(scope);
        wiped = true;
      });
    } catch (error) {
      if (!wiped) throw error;
      logMainProcessWarn(
        '[chat-scope-deletion] Ending the service fence after a confirmed scope wipe failed',
        error,
      );
    } finally {
      if (wiped) await revokeSecrets(scope);
    }
  };

  return {
    async runWithScopeDeletion(scope, operation, options = {}) {
      const service = getAdmittedChatStateService();
      if (service) return service.runWithScopeDeletion(scope, operation);
      const target = scopeRoute();
      if (!target.isDaemon(scope)) return operation();
      return options.keepAlive === true
        ? target.withFence(
            scope,
            'service',
            (hold) => runWithChatScopeFenceHold(hold, operation),
            {
              keepAlive: true,
              ...(options.shouldCommit
                ? { shouldCommit: options.shouldCommit }
                : {}),
            },
          )
        : target.withFence(
            scope,
            'service',
            operation,
            options.shouldCommit ? { shouldCommit: options.shouldCommit } : {},
          );
    },
    async runWithScopeDeletionLifecycle(scope, operation) {
      const service = getAdmittedChatStateService();
      if (service)
        return service.runWithScopeDeletionLifecycle(scope, operation);
      const target = scopeRoute();
      if (!target.isDaemon(scope)) return operation();
      // CAN-9908 fix round 1 (M-I1, S-I1, S-I2): the begin closes the
      // daemon's admission, stops the scope's live turns there and waits for
      // them to settle, and only then holds the fence; the fence is renewed
      // for the whole removal, and every destructive step of the removal
      // first proves it is still held (chat-scope-fence-hold.ts).
      return target.withFence(
        scope,
        'service',
        (hold) => runWithChatScopeFenceHold(hold, operation),
        { teardownLiveTurns: true, keepAlive: true },
      );
    },
    async deleteScope(scope) {
      const service = getAdmittedChatStateService();
      if (service) return service.deleteScope(scope);
      const target = scopeRoute();
      if (!target.isDaemon(scope)) throw chatScopeWritesUnservedError();
      await routedDeleteScope(target, scope);
    },
    assertScopeDeletable(scope) {
      if (getAdmittedChatStateService()) return;
      if (!scopeRoute().isDaemon(scope)) throw chatScopeWritesUnservedError();
    },
    routesToDaemon(scope) {
      return !getAdmittedChatStateService() && scopeRoute().isDaemon(scope);
    },
  };
}

let chatScopeDeletion: ChatScopeDeletion | undefined;

/** The process-wide {@link ChatScopeDeletion} over the compiled scope route. */
export function getChatScopeDeletion(): ChatScopeDeletion {
  return (chatScopeDeletion ??= createChatScopeDeletion());
}

/** Installs `next` (or drops the instance) for a test. */
export function setChatScopeDeletionForTests(next?: ChatScopeDeletion): void {
  chatScopeDeletion = next;
}
