import { AsyncLocalStorage } from 'node:async_hooks';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import { runPairedChatSend } from './agent-chat-send-attempt';
import {
  createMainHostedPeer,
  desktopPeer,
  hasMainHostedPeer,
} from './daemon-chat-main-hosted-peer';
import { turns, type MainHostedTurn } from './daemon-chat-main-hosted-turn';
import {
  installedClient,
  mainHostedUnserved,
  UNSERVED_CLIENT,
  type InstalledClient,
} from './electron-daemon-main-hosted-client';
import { chatKey, noteKey, queuedPaired, turnKey } from './main-hosted-prompts';
import type { MainHostedTurnTarget } from './main-hosted-turn-types';
import type { DaemonHostChatFeature } from './daemon-host-chat-send';

export async function sendPairedMessage(
  target: MainHostedTurnTarget,
  request: ChatSendMessageRequest,
): Promise<void> {
  const lifetime = new AbortController();
  const client: InstalledClient =
    installedClient === UNSERVED_CLIENT && hasMainHostedPeer()
      ? createMainHostedPeer(target, desktopPeer, lifetime.signal)
      : installedClient;
  try {
    const { sendPaired } = client;
    if (!sendPaired) throw mainHostedUnserved('core.chat.message.send');
    await runPairedChatSend(target, () =>
      sendPaired.call(client, target, request),
    );
    noteKey(queuedPaired, turnKey(target, target.userMessageId));
  } finally {
    lifetime.abort();
  }
}

export async function queueHostMessage(
  target: MainHostedTurnTarget,
  request: ChatSendMessageRequest,
  options: {
    readonly feature: DaemonHostChatFeature;
    readonly needsMain: boolean;
  },
): Promise<void> {
  const lifetime = new AbortController();
  const client: InstalledClient =
    installedClient === UNSERVED_CLIENT && hasMainHostedPeer()
      ? createMainHostedPeer(target, desktopPeer, lifetime.signal)
      : installedClient;
  try {
    const { queueHostSend } = client;
    if (!queueHostSend) throw mainHostedUnserved('core.chat.message.send');
    await queueHostSend.call(client, target, request, options);
  } finally {
    lifetime.abort();
  }
}

const offeredDispatch = new AsyncLocalStorage<MainHostedTurn>();

export function withOfferedMainHostedTurn<T>(
  turn: MainHostedTurn,
  run: () => Promise<T>,
): Promise<T> {
  return offeredDispatch.run(turn, run);
}

export function offeredMainHostedTurn(
  target: MainHostedTurnTarget,
): MainHostedTurn | undefined {
  const turn = offeredDispatch.getStore();
  return turn &&
    turnKey(turn.target, turn.target.userMessageId) ===
      turnKey(target, target.userMessageId)
    ? turn
    : undefined;
}

const OFFER_DECISION_WAIT_MS = 60_000;

export async function offeredTurnDecided(
  target: MainHostedTurnTarget,
): Promise<void> {
  if (offeredMainHostedTurn(target)) return;
  const deadline = Date.now() + OFFER_DECISION_WAIT_MS;
  const undecided = (): MainHostedTurn | undefined =>
    [...turns.values()].find(
      (turn) =>
        turn.offered &&
        !turn.isDecided &&
        chatKey(turn.target) === chatKey(target),
    );
  for (let turn = undecided(); turn; turn = undecided()) {
    const left = deadline - Date.now();
    if (left <= 0) return;
    const { decided } = turn;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, left);
      void decided.then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}
