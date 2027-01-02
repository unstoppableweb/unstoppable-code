import type { ChatTurnLaunchAttemptGiven } from './chat-host-ports';

export interface DaemonTurnPromptFacts {
  readonly given: ChatTurnLaunchAttemptGiven;
  readonly carriesHistory: boolean;
  readonly startedByOther?: boolean;
  readonly withoutSecrets?: true;
  readonly onLocalModel?: true;
  readonly fromDevice?: true;
  readonly requestsCheckedByApp?: true;
  readonly followsAppTurn?: boolean;
  readonly asksFirst?: true;
  readonly ranWithoutAsking?: true;
}

export type SenderWithoutSecrets = 'agent' | 'unclear';

const prompts = new Map<string, DaemonTurnPromptFacts>();
const senders = new WeakMap<ChatTurnLaunchAttemptGiven, SenderWithoutSecrets>();
const sendingNow = new Set<string>();
const sentNow = new WeakSet<ChatTurnLaunchAttemptGiven>();
const joinedWithoutSecrets = new WeakSet<ChatTurnLaunchAttemptGiven>();

interface SentMessage {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly messageId: string;
}

const keyOfMessage = (sent: SentMessage): string =>
  JSON.stringify([
    sent.projectId,
    sent.worktreeId,
    sent.chatId,
    sent.messageId,
  ]);

export function noteDaemonTurnPrompt(
  turnRunId: string,
  prompt: DaemonTurnPromptFacts,
): () => void {
  prompts.set(turnRunId, prompt);
  return () => void prompts.delete(turnRunId);
}

export function noteDaemonTurnRanWithoutAsking(turnRunId: string): void {
  const prompt = prompts.get(turnRunId);
  if (prompt) prompts.set(turnRunId, { ...prompt, ranWithoutAsking: true });
}

export function noteSenderWithoutSecrets(
  given: ChatTurnLaunchAttemptGiven,
  sender: SenderWithoutSecrets,
): void {
  senders.set(given, sender);
}

export function noteSendingNow(sent: SentMessage): () => void {
  const key = keyOfMessage(sent);
  sendingNow.add(key);
  return () => void sendingNow.delete(key);
}

export function keepSentNow(
  given: ChatTurnLaunchAttemptGiven,
  sent: SentMessage,
): void {
  if (sendingNow.has(keyOfMessage(sent))) sentNow.add(given);
}

export function joinWithoutSecrets(turnRunId: string): boolean {
  const given = prompts.get(turnRunId)?.given;
  if (!given || !sentNow.has(given)) return false;
  joinedWithoutSecrets.add(given);
  return true;
}

export function hasJoinedWithoutSecrets(
  turnRunId: string | undefined,
): boolean {
  const prompt = turnRunId === undefined ? undefined : prompts.get(turnRunId);
  return prompt !== undefined && joinedWithoutSecrets.has(prompt.given);
}

export function senderWithoutSecrets(
  turnRunId: string | undefined,
): SenderWithoutSecrets | undefined {
  const prompt = turnRunId === undefined ? undefined : prompts.get(turnRunId);
  return prompt && prompt.withoutSecrets !== true
    ? senders.get(prompt.given)
    : undefined;
}

export const runsWithoutSecrets = (turnRunId: string | undefined): boolean =>
  (turnRunId !== undefined &&
    prompts.get(turnRunId)?.withoutSecrets === true) ||
  senderWithoutSecrets(turnRunId) !== undefined ||
  hasJoinedWithoutSecrets(turnRunId);

export function daemonTurnPrompt(
  turnRunId: string,
): DaemonTurnPromptFacts | undefined {
  return prompts.get(turnRunId);
}
