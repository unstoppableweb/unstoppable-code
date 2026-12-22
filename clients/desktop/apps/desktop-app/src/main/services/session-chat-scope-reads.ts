import { CanopyOperationError } from '@canopy/core-runtime';
import type { CoreChatRuntimeTurn } from '@canopy/protocol/canopy-core';
import type {
  ChatQueueUpdatedEvent,
  ChatStateSnapshot,
  ChatTabsFile,
} from '@canopy/desktop-shared/types';
import type { ChatReadSelection } from './chat-state-v2-backend';
import { isChatStateConstructionAdmitted } from './chat-state-construction-gate';
import { readChatTabsFile } from '../lib/chat-tabs-reader';

/**
 * A scope's live turn and queue facts as core-daemon reports them, when it
 * owns chats. Main's own chat state and queue services are never built then.
 */
export interface SessionDaemonChatScope {
  readonly runtimeByChatId: ChatStateSnapshot['runtimeByChatId'];
  readonly queue: readonly ChatQueueUpdatedEvent[];
  /** Each chat's canonical turn, when the daemon records one. */
  readonly turnByChatId: Readonly<Record<string, SessionChatTurn>>;
}

/**
 * A chat's canonical turn as a summary row renders it, from main's own turn
 * state or the daemon's `runtimeByChatId[id].turn` (CAN-9908).
 */
export type SessionChatTurn = CoreChatRuntimeTurn;

/** Main's reducer state in the same summary shape. */
export function sessionChatTurnFromState(
  turn:
    | {
        readonly phase: SessionChatTurn['phase'];
        readonly current?: { readonly startedAtMs: number };
        readonly background: {
          readonly managed: { readonly live: number; readonly queued: number };
          readonly native: readonly unknown[];
        };
      }
    | undefined,
): SessionChatTurn | undefined {
  if (!turn) return undefined;
  return {
    phase: turn.phase,
    ...(turn.phase === 'foreground' && turn.current
      ? { startedAtMs: turn.current.startedAtMs }
      : {}),
    background: {
      delegations: {
        live: turn.background.managed.live,
        queued: turn.background.managed.queued,
      },
      tasks: turn.background.native.length,
    },
  };
}

/** The background spinner's count (D15): delegations plus live tasks. */
export function sessionChatBackgroundTasks(turn: SessionChatTurn): number {
  const { delegations, tasks } = turn.background;
  return delegations.live + delegations.queued + tasks;
}

export interface SessionChatScopeRead {
  readonly tabsFile: ChatTabsFile;
  /** Present only when the daemon served the read (CAN-9908). */
  readonly daemon?: SessionDaemonChatScope;
}

// A chat is working while its turn runs; an awaited question pauses it.
const ACTIVE_DAEMON_STATUSES: ReadonlySet<string> = new Set([
  'starting',
  'streaming',
  'completing',
]);

export function daemonChatTurnActive(
  daemon: SessionDaemonChatScope,
  chatId: string,
): boolean {
  const status = daemon.runtimeByChatId[chatId]?.status;
  return status !== undefined && ACTIVE_DAEMON_STATUSES.has(status);
}

export function daemonChatQueue(
  daemon: SessionDaemonChatScope,
  chatId: string,
): ChatQueueUpdatedEvent | undefined {
  return daemon.queue.find((snapshot) => snapshot.chatId === chatId);
}

function daemonChatsUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: 'The desktop daemon is not reachable now.',
    details: { reason: 'host_unavailable' },
    retry: { kind: 'same_request', delayMs: 1_000 },
  });
}

/**
 * One chat scope for the session snapshot and the Cowork listings (CAN-9908).
 * While main owns chats this is its compatibility tabs read. Once the
 * compiled rows hand chats to core-daemon, main must not build its chat
 * state, so the scope comes from `core.chat.snapshot.get` through the
 * dispatcher's daemon port, with the daemon's turn and queue facts. A daemon
 * that is not reachable fails the read typed; there is no main fallback.
 */
export async function readSessionChatScope(
  projectId: string,
  worktreeId: string,
  selection?: ChatReadSelection,
): Promise<SessionChatScopeRead> {
  if (isChatStateConstructionAdmitted())
    return {
      tabsFile: await readChatTabsFile(projectId, worktreeId, selection),
    };
  // Lazy: the runtime imports the chat services that import this module.
  const [
    { getActiveDesktopRuntimeIfAccepting },
    { readDaemonChatScopeSnapshot },
    { desktopChatReader },
    { assertWorkflowChatScopeAccess },
  ] = await Promise.all([
    import('../canopy-runtime/desktop-runtime'),
    import('../canopy-runtime/core-chat-state-adapter'),
    import('../canopy-runtime/desktop-runtime-identity'),
    import('../pipeline-editor/workflow-scope-access'),
  ]);
  const runtime = getActiveDesktopRuntimeIfAccepting();
  // The installed daemon port marks the daemon read route. Read as that port
  // does, with its caller and its workflow scope guard before and after.
  if (!runtime?.daemonChatStatePort) throw daemonChatsUnavailable();
  await assertWorkflowChatScopeAccess(projectId, worktreeId);
  const { state, turnByChatId } = await readDaemonChatScopeSnapshot(
    runtime,
    { projectId, worktreeId },
    desktopChatReader('chat-state-port'),
  );
  await assertWorkflowChatScopeAccess(projectId, worktreeId);
  return {
    tabsFile: state.tabsFile,
    daemon: {
      runtimeByChatId: state.runtimeByChatId,
      queue: state.queue,
      turnByChatId,
    },
  };
}
