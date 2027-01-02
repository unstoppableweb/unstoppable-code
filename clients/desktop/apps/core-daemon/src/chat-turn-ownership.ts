import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { ChatQueueOwnershipPort } from '@canopy/core-runtime/node/chat/queue/chat-queue-service';
import {
  createChatTurnOwnershipSource,
  type ChatTurnStateSource,
} from '@canopy/core-runtime/node/chat/queue/chat-turn-ownership';
import { evaluateTurnAdmission } from '@canopy/core-runtime/node/chat/queue/chat-turn-phase';
import type {
  ChatTurnStateChange,
  ChatTurnStateCommit,
  ChatTurnStateScope,
} from '@canopy/core-runtime/node/chat/queue/chat-turn-state-handoff';
import {
  daemonChatQueueHandBack,
  daemonChatQueueWakeBlocker,
} from './chat-host-queue';
import type { ChatTurnRunOutcome } from './chat-host-ports';
import {
  createDaemonChatTurnPlaces,
  type DaemonChatTurnLimit,
  type DaemonChatTurnPlaces,
  type WaitingMessage,
} from './chat-turn-places';
import type {
  DaemonChatLaunchAdmission,
  DaemonChatTurnAttempts,
  DaemonChatTurnAttemptsOptions,
} from './chat-turn-launch';

type TurnState = NonNullable<ReturnType<ChatTurnStateSource['getTurnState']>>;

export interface QueuedHandoff {
  withdraw(): boolean;
  confirmed: boolean;
  expired: boolean;
}

const IDLE: TurnState = {
  phase: 'idle',
  decisionPending: false,
  catchingUp: false,
  endedTurnIds: [],
  background: { native: [], managed: { live: 0, queued: 0 } },
};

export interface DaemonChatRunningTurn {
  readonly scope: ChatTurnStateScope;
  readonly turnId: string;
  readonly userMessageId: string | undefined;
}

export type DaemonChatRunEndListener = (
  outcome: ChatTurnRunOutcome,
  creditRefused?: boolean,
) => void;

export interface DaemonChatTurnOwnership {
  readonly port: ChatQueueOwnershipPort;
  publish(
    scope: ChatTurnStateScope,
    state: TurnState,
    options?: {
      readonly committed?: boolean;
      readonly outcome?: ChatTurnRunOutcome;
      readonly creditRefused?: boolean;
    },
  ): void;
  onRunEnd?(
    scope: ChatTurnStateScope,
    turnRunId: string,
    listener: DaemonChatRunEndListener,
  ): void;
  dispatchStarted?(
    scope: ChatTurnStateScope,
    dispatch: {
      readonly dispatchOwner: symbol;
      readonly operationEpoch: number;
    },
    turnRunId: string,
  ): void;
  untilRunEnd?(
    scope: ChatTurnStateScope,
    turnRunId: string,
    limitMs: number,
  ): Promise<boolean>;
  state?(scope: ChatTurnStateScope): TurnState | undefined;
  running?(): readonly DaemonChatRunningTurn[];
  readonly admitLaunch?: DaemonChatLaunchAdmission;
  readonly turnPlaces?: DaemonChatTurnPlaces;
  known(scope: ChatTurnStateScope): Promise<boolean>;
  trackQueued?(attemptRef: string, handoff: QueuedHandoff): () => void;
  queuedExpired?(attemptRef: string): boolean;
  closed?(): boolean;
  runningScopes(
    chatId: string,
    userMessageId: string,
  ): { readonly projectId: string; readonly worktreeId: string }[];
  dispose(): void;
}

const keyOf = ({ projectId, worktreeId, chatId }: ChatTurnStateScope): string =>
  JSON.stringify([projectId, worktreeId, chatId]);

export function createDaemonChatTurnOwnership(options: {
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly admitLaunch?: DaemonChatLaunchAdmission;
  readonly onCreditRefusedEnd?: (
    scope: ChatTurnStateScope,
    userMessageId: string | undefined,
  ) => void;
  readonly onDirectCompletedEnd?: (scope: ChatTurnStateScope) => void;
  readonly turnLimit?: DaemonChatTurnLimit;
  readonly wakeTurnLimitWaits?: () => void;
  readonly stillQueued?: (message: WaitingMessage) => boolean;
  readonly onError?: (error: unknown, context: string) => void;
}): DaemonChatTurnOwnership & {
  drainQueued(
    attempts: Pick<DaemonChatTurnAttempts, 'awaitHandoff'>,
    onError: (error: unknown, context: string) => void,
  ): Promise<ReadonlySet<string>>;
} {
  const aggregate = createChatTurnOwnershipSource();
  const live = new Map<
    string,
    {
      scope: ChatTurnStateScope;
      state: TurnState;
      generation: number;
      run?: DaemonChatRunningTurn;
      outcome?: ChatTurnRunOutcome;
      creditRefused?: boolean;
    }
  >();
  const runEnds = new Map<string, DaemonChatRunEndListener>();
  const waits = new Set<() => void>();
  const runOf = (
    scope: ChatTurnStateScope,
    { phase, current }: TurnState,
  ): DaemonChatRunningTurn | undefined =>
    phase === 'foreground' && current
      ? { scope, turnId: current.id, userMessageId: current.userMessageId }
      : undefined;
  const listeners = new Set<(change: ChatTurnStateChange) => void>();
  const queued = new Map<string, QueuedHandoff>();
  const expired = new Set<string>();
  let draining: Promise<ReadonlySet<string>> | undefined;
  const drainQueued = async (
    attempts: Pick<DaemonChatTurnAttempts, 'awaitHandoff'>,
    onError: (error: unknown, context: string) => void,
  ): Promise<ReadonlySet<string>> => {
    const confirmed = new Set<string>();
    const withdrawn = [...queued].filter(([, handoff]) => handoff.withdraw());
    if (!withdrawn.length) return confirmed;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), 1_000);
    });
    try {
      await Promise.all(
        withdrawn.map(async ([ref, handoff]) => {
          try {
            if (
              (await Promise.race([attempts.awaitHandoff(ref), deadline])) ===
              'timeout'
            ) {
              handoff.expired = true;
              onError(
                new Error('Queued hand-off did not finish before quit.'),
                'chat-host:queue-handoff-timeout',
              );
            } else if (handoff.confirmed) confirmed.add(ref);
          } catch (error) {
            handoff.expired = true;
            onError(error, 'chat-host:queue-handoff');
          } finally {
            if (handoff.expired) expired.add(ref);
          }
        }),
      );
    } finally {
      clearTimeout(timer);
    }
    return confirmed;
  };
  const running = (): readonly DaemonChatRunningTurn[] =>
    Array.from(live.values()).flatMap(({ run }) => (run ? [run] : []));
  const turnPlaces =
    options.turnLimit &&
    createDaemonChatTurnPlaces({
      limit: options.turnLimit,
      running,
      wakeWaiting: () => options.wakeTurnLimitWaits?.(),
      ...(options.stillQueued && { stillQueued: options.stillQueued }),
      onError: (error, context) => options.onError?.(error, context),
    });
  let disposed = false;
  const commitListeners = new Set<(commit: ChatTurnStateCommit) => void>();
  const source: ChatTurnStateSource = {
    getTurnState: (scope) => live.get(keyOf(scope))?.state,
    onTurnStateChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onTurnStateCommitted: (listener) => {
      commitListeners.add(listener);
      return () => commitListeners.delete(listener);
    },
  };
  const unbind = aggregate.bind(source, async (scope) => {
    const repository = options.getRepository();
    if (!repository) throw new Error('The chat host has not started.');
    const target = { projectId: scope.projectId, worktreeId: scope.worktreeId };
    const state = await repository.getState(target, { chatIds: [] });
    const broken = repository
      .getDiagnostics(target)
      .find(
        ({ kind }) =>
          kind === 'unrecoverable_snapshot' || kind === 'unrecoverable_journal',
      );
    if (broken) throw new Error(broken.message);
    return state.runtimeByChatId[scope.chatId]?.turn ?? IDLE;
  });
  return {
    port: aggregate,
    ...(options.admitLaunch && { admitLaunch: options.admitLaunch }),
    ...(turnPlaces && { turnPlaces }),
    publish: (scope, state, published): void => {
      if (disposed) return;
      const key = keyOf(scope);
      const before = live.get(key);
      const generation = (before?.generation ?? 0) + 1;
      const outcome = published?.outcome;
      const creditRefused = published?.creditRefused === true;
      const run = runOf(scope, state);
      live.set(key, {
        scope,
        state,
        generation,
        ...(run && { run }),
        ...(outcome && { outcome }),
        ...(creditRefused && { creditRefused }),
      });
      turnPlaces?.changed();
      for (const listener of listeners)
        listener({ scope, state, effects: [], generation, cause: 'lifecycle' });
      if (published?.committed)
        for (const listener of commitListeners)
          listener({ scope, state, generation });
      for (const turnRunId of state.endedTurnIds) {
        const ended = runEnds.get(turnRunId);
        runEnds.delete(turnRunId);
        if (!creditRefused) {
          if (ended) ended(outcome ?? 'interrupted');
          else if (outcome === 'completed')
            options.onDirectCompletedEnd?.(scope);
        } else if (ended) ended(outcome ?? 'interrupted', true);
        else if (before?.run?.turnId === turnRunId)
          options.onCreditRefusedEnd?.(scope, before.run.userMessageId);
      }
    },
    onRunEnd: (scope, turnRunId, listener): void => {
      const now = live.get(keyOf(scope));
      if (now?.state.current?.id === turnRunId)
        runEnds.set(turnRunId, listener);
      else {
        const ended = now?.state.endedTurnIds.includes(turnRunId)
          ? now
          : undefined;
        const outcome = ended?.outcome ?? 'interrupted';
        if (ended?.creditRefused) listener(outcome, true);
        else listener(outcome);
      }
    },
    dispatchStarted: (scope, dispatch, turnRunId): void => {
      aggregate.bindDispatchOwner(
        scope,
        dispatch.dispatchOwner,
        dispatch.operationEpoch,
        turnRunId,
      );
    },
    untilRunEnd: (scope, turnRunId, limitMs) =>
      new Promise((resolve) => {
        const key = keyOf(scope);
        const over = (): boolean =>
          live.get(key)?.state.current?.id !== turnRunId;
        if (disposed || over()) {
          resolve(!disposed);
          return;
        }
        const finish = (ended: boolean): void => {
          clearTimeout(timer);
          listeners.delete(check);
          waits.delete(giveUp);
          resolve(ended);
        };
        const check = (): void => {
          if (over()) finish(true);
        };
        const giveUp = (): void => finish(false);
        const timer = setTimeout(giveUp, limitMs);
        listeners.add(check);
        waits.add(giveUp);
      }),
    state: (scope) => live.get(keyOf(scope))?.state,
    running,
    known: async (scope): Promise<boolean> => {
      try {
        await aggregate.hydrate(scope);
      } catch {
        return false;
      }
      return aggregate.getSnapshot(scope).knowledge === 'known';
    },
    trackQueued: (attemptRef, handoff) => {
      queued.set(attemptRef, handoff);
      return () => queued.delete(attemptRef);
    },
    queuedExpired: (ref) => expired.has(ref),
    drainQueued: (attempts, onError) =>
      (draining ??= drainQueued(attempts, onError)),
    closed: () => disposed,
    runningScopes: (chatId, userMessageId) =>
      [...live.values()]
        .filter(
          ({ scope, state }) =>
            scope.chatId === chatId &&
            state.current?.userMessageId === userMessageId,
        )
        .map(({ scope: { projectId, worktreeId } }) => ({
          projectId,
          worktreeId,
        })),
    dispose: (): void => {
      disposed = true;
      turnPlaces?.dispose();
      for (const giveUp of waits) giveUp();
      unbind();
      aggregate.dispose();
      listeners.clear();
      commitListeners.clear();
      runEnds.clear();
      live.clear();
    },
  };
}

export function daemonChatTurnParking(
  ownership: DaemonChatTurnOwnership,
): Pick<
  DaemonChatTurnAttemptsOptions,
  | 'wakeBlocker'
  | 'handBack'
  | 'ownershipKnown'
  | 'ownershipAllowsAdmissionNow'
  | 'closing'
  | 'admitLaunch'
  | 'queuedExpired'
  | 'turnPlaces'
> {
  return {
    closing: () => ownership.closed?.() === true,
    ...(ownership.admitLaunch && { admitLaunch: ownership.admitLaunch }),
    ...(ownership.turnPlaces && { turnPlaces: ownership.turnPlaces }),
    queuedExpired: (ref) => ownership.queuedExpired?.(ref) === true,
    wakeBlocker: daemonChatQueueWakeBlocker(ownership.port),
    handBack: daemonChatQueueHandBack(),
    ownershipAllowsAdmissionNow: ({ scope, chatId }) =>
      ownership.port.isBound() &&
      evaluateTurnAdmission(ownership.port.getSnapshot({ ...scope, chatId }))
        .kind === 'allow',
    ownershipKnown: ({ scope, chatId }) =>
      ownership.known({ ...scope, chatId }),
  };
}
