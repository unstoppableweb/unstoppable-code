import {
  pairedTurns,
  turns,
  type MainHostedTurn,
} from './daemon-chat-main-hosted-turn';
import { holdsPendingChatLaunch } from './daemon-chat-send-launch';
import {
  chatKey,
  noteKey,
  openedPaired,
  queuedPaired,
  turnKey,
} from './main-hosted-prompts';
import type { MainHostedTurnTarget } from './main-hosted-turn-types';

export function pairedTurnOf(
  target: MainHostedTurnTarget,
): MainHostedTurn | undefined {
  return pairedTurns.get(turnKey(target, target.userMessageId));
}

export function wasPairedMessageOpened(target: MainHostedTurnTarget): boolean {
  return openedPaired.has(turnKey(target, target.userMessageId));
}

export function notePairedMessageOpened(target: MainHostedTurnTarget): void {
  noteKey(openedPaired, turnKey(target, target.userMessageId));
}

export function wasPairedMessageQueued(target: MainHostedTurnTarget): boolean {
  return queuedPaired.has(turnKey(target, target.userMessageId));
}

export function holdsUnopenedMainHostedTurn(
  target: Omit<MainHostedTurnTarget, 'userMessageId'>,
): boolean {
  for (const turn of turns.values())
    if (
      !turn.wasOpened &&
      !turn.hasEnded &&
      chatKey(turn.target) === chatKey(target)
    )
      return true;
  return holdsPendingChatLaunch(target);
}
