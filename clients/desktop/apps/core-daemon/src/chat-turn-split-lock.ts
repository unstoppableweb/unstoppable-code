import { CanopyOperationError } from '@canopy/core-runtime';
import type { RuntimeModule } from '@canopy/core-runtime';
import {
  worktreeFenceKey,
  type WorktreeRootLookup,
} from '@canopy/core-runtime/node';
import { worktreeIdForSavedReference } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { classifyChatScopeProject } from '@canopy/protocol/chat-targets';
import {
  daemonChatScopeWithoutWorktreeRows,
  resolveDaemonRegisteredChatWorktree,
} from './chat-host-ports';
import type { ServiceHeldMessage } from '@canopy/core-runtime/node/service/layout';
import type { MutationFenceRegistry } from './mutation-fence';
import type { ChatQueueService } from '@canopy/core-runtime/node/chat/queue/chat-queue-service';
import type {
  DaemonChatLaunchAdmission,
  DaemonChatTurnAttempts,
} from './chat-turn-launch';

export const CHAT_SEND_SPLIT_LOCKED_MESSAGE =
  'This worktree is locked while a Split PR is in progress; sending a chat message is unavailable until it finishes.';
export const CHAT_SEND_APP_UNCONFIRMED_MESSAGE =
  "Canopy is waiting for the desktop app to confirm that no Split PR is running. Open the app if it's closed, then try again.";

export const SERVICE_RESTART_BLOCKER = 'service-restart';
export const CHAT_SEND_SERVICE_RESTARTING_MESSAGE =
  'The background service is restarting for an update. Try again in a minute.';

export interface DaemonChatSplitLockScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

export type DaemonChatSplitLockAnswer = boolean | 'unconfirmed';
type DaemonChatStartLock = DaemonChatSplitLockAnswer | 'restarting';

export type DaemonServiceRestarting = (
  held?: ServiceHeldMessage,
) => Promise<boolean>;

export interface DaemonChatTurnStarts {
  readonly countStart: <T>(run: () => Promise<T>) => Promise<T>;
  readonly serviceRestarting?: DaemonServiceRestarting;
}

export type DaemonChatSplitLockReader = (
  scope: DaemonChatSplitLockScope,
) => Promise<DaemonChatSplitLockAnswer>;

export function chatCheckoutScope(
  scope: DaemonChatSplitLockScope,
): DaemonChatSplitLockScope | undefined {
  const kind = classifyChatScopeProject(scope.projectId);
  const { projectId, worktreeId } =
    kind === 'code_review' || kind === 'plan_explore'
      ? resolveDaemonRegisteredChatWorktree(scope.projectId, scope.worktreeId)
      : scope;
  if (
    classifyChatScopeProject(projectId) !== 'workspace' ||
    daemonChatScopeWithoutWorktreeRows(projectId, worktreeId) === 'cowork'
  )
    return undefined;
  return {
    projectId,
    worktreeId: worktreeIdForSavedReference(projectId, worktreeId),
  };
}

const RUNNING_APP_SHARED_MS = 500;

export function createDaemonChatSplitLockReader(
  fence: MutationFenceRegistry,
  lookup: WorktreeRootLookup,
  appOwnsService: () => boolean | Promise<boolean>,
  mayAppBeRunning: () => Promise<boolean>,
): DaemonChatSplitLockReader {
  let runningUntil = -Infinity;
  const appMayRun = async (): Promise<boolean> => {
    if (performance.now() < runningUntil) return true;
    if (!(await mayAppBeRunning())) return false;
    runningUntil = performance.now() + RUNNING_APP_SHARED_MS;
    return true;
  };
  const appAnswer = (
    state: ReturnType<MutationFenceRegistry['splitLockState']>,
  ): DaemonChatSplitLockAnswer =>
    state === 'unknown' && !fence.splitLockInstalled()
      ? 'unconfirmed'
      : state !== 'clear';
  return async (scope) => {
    const owned = await appOwnsService();
    const state = owned
      ? fence.splitLockState()
      : fence.splitLockInstalled()
        ? 'held'
        : (await appMayRun())
          ? 'app_running'
          : 'clear';
    if (state === 'clear') return false;
    const checkout = chatCheckoutScope(scope);
    if (!checkout) return false;
    if (state === 'app_running') return 'unconfirmed';
    if (state === 'unknown') return appAnswer(state);
    const key = await worktreeFenceKey(
      checkout.projectId,
      checkout.worktreeId,
      lookup,
    );
    if (owned) return appAnswer(fence.splitLockState(key));
    if (fence.splitLockInstalled(key)) return true;
    return (await appMayRun()) ? 'unconfirmed' : false;
  };
}

const readers = new Map<string, DaemonChatSplitLockReader>();

export function registerDaemonChatSplitLock(
  dataRoot: string,
  reader: DaemonChatSplitLockReader,
): () => void {
  if (readers.has(dataRoot))
    throw new Error(
      'A split lock reader is already registered for this data root.',
    );
  readers.set(dataRoot, reader);
  return (): void => {
    if (readers.get(dataRoot) === reader) readers.delete(dataRoot);
  };
}

export function daemonChatSplitLockedError(
  lock: Exclude<DaemonChatStartLock, false>,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message:
      lock === 'restarting'
        ? CHAT_SEND_SERVICE_RESTARTING_MESSAGE
        : lock === 'unconfirmed'
          ? CHAT_SEND_APP_UNCONFIRMED_MESSAGE
          : CHAT_SEND_SPLIT_LOCKED_MESSAGE,
    details: { reason: 'split_locked' },
    retry: { kind: 'never' },
  });
}

export function isDaemonChatSplitLockedError(error: unknown): boolean {
  if (!(error instanceof CanopyOperationError)) return false;
  const details: unknown = error.payload.details;
  return (
    typeof details === 'object' &&
    details !== null &&
    Reflect.get(details, 'reason') === 'split_locked'
  );
}

export interface DaemonChatLaunchingTurns {
  readonly chatIds: readonly string[];
  readonly anyChat: boolean;
}

export interface DaemonChatTurnLaunchGuard {
  attempts(attempts: DaemonChatTurnAttempts): DaemonChatTurnAttempts;
  readonly admitLaunch: DaemonChatLaunchAdmission;
  holdForRestart(
    chat: DaemonChatSplitLockScope & { readonly chatId: string },
  ): Promise<boolean>;
  isHeldForRestart(
    chat: DaemonChatSplitLockScope & { readonly chatId: string },
  ): Promise<boolean>;
  sendModule(module: RuntimeModule): RuntimeModule;
  assertUnlocked(scope: DaemonChatSplitLockScope): Promise<void>;
  internalSend<R, T>(
    send: (request: R & { readonly scope: DaemonChatSplitLockScope }) => T,
    request: R & { readonly scope: DaemonChatSplitLockScope },
  ): Promise<Awaited<T>>;
  snapshotModule(module: RuntimeModule): RuntimeModule;
  startingScopes(): readonly DaemonChatSplitLockScope[];
  launching(scope: DaemonChatSplitLockScope): DaemonChatLaunchingTurns;
  dispose(): void;
}

const RELEASE_RECHECK_MS = 1_000;
const ANY_CHAT = '\0any';

const scopeKey = ({
  projectId,
  worktreeId,
}: DaemonChatSplitLockScope): string => JSON.stringify([projectId, worktreeId]);
const chatKey = (scope: DaemonChatSplitLockScope, chatId: string): string =>
  JSON.stringify([scopeKey(scope), chatId]);

export function createDaemonChatTurnLaunchGuard(options: {
  readonly dataRoot: string;
  readonly getQueue: () => ChatQueueService | undefined;
  readonly turnStarts?: DaemonChatTurnStarts;
  readonly recheckMs?: number;
  readonly onError?: (error: unknown, context: string) => void;
  readonly sameScope?: (
    a: DaemonChatSplitLockScope,
    b: DaemonChatSplitLockScope,
  ) => boolean;
}): DaemonChatTurnLaunchGuard {
  const recheckMs = options.recheckMs ?? RELEASE_RECHECK_MS;
  const sameScope =
    options.sameScope ??
    ((a: DaemonChatSplitLockScope, b: DaemonChatSplitLockScope): boolean =>
      a.projectId === b.projectId && a.worktreeId === b.worktreeId);
  const starting = new Map<
    string,
    { scope: DaemonChatSplitLockScope; chats: Map<string, number> }
  >();
  const held = new Map<
    string,
    { scope: DaemonChatSplitLockScope; chatIds: Set<string> }
  >();
  const heldForRestart = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const locked = async (
    scope: DaemonChatSplitLockScope,
  ): Promise<DaemonChatSplitLockAnswer> => {
    const reader = readers.get(options.dataRoot);
    if (!reader) return false;
    try {
      return await reader(scope);
    } catch (error) {
      options.onError?.(error, 'chat-turn-split-lock:read');
      return true;
    }
  };
  const assertUnlocked = async (
    scope: DaemonChatSplitLockScope,
  ): Promise<void> => {
    const lock = await locked(scope);
    if (lock) throw daemonChatSplitLockedError(lock);
  };

  const startLocked = async (
    scope: DaemonChatSplitLockScope,
    held?: ServiceHeldMessage,
  ): Promise<DaemonChatStartLock> => {
    const lock = await locked(scope);
    if (lock) return lock;
    return (await options.turnStarts?.serviceRestarting?.(held)) === true
      ? 'restarting'
      : false;
  };

  const counted = async <T>(
    scope: DaemonChatSplitLockScope,
    chatId: string,
    run: () => Promise<T>,
  ): Promise<T> => {
    const key = scopeKey(scope);
    let entry = starting.get(key);
    if (!entry)
      starting.set(
        key,
        (entry = {
          scope: { projectId: scope.projectId, worktreeId: scope.worktreeId },
          chats: new Map<string, number>(),
        }),
      );
    const { chats } = entry;
    chats.set(chatId, (chats.get(chatId) ?? 0) + 1);
    try {
      return await run();
    } finally {
      const left = (chats.get(chatId) ?? 1) - 1;
      if (left > 0) chats.set(chatId, left);
      else chats.delete(chatId);
      if (chats.size === 0 && starting.get(key) === entry) starting.delete(key);
    }
  };
  const guarded = <T>(
    scope: DaemonChatSplitLockScope,
    chatId: string,
    run: () => Promise<T>,
  ): Promise<T> =>
    counted(scope, chatId, async () => {
      await assertUnlocked(scope);
      return run();
    });

  const countedStart = <T>(
    scope: DaemonChatSplitLockScope,
    chatId: string,
    run: () => Promise<T>,
  ): Promise<T> =>
    counted(scope, chatId, () => options.turnStarts?.countStart(run) ?? run());
  const guardedStart = <T>(
    scope: DaemonChatSplitLockScope,
    chatId: string,
    run: () => Promise<T>,
  ): Promise<T> =>
    countedStart(scope, chatId, async () => {
      const lock = await startLocked(scope);
      if (lock) throw daemonChatSplitLockedError(lock);
      return run();
    });

  const releaseLater = (): void => {
    if (timer !== undefined || disposed || held.size === 0) return;
    timer = setTimeout(() => {
      timer = undefined;
      void releaseUnlocked().finally(releaseLater);
    }, recheckMs);
    timer.unref?.();
  };
  const releaseUnlocked = async (): Promise<void> => {
    for (const [key, entry] of Array.from(held)) {
      if (await startLocked(entry.scope)) continue;
      held.delete(key);
      const queue = options.getQueue();
      for (const chatId of entry.chatIds) {
        heldForRestart.delete(chatKey(entry.scope, chatId));
        try {
          queue?.releaseWorktreeSetupHold({ ...entry.scope, chatId });
        } catch (error) {
          options.onError?.(error, 'chat-turn-split-lock:release');
        }
      }
    }
  };
  const hold = (
    scope: DaemonChatSplitLockScope,
    chatId: string,
    forRestart: boolean,
  ): void => {
    const queue = options.getQueue();
    if (!queue) return;
    if (forRestart) heldForRestart.add(chatKey(scope, chatId));
    const key = scopeKey(scope);
    let entry = held.get(key);
    if (!entry) held.set(key, (entry = { scope, chatIds: new Set() }));
    if (!entry.chatIds.has(chatId)) {
      entry.chatIds.add(chatId);
      queue.holdForWorktreeSetup({ ...scope, chatId });
    }
    releaseLater();
  };

  const wrapHandler = (
    module: RuntimeModule,
    kind: 'queries' | 'instructions',
    operation: string,
    wrap: (
      handler: (params: unknown, context: unknown) => Promise<unknown>,
    ) => (params: unknown, context: unknown) => Promise<unknown>,
  ): RuntimeModule => {
    const handler = module.handlers[kind][operation] as
      | ((params: unknown, context: unknown) => Promise<unknown>)
      | undefined;
    if (!handler) return module;
    return {
      ...module,
      handlers: {
        ...module.handlers,
        [kind]: { ...module.handlers[kind], [operation]: wrap(handler) },
      },
    };
  };
  const wireScope = (params: unknown): DaemonChatSplitLockScope | undefined => {
    const scope: unknown = Reflect.get(Object(params), 'scope');
    const workspaceId: unknown = Reflect.get(Object(scope), 'workspaceId');
    const worktreeId: unknown = Reflect.get(Object(scope), 'worktreeId');
    return typeof workspaceId === 'string' && typeof worktreeId === 'string'
      ? { projectId: workspaceId, worktreeId }
      : undefined;
  };

  const launching = (
    scope: DaemonChatSplitLockScope,
  ): DaemonChatLaunchingTurns => {
    const chatIds = new Set<string>();
    let anyChat = false;
    for (const entry of starting.values()) {
      if (!sameScope(entry.scope, scope)) continue;
      for (const id of entry.chats.keys())
        if (id === ANY_CHAT) anyChat = true;
        else chatIds.add(id);
    }
    return { chatIds: Array.from(chatIds), anyChat };
  };

  const guardedWake = ({
    launchWake,
  }: DaemonChatTurnAttempts): DaemonChatTurnAttempts['launchWake'] =>
    launchWake &&
    ((params, context, chat) =>
      guarded(
        {
          projectId: params.scope.workspaceId,
          worktreeId: params.scope.worktreeId,
        },
        params.chatId,
        () => launchWake(params, context, chat),
      ));

  return {
    attempts: (attempts) => ({
      ...attempts,
      launchWake: guardedWake(attempts),
      launch: (params, context) => {
        const scope = {
          projectId: params.scope.workspaceId,
          worktreeId: params.scope.worktreeId,
        };
        return countedStart(scope, params.chatId, async () => {
          await assertUnlocked(scope);
          return attempts.launch(params, context);
        });
      },
      launchQueued: (key, queueEntryId, dispatch) =>
        countedStart(key.scope, key.chatId, async () => {
          const lock = await startLocked(key.scope, {
            ...key.scope,
            chatId: key.chatId,
            messageId: key.messageId,
          });
          if (lock) {
            hold(key.scope, key.chatId, lock === 'restarting');
            throw daemonChatSplitLockedError(lock);
          }
          return attempts.launchQueued(key, queueEntryId, dispatch);
        }),
      launchRetry: (key, proof) =>
        guardedStart(key.scope, key.chatId, () =>
          attempts.launchRetry(key, proof),
        ),
    }),
    admitLaunch: (scope, run) => guardedStart(scope, ANY_CHAT, run),
    holdForRestart: async ({ projectId, worktreeId, chatId }) => {
      if ((await options.turnStarts?.serviceRestarting?.()) !== true)
        return false;
      hold({ projectId, worktreeId }, chatId, true);
      return true;
    },
    isHeldForRestart: async ({ projectId, worktreeId, chatId }) =>
      heldForRestart.has(chatKey({ projectId, worktreeId }, chatId)) ||
      (await options.turnStarts?.serviceRestarting?.()) === true,
    assertUnlocked,
    internalSend: async <R, T>(
      send: (request: R & { readonly scope: DaemonChatSplitLockScope }) => T,
      request: R & { readonly scope: DaemonChatSplitLockScope },
    ): Promise<Awaited<T>> => {
      await assertUnlocked(request.scope);
      return await send(request);
    },
    sendModule: (module) =>
      wrapHandler(
        module,
        'instructions',
        'core.chat.message.send',
        (send) => async (params, context) => {
          const scope = wireScope(params);
          if (scope) await assertUnlocked(scope);
          return send(params, context);
        },
      ),
    snapshotModule: (module) =>
      wrapHandler(
        module,
        'queries',
        'core.chat.queue.snapshot.get',
        (read) => async (params, context) => {
          const answer = await read(params, context);
          const scope = wireScope(params);
          if (
            !scope ||
            Reflect.get(Object(params), 'runningTurnsOnly') !== true ||
            Reflect.get(Object(params), 'launchingTurns') !== true
          )
            return answer;
          const { chatIds, anyChat } = launching(scope);
          if (chatIds.length === 0 && !anyChat) return answer;
          return {
            ...(answer as object),
            launchingTurns: [
              ...chatIds.map((chatId) => ({ chatId })),
              ...(anyChat ? [{}] : []),
            ],
          };
        },
      ),
    launching,
    startingScopes: () => Array.from(starting.values(), ({ scope }) => scope),
    dispose: () => {
      disposed = true;
      clearTimeout(timer);
      timer = undefined;
    },
  };
}
