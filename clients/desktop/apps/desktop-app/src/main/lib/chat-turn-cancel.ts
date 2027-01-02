import { AsyncLocalStorage } from 'node:async_hooks';
import type { ChatCancelRequest } from '@canopy/desktop-shared/types';
import { stopRunningSecretCommands } from '@canopy/desktop-shared/node/lib/running-secret-commands';
import type { AgentSession } from '@canopy/core-runtime/node/agent/session';
import {
  cancelTurnOnWorker,
  captureClaudeStopFence,
  interruptClaudeSessionForStop,
  isClaudeStopFenceCurrent,
  type ClaudeStopFence,
} from '../agent-runs/turn-stop-fence';
import {
  drainChatSessionEvents,
  suppressCodexAuthenticationRecovery,
  getAllActiveSessionInfos,
  getSession,
  getSessionProviderType,
  buildSessionKey,
  markSessionForNextTurnRecreation,
  markSessionTeardownCause,
} from '@canopy/core-runtime/node/agent/session';
import {
  cancelChatTurnPreparations,
  chatTurnPreparationTargets,
  snapshotChatTurnPreparations,
  type PendingChatTurnPreparation,
} from './chat-turn-preparation';
import {
  getChatTurnOwnership,
  type ChatTurnOwnershipSnapshot,
} from '@canopy/core-runtime/node/chat/queue/chat-turn-ownership';
import type { MainHostedTurn } from '../canopy-runtime/daemon-chat-provider-event-route';
import { captureWaitingSecretRequests } from '../agent-secrets/waiting-secret-requests';
import { logMainProcessWarn } from './main-process-logging';
import { noteChatQuestionsStopped } from '../mcp/pending-requests';

export { beginChatTurnPreparation } from './chat-turn-preparation';

export interface ChatTurnStopContext {
  readonly target: ChatCancelRequest;
  readonly session: AgentSession | undefined;
  readonly fence: ClaudeStopFence | undefined;
  readonly turn?: ChatTurnStopIdentity;
  readonly unstartedDispatch?: UnstartedDispatch;
  readonly preparations?: ReadonlySet<PendingChatTurnPreparation>;
}

export interface ChatTurnStopIdentity {
  readonly userMessageId: string;
  readonly executionTurnId?: string;
}

interface UnstartedDispatch {
  readonly userMessageId: string;
  readonly token: symbol;
  readonly operationEpoch: number;
  readonly serviceEpoch: symbol;
}

function stopOwnershipSnapshot(
  target: ChatCancelRequest,
): ChatTurnOwnershipSnapshot | undefined {
  const ownership = getChatTurnOwnership();
  return ownership.isBound() ? ownership.getSnapshot(target) : undefined;
}

function isUnstartedDispatchPhase(
  snapshot: ChatTurnOwnershipSnapshot | undefined,
): snapshot is ChatTurnOwnershipSnapshot {
  return (
    snapshot?.knowledge === 'known' &&
    snapshot.receipt !== undefined &&
    snapshot.committed !== undefined &&
    snapshot.receipt.state.current === undefined &&
    snapshot.committed.state.current === undefined &&
    snapshot.unacknowledgedLifecycle.length === 0
  );
}

function uniqueUnstartedDispatch(
  snapshot: ChatTurnOwnershipSnapshot | undefined,
): UnstartedDispatch | undefined {
  if (
    !isUnstartedDispatchPhase(snapshot) ||
    snapshot.dispatchOwners.length !== 1
  )
    return;
  const [owner] = snapshot.dispatchOwners;
  if (!owner?.userMessageId || owner.turnId !== undefined) return;
  return {
    userMessageId: owner.userMessageId,
    token: owner.token,
    operationEpoch: owner.operationEpoch,
    serviceEpoch: snapshot.serviceEpoch,
  };
}

function capturedStopTurn(
  snapshot: ChatTurnOwnershipSnapshot | undefined,
  fence: ClaudeStopFence | undefined,
): ChatTurnStopIdentity | undefined {
  const live = (snapshot?.receipt ?? snapshot?.committed)?.state.current;
  if (!fence) {
    return live?.userMessageId === undefined
      ? undefined
      : { userMessageId: live.userMessageId, executionTurnId: live.id };
  }
  if (fence.userMessageId === undefined) return undefined;
  const bound = [
    snapshot?.receipt?.state.current,
    snapshot?.receipt?.state.lastEnded,
    snapshot?.committed?.state.current,
    snapshot?.committed?.state.lastEnded,
  ].find(
    (record) => record?.id === fence.turnId && record?.userMessageId,
  )?.userMessageId;
  const owners = (snapshot?.dispatchOwners ?? []).filter(
    (owner) => owner.userMessageId !== undefined,
  );
  const dispatch =
    owners.find((owner) => owner.turnId === fence.turnId) ??
    (owners.length === 1 && owners[0]?.turnId === undefined
      ? owners[0]
      : undefined);
  const userMessageId =
    fence.userMessageId === fence.turnId
      ? (bound ?? dispatch?.userMessageId ?? fence.userMessageId)
      : fence.userMessageId;
  return { userMessageId, executionTurnId: fence.turnId };
}

export function cancelMainHostedSession(
  session: AgentSession,
  target: ChatCancelRequest,
): Promise<void> {
  markMainHostedRecreation(target, session);
  return cancelTurnOnWorker(session);
}

const MAIN_HOSTED_STOP_LIMITS = { answerMs: 10_000, totalMs: 12_000 };

const signInFailed = new AsyncLocalStorage<true>();

export async function tearDownMainHostedTurn(
  target: ChatCancelRequest,
  stop: () => Promise<unknown>,
): Promise<void> {
  const session = getSession(
    target.projectId,
    target.worktreeId,
    target.chatId,
  );
  let stopped: unknown = true;
  try {
    stopped = await signInFailed.run(true, stop);
  } finally {
    if (stopped === true) markMainHostedRecreation(target, session);
  }
}

export function markMainHostedRecreation(
  target: ChatCancelRequest,
  session = getSession(target.projectId, target.worktreeId, target.chatId),
): void {
  const provider = getSessionProviderType(
    target.projectId,
    target.worktreeId,
    target.chatId,
  );
  if (provider === 'claude' || provider === 'ollama')
    markStopRecreationIfStillOwned({ target, session });
}

type StoppableTurn = Pick<MainHostedTurn, 'target' | 'isClaimed'> & {
  readonly inputs: Pick<MainHostedTurn['inputs'], 'skipSaves'>;
};

export function stopMainHostedTurn(
  turn: StoppableTurn,
  session: AgentSession,
  cancelReload?: () => void,
): Promise<void> {
  if (!signInFailed.getStore()) {
    noteChatQuestionsStopped(turn.target);
    void import('./auth-failure-turn-stop').then(({ clearPendingAuthResume }) =>
      clearPendingAuthResume(turn.target),
    );
  }
  const cancelSecretRequests = captureWaitingSecretRequests(turn.target);
  return stopMainHostedProvider(turn, session, cancelReload).finally(() => {
    cancelSecretRequests();
  });
}

async function stopMainHostedProvider(
  turn: StoppableTurn,
  session: AgentSession,
  cancelReload?: () => void,
): Promise<void> {
  const deadline = Date.now() + MAIN_HOSTED_STOP_LIMITS.totalMs;
  const fence = signInFailed.getStore()
    ? undefined
    : captureClaudeStopFence(session);
  try {
    cancelReload?.();
  } catch (error) {
    logMainProcessWarn(
      '[chat-stop] Could not cancel the tool reload of a stopped turn',
      error,
    );
  }
  const answer = fence
    ? await withinMs(
        interruptClaudeSessionForStop(session, fence).then(
          ({ outcome }) => outcome,
          () => 'failed' as const,
        ),
        MAIN_HOSTED_STOP_LIMITS.answerMs,
      )
    : 'not-native-claude';
  const cancels =
    answer === 'not-native-claude' ||
    ((answer === 'late' || answer === 'failed') && turn.isClaimed);
  if (cancels || answer === 'fallback-aborted')
    markMainHostedRecreation(turn.target, session);
  if (answer === 'not-native-claude') await cancelTurnOnWorker(session);
  else if (cancels)
    await withinMs(
      cancelTurnOnWorker(session).catch(() => undefined),
      Math.max(0, deadline - Date.now()),
    );
  const { projectId, worktreeId, chatId } = turn.target;
  const save = async (): Promise<'saved'> => {
    try {
      await drainChatSessionEvents(projectId, worktreeId, chatId);
    } catch {}
    return 'saved';
  };
  const saves = await withinMs(save(), Math.max(0, deadline - Date.now()));
  if (saves === 'late') {
    logMainProcessWarn(
      '[chat-stop] A stopped main-hosted turn ended before all of its output was saved',
    );
    turn.inputs.skipSaves();
  }
}

async function withinMs<T>(work: Promise<T>, ms: number): Promise<T | 'late'> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<'late'>((resolve) => {
    timer = setTimeout(() => resolve('late'), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

function runningClaudeTurnId(
  session: AgentSession | undefined,
): string | undefined {
  return captureClaudeStopFence(session)?.turnId;
}

export function isClaudeTurnRunning(session: AgentSession): boolean {
  return runningClaudeTurnId(session) !== undefined;
}

export function captureChatTurnStop(
  target: ChatCancelRequest,
): ChatTurnStopContext {
  const session = getSession(
    target.projectId,
    target.worktreeId,
    target.chatId,
  );
  const fence = captureClaudeStopFence(session);
  const snapshot = stopOwnershipSnapshot(target);
  const unstartedDispatch =
    fence === undefined &&
    session !== undefined &&
    getSessionProviderType(
      target.projectId,
      target.worktreeId,
      target.chatId,
    ) === 'codex'
      ? uniqueUnstartedDispatch(snapshot)
      : undefined;
  return {
    target,
    session,
    fence,
    turn: unstartedDispatch
      ? { userMessageId: unstartedDispatch.userMessageId }
      : capturedStopTurn(snapshot, fence),
    ...(unstartedDispatch ? { unstartedDispatch } : {}),
    preparations: snapshotChatTurnPreparations(target),
  };
}

export function captureChatTurnStopsForChat(
  chatId: string,
): ChatTurnStopContext[] {
  const targets = new Map<string, ChatCancelRequest>();
  for (const target of [
    ...getAllActiveSessionInfos().filter((info) => info.chatId === chatId),
    ...chatTurnPreparationTargets(chatId),
  ]) {
    targets.set(buildSessionKey(target.projectId, target.worktreeId, chatId), {
      projectId: target.projectId,
      worktreeId: target.worktreeId,
      chatId,
    });
  }
  return Array.from(targets.values(), captureChatTurnStop);
}

export function isChatTurnStopCurrent(context: ChatTurnStopContext): boolean {
  if (
    getSession(
      context.target.projectId,
      context.target.worktreeId,
      context.target.chatId,
    ) !== context.session
  ) {
    return false;
  }
  if (context.fence !== undefined)
    return isClaudeStopFenceCurrent(context.session, context.fence);
  const snapshot = stopOwnershipSnapshot(context.target);
  const queued = context.unstartedDispatch;
  if (queued) {
    const current = uniqueUnstartedDispatch(snapshot);
    return (
      current?.token === queued.token &&
      current.operationEpoch === queued.operationEpoch &&
      current.serviceEpoch === queued.serviceEpoch &&
      current.userMessageId === queued.userMessageId
    );
  }
  const live = capturedStopTurn(snapshot, undefined);
  return (
    live === undefined || live.executionTurnId === context.turn?.executionTurnId
  );
}

function markStopRecreationIfStillOwned(
  context: Pick<ChatTurnStopContext, 'target' | 'session'>,
): void {
  const { target, session } = context;
  if (
    session === undefined ||
    getSession(target.projectId, target.worktreeId, target.chatId) !== session
  ) {
    return;
  }
  markSessionForNextTurnRecreation(
    target.projectId,
    target.worktreeId,
    target.chatId,
    'stop',
  );
  try {
    markSessionTeardownCause(
      buildSessionKey(target.projectId, target.worktreeId, target.chatId),
      'stop',
    );
  } catch {}
}

export async function cancelChatTurn(
  req: ChatCancelRequest,
  options: { preserveAuthRecovery?: boolean } = {},
): Promise<void> {
  const { projectId, worktreeId, chatId } = req;
  const session = getSession(projectId, worktreeId, chatId);
  const isRegistered = (): boolean =>
    getSession(projectId, worktreeId, chatId) === session;
  void suppressCodexAuthenticationRecovery(req);
  stopRunningSecretCommands({ projectId, worktreeId, chatId });
  const preparations = cancelChatTurnPreparations(req);
  void preparations.catch(() => undefined);
  if (!options.preserveAuthRecovery) {
    const { clearPendingAuthResume } = await import('./auth-failure-turn-stop');
    clearPendingAuthResume(req);
  }
  const [{ getChatStateService }, { getChatQueueService }] = await Promise.all([
    import('../services/chat-state-access'),
    import('../services/chat-queue-access'),
  ]);
  if (!isRegistered()) {
    await preparations;
    return;
  }
  getChatQueueService().invalidatePendingInputOperations(req);
  await preparations;
  const providerType = getSessionProviderType(projectId, worktreeId, chatId);
  if (providerType === 'claude' || providerType === 'ollama')
    markStopRecreationIfStillOwned({ target: req, session });
  try {
    await getChatStateService().inputDelivery.stop(req, async () => {
      if (session && isRegistered()) await cancelTurnOnWorker(session);
    });
  } catch {
  } finally {
    try {
      await drainChatSessionEvents(projectId, worktreeId, chatId);
    } catch {}
  }
}

export async function interruptChatTurnForQueuedMessage(
  req: ChatCancelRequest,
  options?: {
    readonly beforeInterrupt?: () => void;
  },
): Promise<void> {
  const context = captureChatTurnStop(req);
  const { session } = context;
  if (!session) return;
  const { getChatStateService } =
    await import('../services/chat-state-service');
  const state = getChatStateService();
  if (!isChatTurnStopCurrent(context)) return;
  options?.beforeInterrupt?.();
  let ledgerCheckPassed = false;
  const beforeInterrupt = options?.beforeInterrupt;
  const ledgerCheck = beforeInterrupt
    ? (): void => {
        beforeInterrupt();
        ledgerCheckPassed = true;
      }
    : undefined;
  try {
    await state.inputDelivery.stop(
      req,
      async () => {
        if (!isChatTurnStopCurrent(context)) return;
        if (!ledgerCheckPassed) beforeInterrupt?.();
        const provider = getSessionProviderType(
          req.projectId,
          req.worktreeId,
          req.chatId,
        );
        if (provider === 'claude') {
          const nativeStop = await interruptClaudeSessionForStop(
            session,
            context.fence,
          );
          if (nativeStop.outcome === 'interrupted') return;
          if (nativeStop.outcome === 'fallback-aborted') {
            markStopRecreationIfStillOwned(context);
            return;
          }
        }
        if (
          session.interruptWithPendingSweep &&
          session.getSteeringCapabilities?.()?.interrupt === true
        ) {
          await session.interruptWithPendingSweep();
        } else {
          if (session.hasPendingSteeringInput?.())
            throw new Error(
              'Pending input could not be withdrawn; the replacement remains queued.',
            );
          if (provider === 'claude' || provider === 'ollama')
            markStopRecreationIfStillOwned(context);
          await session.cancel();
        }
      },
      ledgerCheck,
    );
  } finally {
    await drainChatSessionEvents(req.projectId, req.worktreeId, req.chatId);
  }
}
