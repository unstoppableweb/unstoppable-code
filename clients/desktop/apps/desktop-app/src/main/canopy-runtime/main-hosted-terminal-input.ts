import { randomUUID } from 'node:crypto';
import {
  createMainHostedPeer,
  desktopPeer,
  hasTerminalInputPeer,
} from './daemon-chat-main-hosted-peer';
import {
  TERMINAL,
  type MainHostedTerminalInput,
  mainHostedUnserved,
  UNSERVED_CLIENT,
  installedClient,
  sendTerminalChange,
} from './electron-daemon-main-hosted-client';
import {
  mainHostedTurnFor,
  pendingMainHostedTurn,
  runningMainHostedTurn,
} from './main-hosted-running-turn';
import type { MainHostedTurnTarget } from './main-hosted-turn-types';

const OBSERVE = 'core.chat.inputDelivery.observe';

export async function mainHostedTerminalInput(
  target: MainHostedTurnTarget,
  change: MainHostedTerminalInput,
  claimKey?: string,
): Promise<boolean> {
  const own = mainHostedTurnFor(target, target.userMessageId);
  const turn =
    change.action === 'claim' || change.action === 'restore'
      ? own
      : (runningMainHostedTurn(target) ?? own);
  const { projectId, worktreeId, chatId } = target;
  if (change.action === 'observe') {
    if (!turn?.isClaimed) throw mainHostedUnserved(OBSERVE);
    const { attemptId } = change;
    const result = await turn.forward({
      source: 'terminal',
      mutationId: `chat-terminal:${chatId}:${attemptId}:picked-up`,
      data: {
        type: 'canopy_input_delivery',
        provider: 'claude',
        generation: 'managed-terminal',
        attemptId,
        phase: 'picked-up',
      },
    });
    return result.outcome === 'applied';
  }
  const opening = pendingMainHostedTurn(target);
  if (opening && !turn && opening !== own) throw mainHostedUnserved(TERMINAL);
  const {
    inputId = target.userMessageId,
    mutationId = claimKey ?? randomUUID(),
    ...input
  } = change;
  if (
    input.action === 'retain' &&
    ((!input.agentSend && !input.nativeAutomationRunInputId) ||
      (input.nativeAutomationRunInputId !== undefined &&
        input.nativeAutomationRunInputId !== inputId) ||
      (input.agentSend &&
        input.agentSend.agentSenderProvenance?.acceptedInputId !== inputId))
  )
    throw mainHostedUnserved(TERMINAL);
  const params = {
    scope: { projectId, worktreeId },
    chatId,
    inputId,
    mutationId,
    input,
    _meta: { idempotencyKey: mutationId },
  };
  if (turn && (turn.isClaimed || turn.target === target))
    return turn.terminalChange(params);
  if (installedClient !== UNSERVED_CLIENT)
    return sendTerminalChange(installedClient, params);
  if (!hasTerminalInputPeer()) throw mainHostedUnserved(TERMINAL);
  const lifetime = new AbortController();
  const client = createMainHostedPeer(target, desktopPeer, lifetime.signal);
  try {
    return await sendTerminalChange(client, params);
  } finally {
    lifetime.abort();
  }
}
