import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime';
import type {
  CanopyCallerDescriptor,
  CanopyQueryResult,
  CoreChatRuntimeTurn,
} from '@canopy/protocol/canopy-core';
import type {
  ChatQueueUpdatedEvent,
  ChatStateSnapshot,
  ChatTabsFile,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import type { ChatReadSelection } from './chat-state-v2-backend';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import { refusalHasReason } from '../canopy-runtime/daemon-chat-refusal';
import type * as DaemonChatScopeReads from '../canopy-runtime/daemon-chat-scope-reads';
import { isChatStateConstructionAdmitted } from './chat-state-construction-gate';
import { readChatTabsFile } from '../lib/chat-tabs-reader';

export interface SessionDaemonChatScope {
  readonly runtimeByChatId: ChatStateSnapshot['runtimeByChatId'];
  readonly queue: readonly ChatQueueUpdatedEvent[];
  readonly turnByChatId: Readonly<Record<string, SessionChatTurn>>;
  readonly runningMessageIds?: Readonly<Record<string, string>>;
  readonly staleChatIds: ReadonlySet<string>;
  readonly archivedChatIds: ReadonlySet<string>;
  readonly queuedInputsByChatId?: Readonly<
    Record<string, readonly { queueId: string; inputId: string }[]>
  >;
}

export type SessionChatTurn = CoreChatRuntimeTurn;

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

export function sessionChatBackgroundTasks(turn: SessionChatTurn): number {
  const { delegations, tasks } = turn.background;
  return delegations.live + delegations.queued + tasks;
}

export interface SessionChatScopeRead {
  readonly tabsFile: ChatTabsFile;
  readonly daemon?: SessionDaemonChatScope;
}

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

async function storedPluginSelections(
  tabs: ChatTabsFile['tabs'],
  scope: { readonly projectId: string; readonly worktreeId: string },
): Promise<ChatTabsFile['tabs']> {
  const [{ withStoredPluginSelections }, { readHostedTurnSettings }] =
    await Promise.all([
      import('../canopy-runtime/daemon-chat-window-plugins'),
      import('../canopy-runtime/daemon-chat-hosted-turn-settings'),
    ]);
  return withStoredPluginSelections(tabs, scope, readHostedTurnSettings);
}

const UNREAD_KINDS: ReadonlySet<string> = new Set([
  'internal',
  'resource_exhausted',
]);

const unreadScopes = new WeakSet<object>();

const CAUSE_DEPTH = 6;

export function isUnreadSessionChatScope(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < CAUSE_DEPTH; depth += 1) {
    if (typeof current !== 'object' || current === null) return false;
    if (unreadScopes.has(current)) return true;
    current = 'cause' in current ? current.cause : undefined;
  }
  return false;
}

export async function readSessionChatScope(
  projectId: string,
  worktreeId: string,
  selection?: ChatReadSelection,
  options: {
    readonly withoutQuestions?: true;
    readonly pluginSelections?: boolean;
    readonly askOnce?: true;
  } = {},
): Promise<SessionChatScopeRead> {
  if (isChatStateConstructionAdmitted())
    return {
      tabsFile: await readChatTabsFile(projectId, worktreeId, selection),
    };
  const {
    state,
    tabsFile,
    turnByChatId,
    staleChatIds,
    queuedInputsByChatId,
    runningMessageIds,
  } = await readDaemonScope(
    projectId,
    worktreeId,
    async ({ readDaemonChatScopeState }, ...read) => {
      const scope = await readDaemonChatScopeState(
        ...read,
        options.withoutQuestions,
        options.askOnce,
      );
      const stored = scope.state.tabsFile;
      return {
        ...scope,
        tabsFile: options.pluginSelections
          ? {
              ...stored,
              tabs: await storedPluginSelections(stored.tabs, {
                projectId,
                worktreeId,
              }),
            }
          : stored,
      };
    },
  );
  return {
    tabsFile,
    daemon: {
      runtimeByChatId: state.runtimeByChatId,
      queue: state.queue,
      turnByChatId,
      staleChatIds,
      archivedChatIds: new Set(state.archives.map(({ chatId }) => chatId)),
      queuedInputsByChatId,
      ...(runningMessageIds && { runningMessageIds }),
    },
  };
}

async function readDaemonScope<Result>(
  projectId: string,
  worktreeId: string,
  read: (
    readers: typeof DaemonChatScopeReads,
    dispatcher: Pick<DesktopCanopyDispatcher, 'query'> | undefined,
    scope: { projectId: string; worktreeId: string },
    caller: CanopyCallerDescriptor,
  ) => Promise<Result>,
): Promise<Result> {
  const [
    { getActiveDesktopRuntimeIfAccepting },
    readers,
    { desktopChatReader },
    { assertWorkflowChatScopeAccess },
  ] = await Promise.all([
    import('../canopy-runtime/desktop-runtime'),
    import('../canopy-runtime/daemon-chat-scope-reads'),
    import('../canopy-runtime/desktop-runtime-identity'),
    import('../pipeline-editor/workflow-scope-access'),
  ]);
  const runtime = getActiveDesktopRuntimeIfAccepting();
  if (!runtime) throw daemonChatsUnavailable();
  await assertWorkflowChatScopeAccess(projectId, worktreeId);
  const result = await read(
    readers,
    runtime.daemonChatStatePort ? runtime : undefined,
    { projectId, worktreeId },
    desktopChatReader('chat-state-port'),
  ).catch((error: unknown) => {
    if (
      (error instanceof CanopyClientError ||
        error instanceof CanopyOperationError) &&
      (UNREAD_KINDS.has(error.payload.kind) ||
        refusalHasReason(error.payload, 'workspace_manifest_unreadable'))
    )
      unreadScopes.add(error);
    throw error;
  });
  await assertWorkflowChatScopeAccess(projectId, worktreeId);
  return result;
}

export function readDaemonChatTurns(
  projectId: string,
  worktreeId: string,
): Promise<SessionDaemonChatScope['turnByChatId']> {
  return readDaemonScope(
    projectId,
    worktreeId,
    ({ readDaemonChatScopeTurns }, ...read) =>
      readDaemonChatScopeTurns(...read),
  );
}

export function readDaemonChatRuntimes(
  projectId: string,
  worktreeId: string,
  signal: AbortSignal,
): Promise<CanopyQueryResult<'core.chat.snapshot.get'>['runtimeByChatId']> {
  return readDaemonScope(
    projectId,
    worktreeId,
    ({ readDaemonChatScopeRuntimes }, ...read) =>
      readDaemonChatScopeRuntimes(...read, signal),
  );
}

export interface SessionChatIds {
  readonly live: ReadonlyArray<{
    readonly id: string;
    readonly kind?: 'chat' | 'file';
  }>;
  readonly archived?: ReadonlySet<string>;
}

export async function readSessionChatIds(
  projectId: string,
  worktreeId: string,
): Promise<SessionChatIds> {
  if (isChatStateConstructionAdmitted())
    return { live: (await readChatTabsFile(projectId, worktreeId)).tabs };
  return readDaemonScope(
    projectId,
    worktreeId,
    ({ readDaemonChatScopeIds }, ...read) => readDaemonChatScopeIds(...read),
  );
}

export async function readSessionChatSettings(
  projectId: string,
  worktreeId: string,
  chatId: string,
): Promise<PersistedChatTab | undefined> {
  if (isChatStateConstructionAdmitted())
    return (await readChatTabsFile(projectId, worktreeId)).tabs.find(
      ({ id }) => id === chatId,
    );
  return readDaemonScope(
    projectId,
    worktreeId,
    ({ readDaemonChatScopeTab }, ...read) =>
      readDaemonChatScopeTab(...read, chatId),
  );
}

export async function isSessionChatArchived(
  projectId: string,
  worktreeId: string,
  chatId: string,
): Promise<boolean> {
  if (!isChatStateConstructionAdmitted()) {
    const { archived } = await readSessionChatIds(projectId, worktreeId);
    return archived?.has(chatId) === true;
  }
  const { readChatArchivesFile } = await import('../lib/chat-archives');
  const { archived } = await readChatArchivesFile(projectId, worktreeId, {
    chatIds: [],
  });
  return archived.some(({ tab }) => tab.id === chatId);
}

export async function readSessionArchivedChatIds(
  projectId: string,
  worktreeId: string,
): Promise<ReadonlySet<string>> {
  if (!isChatStateConstructionAdmitted()) {
    const { archived } = await readSessionChatIds(projectId, worktreeId);
    if (!archived) throw daemonChatsUnavailable();
    return archived;
  }
  const { readChatArchivesFile } = await import('../lib/chat-archives');
  const { archived } = await readChatArchivesFile(projectId, worktreeId);
  return new Set(archived.map(({ tab }) => tab.id));
}
