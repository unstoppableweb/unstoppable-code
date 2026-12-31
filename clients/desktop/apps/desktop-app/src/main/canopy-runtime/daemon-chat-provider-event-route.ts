import {
  desktopPeer,
  hasMainHostedPeer,
  type MainHostedPeer,
  type OfferedMainHostedSend,
} from './daemon-chat-main-hosted-peer';
import { refused } from './daemon-chat-main-hosted-bridge';
import type { AgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import { answerStopInTime } from './main-hosted-stop-answer';
import { isChatStateConstructionAdmitted } from '../services/chat-state-construction-gate';
import {
  resolveChatMessagingRoute,
  resolveChatSendRoute,
  type ChatSendRouteFacts,
} from './daemon-chat-messaging-route';
import {
  mainHostedUnserved,
  UNSERVED_CLIENT,
  installedClient,
  installMainHostedTurnDaemonClient,
} from './electron-daemon-main-hosted-client';
import {
  cleaning,
  stopRetries,
  forgetStopRetry,
  turnKey,
  resetMainHostedPromptNotesForTests,
} from './main-hosted-prompts';
import type {
  MainHostedTurnOutcome,
  MainHostedTurnTarget,
} from './main-hosted-turn-types';
import {
  tails,
  remoteTurns,
  MainHostedTurn,
  turns,
  backgroundInputs,
  settleAndForgetMainHostedTurn,
  announcedStarts,
  startsBeingTold,
  lastRuns,
  MAX_TURNS,
  pairedTurns,
} from './daemon-chat-main-hosted-turn';
import { runningMainHostedTurn } from './main-hosted-running-turn';
import { bindHeldTurn, mainHostedRetries } from './main-hosted-retries';
import { forgetStoppedSend } from './stopped-send-ends';

export type {
  MainHostedTurnOutcome,
  MainHostedTurnTarget,
  MainHostedTurnClaimFields,
  MainHostedProviderFrame,
  MainHostedIngestOutcome,
  MainHostedInputDelivery,
  MainHostedDroppedKind,
  MainHostedChatEvent,
} from './main-hosted-turn-types';
export {
  mainHostedUnserved,
  planTurnReplaced,
  installMainHostedTurnDaemonClient,
  isRetryableForwardError,
  MAIN_HOSTED_PROMPT_START_WAIT_MS,
} from './electron-daemon-main-hosted-client';
export type {
  MainHostedClaim,
  MainHostedTerminalInput,
  MainHostedOrgMemoryRefusal,
  MainHostedOrgMemoryParams,
  MainHostedOrgMemorySave,
  MainHostedTurnDaemonClient,
} from './electron-daemon-main-hosted-client';
export {
  takesPatchedReply,
  droppedFrameKind,
  tookPrompt,
} from './main-hosted-frames';
export {
  stoppedMainHostedPrompt,
  forgetMainHostedChats,
  hasMainHostedStopRetry,
  retryMainHostedNotice,
  retryMainHostedStop,
  MainHostedDeliveryUnknownError,
  MainHostedPromptNotSentError,
  MainHostedSendStoppedError,
  unsentPromptOf,
  wasClaimedByEarlierRun,
  noteMainHostedPromptOffered,
  unsentMainHostedPrompt,
  closedSendError,
  isMainHostedPromptWithdrawn,
  isMainHostedPromptSent,
  wasInstructionDelivered,
} from './main-hosted-prompts';
export type { UnsentPrompt } from './main-hosted-prompts';
export {
  sendPairedMessage,
  queueHostMessage,
  withOfferedMainHostedTurn,
  offeredMainHostedTurn,
  offeredTurnDecided,
} from './main-hosted-waiting-sends';
export {
  pairedTurnOf,
  notePairedMessageOpened,
  wasPairedMessageOpened,
  wasPairedMessageQueued,
  holdsUnopenedMainHostedTurn,
} from './main-hosted-offers';
export { mainHostedTerminalInput } from './main-hosted-terminal-input';
export {
  askingMainHostedTurn,
  localMainHostedTurn,
  mainHostedTurnFor,
  mainHostedTurnInputs,
  mainKnowsRemoteInput,
  mayTakeRemoteAnswer,
  noteMainHostedAnswerRemote,
  pendingMainHostedTurn,
  runningHostedWakeAfter,
  runningMainHostedTurn,
  worktreeHasMainHostedTurn,
} from './main-hosted-running-turn';
export {
  MainHostedForwardAbortedError,
  isMainHostedPromptQueued,
  reconcileMainHostedPrompt,
  ACCEPTANCE_RESEND,
  START_NOTICE_RETRY,
  MainHostedTurn,
  createMainHostedChatEventSink,
  forgetMainHostedTurn,
  settleAndForgetMainHostedTurn,
} from './daemon-chat-main-hosted-turn';

export function mainHostedTurnsAvailable(): boolean {
  return installedClient !== UNSERVED_CLIENT || hasMainHostedPeer();
}

export function mainHostedServesOwedHistory(): boolean {
  return (
    installedClient.owedHistory !== undefined ||
    (installedClient === UNSERVED_CLIENT && hasMainHostedPeer())
  );
}

export function isMainHostedForwardRoute(
  options: {
    readonly route?: () => AgentHostRoute;
    readonly send?: ChatSendRouteFacts;
  } = {},
): boolean {
  if (isChatStateConstructionAdmitted()) return false;
  const route = options.send
    ? resolveChatSendRoute(options)(options.send)
    : resolveChatMessagingRoute(options)();
  return route === 'in_process';
}

export function forgetMainHostedStops(): void {
  for (const key of [...stopRetries.keys()]) forgetStopRetry(key);
}

bindHeldTurn((chat) => {
  const turn = runningMainHostedTurn(chat);
  if (!turn) return undefined;
  if (!turn.answersMessage || !(turn.promptSent || turn.promptMayHaveLeft))
    return {};
  const inputs = turn.repeatableInputs;
  return {
    userMessageId: turn.target.userMessageId,
    ...(inputs?.length && { inputs }),
    ranOnOwnLogin: turn.ranOnOwnLogin,
    accounts: turn.accountsAtStart,
  };
});

export function openMainHostedTurn(
  target: MainHostedTurnTarget,
  peer?: MainHostedPeer,
  offer?: OfferedMainHostedSend,
): MainHostedTurn {
  const key = turnKey(target, target.userMessageId);
  const existing = turns.get(key);
  if (existing) {
    const original = existing.target.remoteBridge;
    const incoming = target.remoteBridge;
    if (
      original?.bridgeId !== incoming?.bridgeId ||
      original?.controllerDeviceId !== incoming?.controllerDeviceId ||
      original?.ownerInstance !== incoming?.ownerInstance
    )
      throw refused('pairing_revoked');
    if (offer && !existing.isFrom(offer)) throw refused('send_on_its_way');
    return existing;
  }
  forgetStoppedSend(target);
  if (turns.size + cleaning.size >= MAX_TURNS)
    throw mainHostedUnserved('core.chat.message.send');
  const turn = new MainHostedTurn(
    {
      ...(target.remoteBridge
        ? { remoteBridge: { ...target.remoteBridge } }
        : {}),
      projectId: target.projectId,
      worktreeId: target.worktreeId,
      chatId: target.chatId,
      userMessageId: target.userMessageId,
    },
    peer ?? defaultPeer(),
    offer,
  );
  turns.set(key, turn);
  mainHostedRetries()?.turnOpened(turn.target);
  return turn;
}

const defaultPeer = (): MainHostedPeer | undefined =>
  installedClient === UNSERVED_CLIENT && hasMainHostedPeer()
    ? desktopPeer
    : undefined;

export function saveOnlyMainHostedTurn(
  target: Omit<MainHostedTurnTarget, 'remoteBridge'>,
  assertStoppedOwner?: () => Promise<void>,
): MainHostedTurn {
  return new MainHostedTurn(
    target,
    installedClient === UNSERVED_CLIENT
      ? { ...desktopPeer, assertStoppedOwner }
      : undefined,
  );
}

export async function closeMainHostedTurn(
  turn: MainHostedTurn,
  outcome: MainHostedTurnOutcome,
): Promise<void> {
  if (outcome === 'cancelled' && turn.inputs.awaitingStop) return;
  if (outcome === 'cancelled' && turn.endsWithReload) return;
  const closed = settleAndForgetMainHostedTurn(turn, outcome);
  await (outcome === 'cancelled' ? answerStopInTime(closed) : closed);
}

export function resetMainHostedTurnsForTests(): void {
  for (const turn of turns.values()) turn.inputs.release();
  turns.clear();
  backgroundInputs.clear();
  for (const lifetime of cleaning.keys()) lifetime.abort();
  cleaning.clear();
  stopRetries.clear();
  resetMainHostedPromptNotesForTests();
  pairedTurns.clear();
  remoteTurns.clear();
  tails.clear();
  announcedStarts.clear();
  startsBeingTold.clear();
  lastRuns.clear();
  installMainHostedTurnDaemonClient(undefined);
}
