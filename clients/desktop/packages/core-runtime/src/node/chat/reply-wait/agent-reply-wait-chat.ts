import { isInputLedger } from '@canopy/agent-transcript/chat-state/chat-input-delivery';
import type { ChatStateSnapshot } from '@canopy/agent-transcript/chat-state/types';
import type {
  AgentReplyWaitDeps,
  CurrentTurn,
  TurnSettlement,
  WatchedInput,
} from './agent-reply-wait';

type Snapshot = Pick<ChatStateSnapshot, 'tabsFile' | 'runtimeByChatId'>;
type Scope = { projectId: string; worktreeId: string };

export function locateInputInChat(
  snapshot: Snapshot,
  chatId: string,
  messageId: string,
):
  | WatchedInput
  | { kind: 'queued'; userMessageId: string }
  | { kind: 'cancelled_row' }
  | { kind: 'not_in_ledger' } {
  const queued = snapshot.runtimeByChatId[chatId]?.queuedMessages?.find(
    (entry) =>
      entry.id === messageId || entry.request.userMessageId === messageId,
  );
  if (queued)
    return { kind: 'queued', userMessageId: queued.request.userMessageId };
  const tab = snapshot.tabsFile.tabs.find(
    (candidate) => candidate.id === chatId,
  );
  const ledger =
    tab && isInputLedger(tab.inputDelivery) ? tab.inputDelivery : undefined;
  const row = ledger?.rows.find((candidate) => candidate.id === messageId);
  if (!row) return { kind: 'not_in_ledger' };
  const pickedUp = [...row.attempts]
    .reverse()
    .find(
      (attempt) =>
        attempt.pickedUpAt !== undefined &&
        attempt.rootUserMessageId !== undefined,
    );
  if (pickedUp?.rootUserMessageId !== undefined)
    return { kind: 'turn', turnId: pickedUp.rootUserMessageId };
  if (row.state === 'picked-up') return { kind: 'turn', turnId: row.id };
  return row.state === 'cancelled'
    ? { kind: 'cancelled_row' }
    : { kind: 'pending' };
}

function turnCreditRefused(
  snapshot: Snapshot,
  chatId: string,
  endedTurnId: string,
  failedAt: number | undefined,
): boolean {
  const refusal = snapshot.tabsFile.tabs.find(
    (candidate) => candidate.id === chatId,
  )?.aiCreditsNoBillingSource;
  const turn = snapshot.runtimeByChatId[chatId]?.turn;
  if (refusal === undefined || refusal.stamped !== true) return false;
  const ended = turn?.lastEnded;
  if (refusal.userMessageId !== undefined)
    return (
      refusal.userMessageId === endedTurnId ||
      (ended !== undefined &&
        ended.id === endedTurnId &&
        ended.userMessageId === refusal.userMessageId)
    );
  if (turn?.current !== undefined) return false;
  if (
    ended !== undefined &&
    (ended.id === endedTurnId || ended.userMessageId === endedTurnId)
  )
    return (
      refusal.detectedAt >= ended.startedAtMs &&
      refusal.detectedAt <= (ended.endedAtMs ?? failedAt ?? Infinity)
    );
  return (
    failedAt !== undefined &&
    refusal.detectedAt <= failedAt &&
    (ended?.endedAtMs === undefined || refusal.detectedAt > ended.endedAtMs)
  );
}

export interface ChatReplyWaitServices {
  chatState: {
    settledTurn(
      target: Scope & { chatId: string; userMessageId: string },
    ): Promise<{
      outcome: TurnSettlement['outcome'];
      userMessageId: string | null;
      abandoned: boolean;
      endedAt?: number;
      acceptanceUnrecorded?: boolean;
    }>;
    subscribe(listener: (event: Scope) => void): () => void;
    hasTranscriptMessage(
      scope: Scope,
      chatId: string,
      messageId: string,
    ): Promise<boolean>;
  };
  readSnapshot(): Promise<Snapshot>;
  activeInput(): Promise<{
    state: 'active' | 'pending' | 'idle' | 'unknown';
    inputId?: string;
  }>;
  queuedUserMessageId?: string;
  onQueued?(messageId: string): Promise<void>;
  latestSettledTurnId(): Promise<string | null | undefined>;
}

export class ChatStateUnreadableError extends Error {
  declare readonly cause?: unknown;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    if (options && 'cause' in options) this.cause = options.cause;
  }
}

async function orPending<T>(
  read: () => Promise<T>,
): Promise<T | { kind: 'pending' }> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof ChatStateUnreadableError) return { kind: 'pending' };
    throw error;
  }
}

export function createChatReplyWaitDeps(
  context: {
    scope: { workspaceId: string; worktreeId: string; chatId: string };
  },
  services: ChatReplyWaitServices,
): AgentReplyWaitDeps {
  const scope = {
    projectId: context.scope.workspaceId,
    worktreeId: context.scope.worktreeId,
  };
  const chatId = context.scope.chatId;
  let latestTurnId: string | null | undefined = null;
  let queuedUserMessageId = services.queuedUserMessageId;
  let unknownOnce = false;
  interface Refusal {
    detectedAt: number;
    signInProvider?: 'claude' | 'codex';
    billingOwner?: string;
  }
  const refusedInputs = new Map<string, Refusal>();
  const refuse = (
    userMessageId: string,
    detectedAt: number,
    signInProvider: 'claude' | 'codex' | undefined,
    billingOwner: string | undefined,
  ): void => {
    const known = refusedInputs.get(userMessageId);
    if (known !== undefined && known.detectedAt >= detectedAt) return;
    refusedInputs.set(userMessageId, {
      detectedAt,
      ...(signInProvider === undefined ? {} : { signInProvider }),
      ...(billingOwner === undefined ? {} : { billingOwner }),
    });
  };
  const readSnapshot = async (): Promise<Snapshot> => {
    const snapshot = await services.readSnapshot();
    const tab = snapshot.tabsFile.tabs.find(
      (candidate) => candidate.id === chatId,
    );
    const mark = tab?.aiCreditsNoBillingSource;
    if (mark?.userMessageId !== undefined && mark.stamped === true)
      refuse(
        mark.userMessageId,
        mark.detectedAt,
        mark.signInResolves === true ? mark.provider : undefined,
        mark.billingOwner,
      );
    for (const entry of tab?.aiCreditsRefusedInputs ?? [])
      refuse(
        entry.userMessageId,
        entry.detectedAt,
        entry.signInResolves === true ? entry.provider : undefined,
        entry.billingOwner,
      );
    const turn = snapshot.runtimeByChatId[chatId]?.turn;
    for (const attempt of [turn?.current, turn?.lastEnded]) {
      const refused =
        attempt?.userMessageId === undefined
          ? undefined
          : refusedInputs.get(attempt.userMessageId);
      if (
        attempt?.userMessageId !== undefined &&
        refused !== undefined &&
        attempt.startedAtMs > refused.detectedAt
      )
        refusedInputs.delete(attempt.userMessageId);
    }
    return snapshot;
  };
  const refusalOf = (
    endedTurnId: string,
    settledUserMessageId: string | null,
  ): Refusal | undefined =>
    refusedInputs.get(endedTurnId) ??
    (settledUserMessageId === null
      ? undefined
      : refusedInputs.get(settledUserMessageId));
  let latching: Promise<unknown> | null = null;
  const latch = (): void => {
    latching ??= readSnapshot()
      .catch(() => undefined)
      .finally(() => {
        latching = null;
      });
  };
  const locate = async (input: string): Promise<WatchedInput> => {
    const messageId = queuedUserMessageId ?? input;
    const snapshot = await readSnapshot();
    const located = locateInputInChat(snapshot, chatId, messageId);
    if (located.kind === 'queued') {
      if (queuedUserMessageId !== located.userMessageId)
        await services.onQueued?.(located.userMessageId);
      queuedUserMessageId = located.userMessageId;
      const settled = await services.chatState.settledTurn({
        ...scope,
        chatId,
        userMessageId: located.userMessageId,
      });
      const turnId = settled.userMessageId ?? located.userMessageId;
      if (refusedInputs.has(located.userMessageId))
        return { kind: 'credit_refused', turnId: located.userMessageId };
      return settled.outcome === 'failed' &&
        turnCreditRefused(snapshot, chatId, turnId, settled.endedAt)
        ? { kind: 'credit_refused', turnId }
        : { kind: 'pending' };
    }
    if (located.kind !== 'cancelled_row' && located.kind !== 'not_in_ledger')
      return located;
    if (await services.chatState.hasTranscriptMessage(scope, chatId, messageId))
      return { kind: 'turn', turnId: messageId };
    if (located.kind === 'cancelled_row') return { kind: 'never_ran' };
    if (queuedUserMessageId !== undefined || !unknownOnce) {
      unknownOnce = true;
      return { kind: 'pending' };
    }
    return { kind: 'unknown' };
  };
  const current = async (): Promise<CurrentTurn> => {
    const active = await services.activeInput();
    switch (active.state) {
      case 'active':
        return active.inputId !== undefined
          ? { kind: 'turn', turnId: active.inputId }
          : { kind: 'unknown' };
      case 'pending':
        return { kind: 'pending' };
      case 'unknown':
        return { kind: 'unknown' };
      case 'idle':
        latestTurnId = await services.latestSettledTurnId();
        if (latestTurnId === undefined) return { kind: 'pending' };
        return latestTurnId === null
          ? { kind: 'none' }
          : { kind: 'turn', turnId: latestTurnId };
    }
  };
  return {
    locateInput: (input) => orPending(() => locate(input)),
    currentTurn: () => orPending(current),
    async settle(turnId): Promise<TurnSettlement> {
      const settled = await services.chatState.settledTurn({
        ...scope,
        chatId,
        userMessageId: turnId,
      });
      if (
        settled.outcome === 'pending' &&
        settled.acceptanceUnrecorded !== false &&
        turnId === latestTurnId &&
        (await services.activeInput()).state === 'idle'
      ) {
        return { outcome: 'completed', endedTurnId: turnId, abandoned: false };
      }
      return {
        outcome: settled.outcome,
        endedTurnId: settled.userMessageId ?? turnId,
        abandoned: settled.abandoned,
      };
    },
    async creditRefused(endedTurnId): Promise<boolean> {
      const settled = await services.chatState.settledTurn({
        ...scope,
        chatId,
        userMessageId: endedTurnId,
      });
      await latching;
      const snapshot = await readSnapshot();
      if (
        settled.outcome === 'failed' &&
        refusalOf(endedTurnId, settled.userMessageId) !== undefined
      )
        return true;
      return turnCreditRefused(
        snapshot,
        chatId,
        endedTurnId,
        settled.outcome === 'failed' ? settled.endedAt : undefined,
      );
    },
    async refusalSignInProvider(endedTurnId) {
      const settled = await services.chatState.settledTurn({
        ...scope,
        chatId,
        userMessageId: endedTurnId,
      });
      await latching;
      await readSnapshot();
      return refusalOf(endedTurnId, settled.userMessageId)?.signInProvider;
    },
    async refusalBillingOwner(endedTurnId) {
      const settled = await services.chatState.settledTurn({
        ...scope,
        chatId,
        userMessageId: endedTurnId,
      });
      await latching;
      await readSnapshot();
      return refusalOf(endedTurnId, settled.userMessageId)?.billingOwner;
    },
    onChange(listener): () => void {
      return services.chatState.subscribe((event) => {
        if (
          event.projectId === scope.projectId &&
          event.worktreeId === scope.worktreeId
        ) {
          latch();
          listener();
        }
      });
    },
  };
}
