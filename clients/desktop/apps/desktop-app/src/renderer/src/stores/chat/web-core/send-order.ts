export interface CloudSendTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface CloudSendPress {
  readonly target: CloudSendTarget;
  readonly sequence: number;
}

type Holder = 'press' | 'dispatch';

interface Place {
  holder: Holder;
  readonly settled: Promise<void>;
  readonly settle: () => void;
  passedAt?: number;
}

let sequence = 0;
const queues = new Map<string, Map<number, Place>>();
const pressesByMessage = new Map<string, CloudSendPress>();

const chatOf = (target: CloudSendTarget): string =>
  `${target.projectId}/${target.worktreeId}/${target.chatId}`;

function placeOf(press: CloudSendPress): Place | undefined {
  return queues.get(chatOf(press.target))?.get(press.sequence);
}

export function nextCloudSendSequence(): number {
  sequence += 1;
  return sequence;
}

export function pressCloudSend(target: CloudSendTarget): CloudSendPress {
  sequence += 1;
  const press: CloudSendPress = {
    target: {
      projectId: target.projectId,
      worktreeId: target.worktreeId,
      chatId: target.chatId,
    },
    sequence,
  };
  let settle = (): void => undefined;
  const settled = new Promise<void>((resolve) => {
    settle = resolve;
  });
  const chat = chatOf(target);
  const queue = queues.get(chat) ?? new Map<number, Place>();
  queue.set(sequence, { holder: 'press', settled, settle });
  queues.set(chat, queue);
  return press;
}

export function isCloudSendPressed(press: CloudSendPress): boolean {
  return placeOf(press) !== undefined;
}

export function settleCloudSend(press: CloudSendPress): void {
  const chat = chatOf(press.target);
  const queue = queues.get(chat);
  const place = queue?.get(press.sequence);
  if (queue === undefined || place === undefined) return;
  queue.delete(press.sequence);
  if (queue.size === 0) queues.delete(chat);
  place.settle();
}

export function releaseUnclaimedCloudSend(press: CloudSendPress): void {
  if (placeOf(press)?.holder === 'press') settleCloudSend(press);
}

const commandsByMessage = new Map<string, string>();

export function attachCloudSendCommand(
  messageId: string,
  commandId: string,
): void {
  commandsByMessage.set(messageId, commandId);
}

export function claimCloudSendCommand(messageId: string): string | undefined {
  const commandId = commandsByMessage.get(messageId);
  commandsByMessage.delete(messageId);
  return commandId;
}

export function attachCloudSendPress(
  messageId: string,
  press: CloudSendPress,
): void {
  if (placeOf(press) !== undefined) pressesByMessage.set(messageId, press);
}

export function claimCloudSend(messageId: string): CloudSendPress | undefined {
  const press = pressesByMessage.get(messageId);
  pressesByMessage.delete(messageId);
  if (press === undefined) return undefined;
  const place = placeOf(press);
  if (place === undefined) return undefined;
  place.holder = 'dispatch';
  return press;
}

export function whenCloudSendMayPost(press: CloudSendPress): Promise<void> {
  const queue = queues.get(chatOf(press.target));
  if (queue === undefined) return Promise.resolve();
  const earlier: Promise<void>[] = [];
  for (const [placed, place] of queue) {
    if (placed >= press.sequence) break;
    if (place.passedAt !== undefined && place.passedAt < press.sequence)
      continue;
    earlier.push(place.settled);
  }
  return Promise.all(earlier).then(() => undefined);
}

export function skipEarlierCloudSends(target: CloudSendTarget): void {
  for (const place of queues.get(chatOf(target))?.values() ?? [])
    place.passedAt ??= sequence;
}

export function resetCloudSendOrder(): void {
  for (const queue of queues.values())
    for (const place of queue.values()) place.settle();
  queues.clear();
  pressesByMessage.clear();
}
