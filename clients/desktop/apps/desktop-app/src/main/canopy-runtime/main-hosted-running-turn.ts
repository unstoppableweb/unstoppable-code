import { getProviderTurnUserMessageId } from '@canopy/core-runtime/node/agent/session';
import { REPLACED_SESSION_FIELD } from '@canopy/core-runtime/node/chat/state/services/provider-event-reducer';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import {
  lastRuns,
  remoteTurns,
  turns,
  withBackgroundInputs,
  type MainHostedTurn,
} from './daemon-chat-main-hosted-turn';
import { chatKey, turnKey } from './main-hosted-prompts';
import type { MainHostedTurnTarget } from './main-hosted-turn-types';

export function runningMainHostedTurn(
  target: Omit<MainHostedTurnTarget, 'userMessageId'>,
  options: {
    readonly includePending?: boolean;
    readonly except?: MainHostedTurn;
  } = {},
): MainHostedTurn | undefined {
  let running: MainHostedTurn | undefined;
  for (const turn of turns.values())
    if (
      (options.includePending || turn.isClaimed) &&
      turn !== options.except &&
      turn.target.projectId === target.projectId &&
      turn.target.worktreeId === target.worktreeId &&
      turn.target.chatId === target.chatId
    )
      running = turn;
  return running;
}

export function runningHostedWakeAfter(
  target: Omit<MainHostedTurnTarget, 'userMessageId'>,
  userMessageId: string,
): MainHostedTurn | undefined {
  const running = runningMainHostedTurn(target);
  return running?.isWake && running.target.userMessageId === userMessageId
    ? running
    : undefined;
}

export function mainKnowsRemoteInput(
  target: Omit<MainHostedTurnTarget, 'userMessageId'>,
): boolean {
  const running = runningMainHostedTurn(target);
  return running
    ? running.mayHoldRemoteInput
    : remoteTurns.get(chatKey(target)) === 'lost';
}

export function localMainHostedTurn(
  target: Omit<MainHostedTurnTarget, 'userMessageId'>,
): MainHostedTurn | undefined {
  const running = runningMainHostedTurn(target);
  return running?.isClaimConfirmed && !running.mayHoldRemoteInput
    ? running
    : undefined;
}

export async function storeRepairedCodexThread(
  chat: Omit<MainHostedTurnTarget, 'userMessageId'>,
  sourceId: string,
  replacementId: string,
  canCommit: () => boolean,
): Promise<boolean> {
  const turn = runningMainHostedTurn(chat);
  if (!turn || !canCommit()) return false;
  const { chatId, userMessageId } = turn.target;
  const { outcome } = await turn.forward(
    {
      data: {
        type: 'system',
        subtype: 'init',
        session_id: replacementId,
        [REPLACED_SESSION_FIELD]: sourceId,
      },
      providerType: 'codex',
      mutationId: `${chatId}:${userMessageId}:codex-thread:${sourceId}:${replacementId}`,
      turnUserMessageId: userMessageId,
    },
    canCommit,
  );
  return outcome === 'applied';
}

export function mainHostedTurnFor(
  target: Omit<MainHostedTurnTarget, 'userMessageId'>,
  userMessageId: string | undefined,
): MainHostedTurn | undefined {
  return userMessageId === undefined
    ? undefined
    : turns.get(turnKey(target, userMessageId));
}

function providerTurnMessage(
  target: Omit<MainHostedTurnTarget, 'userMessageId'>,
): string | undefined {
  try {
    return getProviderTurnUserMessageId(
      target.projectId,
      target.worktreeId,
      target.chatId,
    );
  } catch {
    return undefined;
  }
}

export function askingMainHostedTurn(
  target: Omit<MainHostedTurnTarget, 'userMessageId'>,
):
  | { readonly userMessageId: string; readonly turnRunId: Promise<string> }
  | undefined {
  const own = mainHostedTurnFor(target, providerTurnMessage(target));
  const turn = own?.isClaimed ? own : runningMainHostedTurn(target);
  if (turn) {
    const turnRunId = turn.claimedRun().then((run) => run.turnRunId);
    void turnRunId.catch(() => undefined);
    return { userMessageId: turn.target.userMessageId, turnRunId };
  }
  const last = lastRuns.get(chatKey(target));
  return (
    last && {
      userMessageId: last.userMessageId,
      turnRunId: Promise.resolve(last.turnRunId),
    }
  );
}

export function mayTakeRemoteAnswer(
  target: Omit<MainHostedTurnTarget, 'userMessageId'>,
  askedBy: string,
): boolean {
  const running = runningMainHostedTurn(target, { includePending: true });
  return !running || running.target.userMessageId === askedBy;
}

export function noteMainHostedAnswerRemote(
  target: Omit<MainHostedTurnTarget, 'userMessageId'>,
  askedBy: string,
): void {
  mainHostedTurnFor(target, askedBy)?.noteRemoteAnswer();
}

export function pendingMainHostedTurn(
  target: Omit<MainHostedTurnTarget, 'userMessageId'>,
): MainHostedTurn | undefined {
  for (const turn of turns.values())
    if (!turn.isClaimed && chatKey(turn.target) === chatKey(target))
      return turn;
  return undefined;
}

export function worktreeHasMainHostedTurn(
  projectId: string,
  worktreeId: string,
): boolean {
  for (const { target } of turns.values())
    if (target.projectId === projectId && target.worktreeId === worktreeId)
      return true;
  return false;
}

export function mainHostedTurnInputs(
  target: Omit<MainHostedTurnTarget, 'userMessageId'>,
): readonly ChatSendMessageRequest[] | undefined {
  const running = runningMainHostedTurn(target);
  return (
    running && withBackgroundInputs(chatKey(target), running.inputRequests)
  );
}
