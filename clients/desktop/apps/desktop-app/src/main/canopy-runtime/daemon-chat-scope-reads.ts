import type {
  CanopyCallerDescriptor,
  CanopyQueryResult,
  CoreChatRuntimeTurn,
} from '@canopy/protocol/canopy-core';
import type {
  ChatStateSnapshot,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { CODE_REVIEW_CHAT_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { daemonChatSnapshot, unloadedTab } from './daemon-chat-view';
import type { DesktopCanopyDispatcher } from './desktop-runtime';
import { readRepeatingWhileBusy } from './service-overload-repeat';

type DaemonChatScopeDispatcher =
  | Pick<DesktopCanopyDispatcher, 'query'>
  | undefined;

async function qualifyReviewScope(projectId: string): Promise<void> {
  if (projectId !== CODE_REVIEW_CHAT_PROJECT_ID) return;
  const { ensureCodeReviewNamespaceQualification } =
    await import('../lib/code-review-storage-admission');
  await ensureCodeReviewNamespaceQualification();
}

async function queryDaemonChatScope(
  dispatcher: DaemonChatScopeDispatcher,
  scope: { projectId: string; worktreeId: string },
  caller: CanopyCallerDescriptor,
  signal?: AbortSignal,
): Promise<CanopyQueryResult<'core.chat.snapshot.get'>> {
  await qualifyReviewScope(scope.projectId);
  const params = {
    scope: { workspaceId: scope.projectId, worktreeId: scope.worktreeId },
  };
  if (dispatcher)
    return dispatcher.query('core.chat.snapshot.get', params, {
      caller,
      ...(signal === undefined ? {} : { signal }),
    });
  const [
    { readChatOnDaemon, onDaemonSession },
    { runWithWorkflowScopeAccess },
    { refuseUnservedChatReader },
  ] = await Promise.all([
    import('./daemon-chat-route'),
    import('../pipeline-editor/workflow-scope-access'),
    import('./daemon-routable-caller'),
  ]);
  refuseUnservedChatReader('core.chat.snapshot.get', caller);
  return readChatOnDaemon(
    runWithWorkflowScopeAccess,
    'core.chat.snapshot.get',
    params,
    {
      caller,
      requestId: crypto.randomUUID(),
      metadata: {},
      signal: signal ?? new AbortController().signal,
    },
    onDaemonSession('core.chat.snapshot.get'),
  );
}

export async function readDaemonChatScopeIds(
  dispatcher: DaemonChatScopeDispatcher,
  scope: { projectId: string; worktreeId: string },
  caller: CanopyCallerDescriptor,
): Promise<{
  live: ReadonlyArray<{ id: string; kind: 'chat' | 'file' }>;
  archived: ReadonlySet<string>;
}> {
  const { tabs, archives } = await queryDaemonChatScope(
    dispatcher,
    scope,
    caller,
  );
  return {
    live: tabs.items.map(({ chatId, kind }) => ({ id: chatId, kind })),
    archived: new Set(archives.map(({ chatId }) => chatId)),
  };
}

export async function readDaemonChatScopeTab(
  dispatcher: DaemonChatScopeDispatcher,
  scope: { projectId: string; worktreeId: string },
  caller: CanopyCallerDescriptor,
  chatId: string,
): Promise<PersistedChatTab | undefined> {
  const { tabs } = await queryDaemonChatScope(dispatcher, scope, caller);
  const tab = tabs.items.find((item) => item.chatId === chatId);
  return tab && unloadedTab(tab);
}

type QueuedInputs = NonNullable<
  CanopyQueryResult<'core.chat.snapshot.get'>['runtimeByChatId'][string]['queuedInputs']
>;

function queuedInputsOf({
  runtimeByChatId,
}: CanopyQueryResult<'core.chat.snapshot.get'>): Readonly<
  Record<string, QueuedInputs>
> {
  const queuedInputsByChatId: Record<string, QueuedInputs> = {};
  for (const [chatId, { queuedInputs }] of Object.entries(runtimeByChatId))
    if (queuedInputs) queuedInputsByChatId[chatId] = queuedInputs;
  return queuedInputsByChatId;
}

export type DaemonChatTurn = CoreChatRuntimeTurn &
  Pick<
    CanopyQueryResult<'core.chat.snapshot.get'>['runtimeByChatId'][string],
    'activeTurnId' | 'steeringCapabilities'
  >;

function turnsOf({
  runtimeByChatId,
}: CanopyQueryResult<'core.chat.snapshot.get'>): Readonly<
  Record<string, DaemonChatTurn>
> {
  const turnByChatId: Record<string, DaemonChatTurn> = {};
  for (const [
    chatId,
    { turn, activeTurnId, steeringCapabilities },
  ] of Object.entries(runtimeByChatId))
    if (turn)
      turnByChatId[chatId] = {
        ...turn,
        ...(turn.phase === 'foreground' && {
          activeTurnId,
          steeringCapabilities,
        }),
      };
  return turnByChatId;
}

export async function readDaemonChatScopeTurns(
  dispatcher: DaemonChatScopeDispatcher,
  scope: { projectId: string; worktreeId: string },
  caller: CanopyCallerDescriptor,
): Promise<Readonly<Record<string, DaemonChatTurn>>> {
  return turnsOf(await queryDaemonChatScope(dispatcher, scope, caller));
}

export async function readDaemonChatScopeRuntimes(
  dispatcher: DaemonChatScopeDispatcher,
  scope: { projectId: string; worktreeId: string },
  caller: CanopyCallerDescriptor,
  signal: AbortSignal,
): Promise<CanopyQueryResult<'core.chat.snapshot.get'>['runtimeByChatId']> {
  return (await queryDaemonChatScope(dispatcher, scope, caller, signal))
    .runtimeByChatId;
}

export async function readDaemonChatScopeState(
  dispatcher: DaemonChatScopeDispatcher,
  scope: { projectId: string; worktreeId: string },
  caller: CanopyCallerDescriptor,
  withoutQuestions = false,
  askOnce = false,
): Promise<{
  state: ChatStateSnapshot;
  turnByChatId: Readonly<Record<string, DaemonChatTurn>>;
  staleChatIds: ReadonlySet<string>;
  queuedInputsByChatId: Readonly<Record<string, QueuedInputs>>;
  runningMessageIds?: Readonly<Record<string, string>>;
}> {
  const read = (): ReturnType<typeof queryDaemonChatScope> =>
    queryDaemonChatScope(dispatcher, scope, caller);
  const snapshot = await (askOnce ? read() : readRepeatingWhileBusy(read));
  const running = Object.entries(snapshot.runtimeByChatId).flatMap(
    ([chatId, { activeTurnId }]) =>
      activeTurnId === undefined ? [] : [[chatId, activeTurnId] as const],
  );
  const staleChatIds = new Set(
    snapshot.tabs.items
      .filter(
        ({ kind, facts }) =>
          kind === 'chat' && (!facts || facts.staleSession !== undefined),
      )
      .map(({ chatId }) => chatId),
  );
  return {
    state: daemonChatSnapshot(
      withoutQuestions
        ? {
            ...snapshot,
            pendingQuestions: undefined,
            unreadQuestionChatIds: undefined,
          }
        : snapshot,
    ),
    turnByChatId: turnsOf(snapshot),
    ...(running.length > 0 && {
      runningMessageIds: Object.fromEntries(running),
    }),
    staleChatIds,
    queuedInputsByChatId: queuedInputsOf(snapshot),
  };
}
