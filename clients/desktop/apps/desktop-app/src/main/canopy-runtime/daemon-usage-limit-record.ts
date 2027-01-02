import type { CoreChatUsageLimit } from '@canopy/protocol/canopy-core';
import type {
  UsageLimitedChatEntry,
  UsageLimitedChatTarget,
} from '@canopy/desktop-shared/types';
import {
  desktopChatReader,
  readChatSnapshot,
} from '../lib/chat-snapshot-reader';
import {
  clearUsageLimitedChat,
  readUsageLimitedChats,
} from '../lib/usage-limited-chats-registry';
import {
  recordAndShowUsageLimit,
  signedInAccountEmail,
} from './daemon-agent-session-events';
import {
  showUsageLimitNotice,
  type AcceptedDaemonTurn,
  type DaemonUsageLimit,
  type FailedDaemonTurn,
} from './daemon-usage-limit-notice';

const READER = desktopChatReader('usage-limit-record');
const READ_TIMEOUT_MS = 5_000;

async function boundedRead<T>(
  read: (signal: AbortSignal) => Promise<T>,
): Promise<T | undefined> {
  const abandoned = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      resolve(undefined);
      abandoned.abort();
    }, READ_TIMEOUT_MS);
  });
  try {
    return await Promise.race([
      read(abandoned.signal).catch(() => undefined),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function learnCodexAccount(): Promise<void> {
  if ((await signedInAccountEmail('codex')) !== undefined) return;
  await boundedRead(async () => {
    const { getCachedCodexAuthStatusObserved } =
      await import('../auth/provider-auth-state');
    await getCachedCodexAuthStatusObserved('usage-limit-record');
  });
}

async function readStoredLimit({
  projectId,
  worktreeId,
  chatId,
}: UsageLimitedChatTarget): Promise<CoreChatUsageLimit | undefined> {
  const snapshot = await boundedRead((signal) =>
    readChatSnapshot({ projectId, worktreeId }, READER, chatId, signal),
  );
  const limit = snapshot?.tabs.items.find(
    (item) => item.chatId === chatId,
  )?.usageLimit;
  return limit?.dismissed === true ? undefined : limit;
}

async function readRecord({
  projectId,
  worktreeId,
  chatId,
}: UsageLimitedChatTarget): Promise<UsageLimitedChatEntry | undefined> {
  return (await readUsageLimitedChats()).find(
    (entry) =>
      entry.projectId === projectId &&
      entry.worktreeId === worktreeId &&
      entry.chatId === chatId,
  );
}

export async function clearOlderUsageLimit({
  target,
  turnId,
  acceptedAt,
  again,
}: AcceptedDaemonTurn): Promise<void> {
  const record = await readRecord(target);
  if (!record || (!again && record.interruptedUserMessageId === turnId)) return;
  await clearUsageLimitedChat(target, { onlyIfDetectedBefore: acceptedAt });
}

export async function settleFailedDaemonTurn({
  target,
  turnId,
  current,
}: FailedDaemonTurn): Promise<void> {
  const stored = await readStoredLimit(target);
  if (!stored || !current()) return;
  const { provider, detectedAt } = stored;
  const record =
    turnId === undefined && provider !== 'codex'
      ? undefined
      : await readRecord(target);
  if (
    turnId === undefined &&
    record?.provider === provider &&
    record.detectedAt === detectedAt
  )
    return;
  const recorded =
    turnId !== undefined &&
    record?.provider === provider &&
    record.interruptedUserMessageId === turnId
      ? record
      : undefined;
  if (!recorded && provider !== 'codex') return;
  const resetsAt = stored.resetsAt ?? recorded?.resetsAt;
  const limit: DaemonUsageLimit = {
    ...target,
    provider,
    detectedAt,
    ...(resetsAt === undefined ? {} : { resetsAt }),
    ...(turnId === undefined ? {} : { turnId }),
  };
  if (recorded) {
    if (current()) showUsageLimitNotice(limit);
    return;
  }
  await learnCodexAccount();
  await recordAndShowUsageLimit(limit);
}
