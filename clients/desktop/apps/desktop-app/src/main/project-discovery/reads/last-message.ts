import { finalReplyMessage } from '@canopy/core-runtime/node/chat/reply-wait';
import type { PersistedChatMessage } from '@canopy/agent-transcript';
import type {
  LastMessageResult,
  VisibleMessage,
} from '@canopy/desktop-shared/lib/project-reads';
import { serializeVisibleReadMessage } from '@canopy/desktop-shared/lib/chat-history-serialization';
import { DiscoveryError } from '../errors';
import type { ChatReadAddress, ChatReadContext } from '../chat-target';
import { RAW_PAGE_BUDGET, turnLookup } from './transcript';
import type { ReadPage, ReadTurn, TranscriptReader } from './transcript';

export type ChatLastMessageResult<TAddress extends ChatReadAddress> = Omit<
  LastMessageResult,
  'address'
> & { address: TAddress };

export async function getLastUserMessage<TContext extends ChatReadContext>(
  reader: TranscriptReader,
  context: TContext,
): Promise<ChatLastMessageResult<TContext['address']>> {
  let before: number | undefined;

  for (let pageIndex = 0; pageIndex < RAW_PAGE_BUDGET; pageIndex += 1) {
    const page = await reader.readPage({
      ...(before !== undefined ? { before } : {}),
    });
    const currentEnd = before ?? page.totalMessages;
    const start = page.before ?? 0;
    if (
      !Number.isSafeInteger(start) ||
      start < 0 ||
      start > currentEnd ||
      (page.before !== undefined && start >= currentEnd) ||
      page.messages.length !== currentEnd - start
    )
      throw readFailed();

    for (
      let messageIndex = page.messages.length - 1;
      messageIndex >= 0;
      messageIndex -= 1
    ) {
      const message = page.messages[messageIndex];
      if (message === undefined) continue;
      if (serializeVisibleReadMessage(message)?.role !== 'user') continue;

      const ordinal = start + messageIndex;
      const visible = serializeVisibleReadMessage(
        message,
        await turnLookup(reader, ordinal + 1)(ordinal),
      );
      await reader.verifyRevision();
      reader.shown.push(message);
      return toLastMessageResult(context, visible);
    }

    if (page.before === undefined) {
      if (page.messages.length !== currentEnd) throw readFailed();
      await reader.verifyRevision();
      return toLastMessageResult(context, null);
    }
    before = nextBefore(page, before, currentEnd);
  }

  await reader.verifyRevision();
  throw scanBudgetExceeded();
}

export async function getLastAgentResponse<TContext extends ChatReadContext>(
  reader: TranscriptReader,
  context: TContext,
): Promise<ChatLastMessageResult<TContext['address']>> {
  let before: number | undefined;

  for (let pageIndex = 0; pageIndex < RAW_PAGE_BUDGET; pageIndex += 1) {
    const page = await reader.readPage({
      ...(before !== undefined ? { before } : {}),
      view: 'turns',
    });
    const turns = page.turns ?? [];

    const windowStart = page.before ?? 0;
    const orderedTurns = [...turns].sort(
      (left, right) => right.start - left.start || right.end - left.end,
    );
    for (const turn of orderedTurns) {
      if (turn.start < windowStart || !turn.complete) continue;
      const message = finalVisibleAssistantMessage(page, turn);
      if (!message) continue;

      await reader.verifyRevision();
      return toLastMessageResult(
        context,
        message,
        terminalDisposition(context, turn.id),
      );
    }

    if (page.before === undefined) {
      await reader.verifyRevision();
      return toLastMessageResult(context, null);
    }
    before = nextBefore(page, before, before ?? page.totalMessages);
  }

  await reader.verifyRevision();
  throw scanBudgetExceeded();
}

export function finalAssistantMessageInTurn(
  page: ReadPage,
  turn: ReadTurn,
): PersistedChatMessage | undefined {
  return finalReplyMessage(page.messages, turn, readFailed);
}

export function finalVisibleAssistantMessage(
  page: ReadPage,
  turn: ReadTurn,
): VisibleMessage | undefined {
  const message = finalAssistantMessageInTurn(page, turn);
  return message
    ? (serializeVisibleReadMessage(message, turn.id) ?? undefined)
    : undefined;
}

export function nextBefore(
  page: ReadPage,
  currentBefore: number | undefined,
  currentEnd: number,
): number {
  const next = page.before;
  if (
    next === undefined ||
    !Number.isSafeInteger(next) ||
    next < 0 ||
    next >= currentEnd ||
    (currentBefore !== undefined && next >= currentBefore)
  ) {
    throw readFailed();
  }
  return next;
}

function terminalDisposition(
  context: ChatReadContext,
  turnId: string,
): string | undefined {
  return context.turnOutcomes.find((entry) => entry.turnId === turnId)?.outcome;
}

function toLastMessageResult<TContext extends ChatReadContext>(
  context: TContext,
  message: VisibleMessage | null,
  disposition?: string,
): ChatLastMessageResult<TContext['address']> {
  return {
    address: context.address,
    message,
    ...(context.row.session !== undefined
      ? { session: context.row.session }
      : {}),
    ...(disposition !== undefined ? { terminalDisposition: disposition } : {}),
    generatedAt: new Date().toISOString(),
  };
}

function readFailed(): DiscoveryError {
  return new DiscoveryError(
    'execution_failed',
    'Chat transcript could not be read.',
  );
}

export function scanBudgetExceeded(): DiscoveryError {
  return new DiscoveryError(
    'scan_budget_exceeded',
    'Chat transcript scan reached its bounded page limit.',
  );
}
