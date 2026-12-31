import { CanopyOperationError } from '@canopy/core-runtime';
import type { ChatQueueWorktreeDeletion } from '@canopy/core-runtime/node/chat/queue/chat-queue-service';
import { revokeScopeChatSecrets } from '../agent-secrets/lifecycle';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { deleteLegacyPlanExploreScope } from '../lib/plan-explore-legacy-scope';
import {
  getChatQueueService,
  isMainChatQueueAdmitted,
} from '../services/chat-queue-service';
import { getAdmittedChatStateService } from '../services/chat-state-service';
import { readDaemonChatQueue } from './daemon-chat-live-turns-route';
import {
  chatScopeWritesUnservedError,
  createChatScopeRoute,
  daemonServesChatScope,
  type ChatScopeRoute,
} from './daemon-chat-scope-route';
import { daemonOnly } from './daemon-chat-session';
import { readDaemonChatActiveSessions } from './daemon-chat-sessions-route';
import { runWithChatScopeFenceHold } from './chat-scope-fence-hold';
import { withRemovalFence } from './unattended-removal';

type ScopeKey = { readonly projectId: string; readonly worktreeId: string };

export const CHAT_SCOPE_QUEUE_UNSERVED_REASON = 'scope_queue_unserved';

const DAEMON_FENCED_QUEUE_DELETION: ChatQueueWorktreeDeletion = Object.freeze({
  commit: (): void => undefined,
  rollback: (): void => undefined,
});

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

export async function countDaemonScopeQueue(scope: ScopeKey): Promise<number> {
  const read = await readDaemonChatQueue(scope);
  if (read === null) throw daemonOnly('core.chat.queue.snapshot.get');
  if (read.unreadChatIds.length > 0)
    throw new CanopyOperationError({
      kind: 'unavailable',
      message:
        'The queued messages of a chat could not be read: its last turn is not settled yet, or another operation holds these chats. Try again.',
      details: { reason: 'queue_unread', chatIds: [...read.unreadChatIds] },
      retry: { kind: 'same_request' },
    });
  return read.snapshots.reduce(
    (sum, { queue, waitingDelegationIds }) =>
      sum +
      queue.length +
      Math.max(waitingDelegationIds?.length ?? 0, queue.length === 0 ? 1 : 0),
    0,
  );
}

export async function daemonScopeTurnChats(
  scope: ScopeKey,
): Promise<readonly string[]> {
  const active = await readDaemonChatActiveSessions(scope);
  if (active === null) throw daemonOnly('core.chat.sessions.active.list');
  return active.activeChatIds;
}

function isTurnLiveRefusal(error: unknown): boolean {
  if (!(error instanceof CanopyOperationError)) return false;
  const details: unknown = error.payload.details;
  return (
    typeof details === 'object' &&
    details !== null &&
    'reason' in details &&
    details.reason === 'turn_live'
  );
}

export async function daemonScopeRunsTurn(scope: ScopeKey): Promise<boolean> {
  if ((await daemonScopeTurnChats(scope)).length === 0) return false;
  try {
    await createChatScopeRoute().withFence(
      scope,
      'service',
      () => Promise.resolve(),
      { shouldCommit: () => false },
    );
    return false;
  } catch (error) {
    if (isTurnLiveRefusal(error)) return true;
    throw error;
  }
}

export async function holdDaemonScopeQueue(
  scope: ScopeKey,
): Promise<(commit: boolean) => Promise<void>> {
  const released = new Error();
  let held!: () => void;
  let settle!: (commit: boolean) => void;
  const begun = new Promise<void>((resolve) => {
    held = resolve;
  });
  const fence = createChatScopeRoute().withFence(
    scope,
    'service',
    () => {
      held();
      return new Promise<void>((resolve, reject) => {
        settle = (commit): void => (commit ? resolve() : reject(released));
      });
    },
    { teardownLiveTurns: true },
  );
  await Promise.race([begun, fence]);
  return (commit) => {
    settle(commit);
    return fence.catch((error: unknown) => {
      if (error !== released) throw error;
    });
  };
}

export async function discardDaemonScopeQueue(
  scope: ScopeKey,
  assertWanted: () => Promise<void>,
): Promise<void> {
  await assertWanted();
  await createChatScopeRoute().withFence(scope, 'service', assertWanted);
  if ((await countDaemonScopeQueue(scope)) > 0)
    throw new CanopyOperationError({
      kind: 'unavailable',
      message:
        'The queued messages could not be cleared: another operation holds these chats. Try again.',
      details: { reason: 'queue_still_held' },
      retry: { kind: 'same_request' },
    });
}

export interface ChatScopeDeletion {
  runWithScopeDeletion<T>(
    scope: ScopeKey,
    operation: () => Promise<T>,
    options?: {
      readonly shouldCommit?: () => boolean;
      readonly keepAlive?: boolean;
    },
  ): Promise<T>;
  runWithScopeDeletionLifecycle<T>(
    scope: ScopeKey,
    operation: () => Promise<T>,
  ): Promise<T>;
  deleteScope(scope: ScopeKey): Promise<void>;
  assertScopeDeletable(scope: ScopeKey): void;
  routesToDaemon?(scope: ScopeKey): boolean;
}

export interface ChatScopeDeletionOptions {
  readonly route?: () => ChatScopeRoute;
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
      if (wiped) {
        const { forgetMainHostedChats } =
          await import('./daemon-chat-provider-event-route');
        forgetMainHostedChats(scope);
        await revokeSecrets(scope);
      }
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
      return withRemovalFence(scope, operation, (fenced, teardownLiveTurns) =>
        target.withFence(
          scope,
          'service',
          (hold) => runWithChatScopeFenceHold(hold, fenced),
          { teardownLiveTurns, keepAlive: true },
        ),
      );
    },
    async deleteScope(scope) {
      const service = getAdmittedChatStateService();
      if (service) return service.deleteScope(scope);
      const target = scopeRoute();
      if (target.isDaemon(scope)) return routedDeleteScope(target, scope);
      if (!(await deleteLegacyPlanExploreScope(scope)))
        throw chatScopeWritesUnservedError();
      await revokeSecrets(scope);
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

export function getChatScopeDeletion(): ChatScopeDeletion {
  return (chatScopeDeletion ??= createChatScopeDeletion());
}

export function setChatScopeDeletionForTests(next?: ChatScopeDeletion): void {
  chatScopeDeletion = next;
}
