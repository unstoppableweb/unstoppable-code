import { createHash } from 'node:crypto';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import type { MainHostedClaimProbe } from './daemon-chat-main-hosted-peer';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import {
  MainHostedStopUnconfirmedError,
  answerStopInTime,
} from './main-hosted-stop-answer';
import type { MainHostedTurnTarget } from './main-hosted-turn-types';
import type { InstalledClient } from './electron-daemon-main-hosted-client';

export const unsentPrompts = new Map<string, UnsentPrompt>();

export const unconfirmedPrompts = new Map<
  string,
  MainHostedClaimProbe & { readonly retryUsageResume: boolean }
>();

export const droppedPrompts = new Set<string>();

export const withdrawnPrompts = new Set<string>();

export const stoppedPrompts = new Set<string>();

export function stoppedMainHostedPrompt(target: MainHostedTurnTarget): boolean {
  return stoppedPrompts.has(turnKey(target, target.userMessageId));
}

export const MAX_UNSENT_PROMPTS = 512;

export const cleaning = new Map<AbortController, string>();

interface StopRetry {
  readonly chat: string;
  readonly press?: string;
  confirm: NonNullable<InstalledClient['confirmStop']>;
  pending?: Promise<boolean>;
}

export const stopRetries = new Map<string, StopRetry>();

export const oldPresses = new Set<string>();

export function forgetStopRetry(key: string): void {
  const prior = stopRetries.get(key);
  if (prior?.press)
    remember(
      oldPresses,
      JSON.stringify([prior.chat, prior.press]),
      MAX_UNSENT_PROMPTS,
    );
  stopRetries.delete(key);
}

export function forgetMainHostedChats(scope: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId?: string;
}): void {
  const { projectId, worktreeId, chatId } = scope;
  const prefix = JSON.stringify([
    projectId,
    worktreeId,
    ...(chatId === undefined ? [] : [chatId]),
  ]).replace(/\]$/, ',');
  const inScope = (key: string): boolean => key.startsWith(prefix);
  for (const key of [...stopRetries.keys()])
    if (inScope(key)) forgetStopRetry(key);
  for (const [owner, key] of [...cleaning]) if (inScope(key)) owner.abort();
}

export function hasMainHostedStopRetry(
  target: Omit<MainHostedTurnTarget, 'userMessageId'>,
  id: string,
): boolean {
  return stopRetries.has(turnKey(target, id));
}

export function retryMainHostedNotice(
  target: Omit<MainHostedTurnTarget, 'userMessageId'>,
  press: string,
): Promise<boolean> | undefined {
  for (const [key, retry] of stopRetries)
    if (retry.press === press && retry.chat === chatKey(target))
      return confirmRetry(key, retry, false);
  if (oldPresses.has(JSON.stringify([chatKey(target), press])))
    return Promise.resolve(false);
  return undefined;
}

export async function retryMainHostedStop(
  target: Omit<MainHostedTurnTarget, 'userMessageId'>,
  id: string,
  withdrawWaiting: boolean,
): Promise<boolean> {
  const key = turnKey(target, id);
  const retry = stopRetries.get(key);
  if (!retry) return false;
  return confirmRetry(key, retry, withdrawWaiting);
}

function confirmRetry(
  key: string,
  retry: StopRetry,
  withdrawWaiting: boolean,
): Promise<boolean> {
  remember(stoppedPrompts, key, MAX_UNSENT_PROMPTS);
  withdrawnPrompts.delete(key);
  retry.pending ??= retry
    .confirm(false, withdrawWaiting)
    .then((confirmed) => {
      if (!confirmed) throw new MainHostedStopUnconfirmedError(false);
      if (stopRetries.get(key) === retry) forgetStopRetry(key);
      return true;
    })
    .finally(() => {
      retry.pending = undefined;
    });
  return answerStopInTime(retry.pending, () => false);
}

export interface UnsentPrompt {
  readonly claimed: boolean;
  readonly stopped: boolean;
  readonly pressed?: true;
  readonly maybeSent?: true;
}

export const runsHere = new Set<string>();
export const openedPaired = new Set<string>();
export const queuedPaired = new Set<string>();

export function noteKey(keys: Set<string>, key: string): void {
  remember(keys, key, MAX_UNSENT_PROMPTS);
}

export const sentHere = new Set<string>();

export const claimedBefore = new Set<string>();

export const sentPrompts = new Set<string>();

export const MAX_SENT_PROMPTS = 4096;

export const deliveredInstructions = new Set<string>();
export const MAX_DELIVERED_INSTRUCTIONS = 512;

type PendingInstruction = NonNullable<
  ChatSendMessageRequest['pendingSystemInstructions']
>[number];

export function deliveredKey(
  {
    projectId,
    worktreeId,
    chatId,
  }: Omit<MainHostedTurnTarget, 'userMessageId'>,
  { id, text }: PendingInstruction,
): string {
  const digest = createHash('sha256').update(text).digest('hex');
  return JSON.stringify([projectId, worktreeId, chatId, id, digest]);
}

export function wasInstructionDelivered(
  chat: Omit<MainHostedTurnTarget, 'userMessageId'>,
  instruction: PendingInstruction,
): boolean {
  return deliveredInstructions.has(deliveredKey(chat, instruction));
}

export function remember(prompts: Set<string>, key: string, max: number): void {
  prompts.add(key);
  const [oldest] = prompts;
  if (prompts.size > max && oldest !== undefined) prompts.delete(oldest);
}

export function rememberUnsent(key: string, how: UnsentPrompt): void {
  unsentPrompts.set(key, how);
  const [oldest] = unsentPrompts.keys();
  if (unsentPrompts.size > MAX_UNSENT_PROMPTS && oldest !== undefined)
    unsentPrompts.delete(oldest);
}

export class MainHostedPromptNotSentError extends Error {
  constructor(reason: string, inChat = true) {
    super(
      `${inChat ? 'Your message is in this chat but was not sent.' : 'Your message was not sent.'} ${reason}`,
    );
    this.name = 'MainHostedPromptNotSentError';
    classifyError(
      this,
      inChat
        ? 'external.chat_message_saved_not_sent'
        : 'external.chat_message_not_sent',
    );
  }
}

export class MainHostedDeliveryUnknownError extends Error {
  constructor() {
    super(
      "Couldn't confirm whether your message was sent. Check the chat before sending it again.",
    );
    this.name = 'MainHostedDeliveryUnknownError';
    classifyError(this, 'external.chat_message_delivery_unknown');
  }
}

export class MainHostedSendStoppedError extends Error {
  constructor(inChat: boolean) {
    super(
      inChat
        ? 'Your message is in this chat but was not sent. The chat was stopped.'
        : 'The chat was stopped before this message was sent.',
    );
    this.name = 'MainHostedSendStoppedError';
  }
}

export function unsentPromptOf(
  target: MainHostedTurnTarget,
): UnsentPrompt | undefined {
  return unsentPrompts.get(turnKey(target, target.userMessageId));
}

export function wasClaimedByEarlierRun(target: MainHostedTurnTarget): boolean {
  return claimedBefore.has(turnKey(target, target.userMessageId));
}

export function noteMainHostedPromptOffered(
  target: MainHostedTurnTarget,
): void {
  unconfirmedPrompts.delete(turnKey(target, target.userMessageId));
}

const mayStillWait = (): Error =>
  classifyError(
    new Error(
      'This message may still be waiting. Check the chat before sending another copy.',
    ),
    'external.message_action_in_progress',
  );

export const SEND_AS_NEW =
  'It cannot be sent again from here. Send it as a new message.';

export function unsentMainHostedPrompt(
  target: MainHostedTurnTarget,
): Error | undefined {
  const key = turnKey(target, target.userMessageId);
  if (unconfirmedPrompts.has(key)) return mayStillWait();
  const unsent = unsentPrompts.get(key);
  if (unsent?.maybeSent) return new MainHostedDeliveryUnknownError();
  const inChat = unsent !== undefined;
  return inChat || droppedPrompts.has(key)
    ? new MainHostedPromptNotSentError(SEND_AS_NEW, inChat)
    : undefined;
}

export function closedSendError<T>(
  {
    target,
    waitsAsTold,
  }: { readonly target: MainHostedTurnTarget; readonly waitsAsTold: boolean },
  error: T,
): T | Error {
  if (!(error instanceof MainHostedPromptNotSentError)) return error;
  if (waitsAsTold) return mayStillWait();
  const now = unsentMainHostedPrompt(target);
  return now && !(now instanceof MainHostedPromptNotSentError) ? now : error;
}

export function isMainHostedPromptWithdrawn(
  target: MainHostedTurnTarget,
): boolean {
  return withdrawnPrompts.has(turnKey(target, target.userMessageId));
}

export function isMainHostedPromptSent(target: MainHostedTurnTarget): boolean {
  return sentPrompts.has(turnKey(target, target.userMessageId));
}

export function chatKey(
  target: Omit<MainHostedTurnTarget, 'userMessageId'>,
): string {
  return JSON.stringify([target.projectId, target.worktreeId, target.chatId]);
}

export function turnKey(
  target: Omit<MainHostedTurnTarget, 'userMessageId'>,
  id: string,
): string {
  return JSON.stringify([
    target.projectId,
    target.worktreeId,
    target.chatId,
    id,
  ]);
}

export function resetMainHostedPromptNotesForTests(): void {
  for (const notes of [
    oldPresses,
    unsentPrompts,
    unconfirmedPrompts,
    sentHere,
    claimedBefore,
    droppedPrompts,
    withdrawnPrompts,
    stoppedPrompts,
    sentPrompts,
    deliveredInstructions,
    runsHere,
    openedPaired,
    queuedPaired,
  ])
    notes.clear();
}
