import type {
  ChatSendMessageRequest,
  ChatSendMessageResult,
} from '@canopy/desktop-shared/types';

export type StoppedSendEnd = 'waits' | 'returned' | 'unknown';

export type SentMessage = Pick<
  ChatSendMessageRequest,
  'projectId' | 'worktreeId' | 'chatId' | 'userMessageId'
>;

const ends = new Map<string, StoppedSendEnd>();
const unasked = new Set<string>();
const MAX_ENDS = 512;
const keyOf = (message: SentMessage): string =>
  JSON.stringify([
    message.projectId,
    message.worktreeId,
    message.chatId,
    message.userMessageId,
  ]);

export function noteStoppedSend(
  message: SentMessage,
  end: StoppedSendEnd,
  beforeAsked = false,
): void {
  const [oldest] = ends.keys();
  if (ends.size >= MAX_ENDS && oldest !== undefined) {
    ends.delete(oldest);
    unasked.delete(oldest);
  }
  const key = keyOf(message);
  ends.set(key, end);
  if (beforeAsked) unasked.add(key);
  else unasked.delete(key);
}

export function mayHaveRunBefore(message: SentMessage): boolean {
  return unasked.has(keyOf(message));
}

export function stoppedSendEnd(
  message: SentMessage,
): StoppedSendEnd | undefined {
  return ends.get(keyOf(message));
}

export function forgetStoppedSend(message: SentMessage): void {
  ends.delete(keyOf(message));
  unasked.delete(keyOf(message));
}

type HeldAnswer = ChatSendMessageResult | 'returned';

interface Hold {
  readonly answer: Promise<HeldAnswer>;
  readonly give?: (answer: HeldAnswer) => void;
}

const holds = new Map<string, Hold>();

export function holdStoppedSend(message: SentMessage): void {
  const key = keyOf(message);
  if (holds.has(key)) return;
  let give: Hold['give'] = () => undefined;
  const answer = new Promise<HeldAnswer>((resolve) => {
    give = resolve;
  });
  holds.set(key, { answer, give });
}

export async function holdRecoveredSend(
  message: SentMessage,
  answer: Promise<ChatSendMessageResult>,
): Promise<ChatSendMessageResult> {
  const key = keyOf(message);
  if (holds.has(key)) return answer;
  const hold = { answer };
  holds.set(key, hold);
  try {
    return await answer;
  } finally {
    if (holds.get(key) === hold) holds.delete(key);
  }
}

export function answerHeldSend(
  message: SentMessage,
  answer: HeldAnswer,
  saving?: Promise<unknown>,
): void {
  const key = keyOf(message);
  const hold = holds.get(key);
  if (!hold?.give) return;
  if (answer === 'returned') noteStoppedSend(message, 'returned', true);
  hold.give(answer);
  const end = (): void => {
    if (holds.get(key) === hold) holds.delete(key);
  };
  if (saving) void saving.then(end, end);
  else end();
}

export const isStoppedSendHeld = (message: SentMessage): boolean =>
  holds.has(keyOf(message));

export class StoppedSendReturnedError extends Error {
  constructor() {
    super('Message stopped before it was sent.');
    this.name = 'StoppedSendReturnedError';
  }
}

export function heldSendAnswer(
  message: SentMessage,
): Promise<ChatSendMessageResult> | undefined {
  return holds.get(keyOf(message))?.answer.then((answer) => {
    if (answer === 'returned') throw new StoppedSendReturnedError();
    return answer;
  });
}

export function resetStoppedSendsForTests(): void {
  ends.clear();
  holds.clear();
  unasked.clear();
}
