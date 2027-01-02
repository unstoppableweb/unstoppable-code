import type {
  ChatSendMessageRequest,
  PersistedHostQueuedMessage,
} from '@canopy/desktop-shared/types';
import type { MovedQueueMessage } from '@canopy/core-runtime/node/chat/queue/chat-queue-service';
import type { InputRow } from '@canopy/core-runtime/node/chat/state/services/chat-input-delivery-state';

interface ReturnedPrompt {
  userMessageId: string;
  revision: number;
}

type QueueRow = PersistedHostQueuedMessage;

interface MarkedQueueRow extends QueueRow {
  returnedPrompts?: readonly ReturnedPrompt[];
}

interface MarkedInputRow extends InputRow {
  returnedPrompts?: readonly ReturnedPrompt[];
}

export function returnedPromptsOf(
  row: QueueRow | InputRow | undefined,
): readonly ReturnedPrompt[] {
  const marked: MarkedQueueRow | MarkedInputRow | undefined = row;
  return marked?.returnedPrompts ?? [];
}

export function withReturnedPrompts<Row extends QueueRow | InputRow>(
  row: Row,
  returnedPrompts: readonly ReturnedPrompt[],
): Row {
  if (returnedPrompts.length > 0) return { ...row, returnedPrompts };
  return returnedPromptsOf(row).length > 0
    ? { ...row, returnedPrompts: undefined }
    : row;
}

function messageIds(
  request: Pick<
    ChatSendMessageRequest,
    'userMessageId' | 'consolidatedWatcherUserMessageIds'
  >,
): string[] {
  return [
    request.userMessageId,
    ...(request.consolidatedWatcherUserMessageIds ?? []),
  ];
}

export function returnPrompts(
  request: ChatSendMessageRequest,
  revision: number,
): ReturnedPrompt[] {
  return messageIds(request).map((userMessageId) => ({
    userMessageId,
    revision,
  }));
}

interface MissingReturn {
  rowId: string;
  mark: ReturnedPrompt;
}

interface CarriedRows {
  rows: QueueRow[];
  committed: (withdrawn: readonly ChatSendMessageRequest[]) => void;
}

export class ReturnedPromptMarks {
  private readonly missingByChat = new Map<string, readonly MissingReturn[]>();

  public carry(
    chatKey: string,
    rows: readonly QueueRow[],
    previousRows: readonly QueueRow[],
    moves: readonly MovedQueueMessage[],
    handedOver: readonly ReturnedPrompt[] = [],
    receiver?: string,
  ): CarriedRows {
    const marks = new Map<QueueRow, Map<string, ReturnedPrompt>>();
    const give = (row: QueueRow | undefined, mark: ReturnedPrompt): boolean => {
      if (!row || !messageIds(row.request).includes(mark.userMessageId))
        return false;
      const held = marks.get(row) ?? new Map<string, ReturnedPrompt>();
      const other = held.get(mark.userMessageId);
      if (!other || other.revision < mark.revision)
        held.set(mark.userMessageId, mark);
      marks.set(row, held);
      return true;
    };
    const seen = this.missingByChat.get(chatKey) ?? [];
    const missing = [
      ...previousRows.flatMap((row) =>
        returnedPromptsOf(row).map((mark) => ({ rowId: row.id, mark })),
      ),
      ...seen,
    ].filter(({ rowId, mark }) => {
      const carriers = rows.filter(({ request }) =>
        messageIds(request).includes(mark.userMessageId),
      );
      return !give(
        carriers.find(({ id }) => id === rowId) ??
          carriers.find(({ id }) =>
            moves.some(
              (move) =>
                move.userMessageId === mark.userMessageId &&
                move.fromRowId === rowId &&
                move.toRowId === id,
            ),
          ),
        mark,
      );
    });
    const candidates = rows.filter(
      ({ request }) => request.userMessageId === receiver,
    );
    const receiving =
      candidates.find(({ id }) => !previousRows.some((row) => row.id === id)) ??
      candidates[0];
    for (const mark of handedOver) give(receiving, mark);
    this.missingByChat.set(chatKey, [
      ...seen,
      ...missing.filter((entry) => !seen.includes(entry)),
    ]);
    return {
      rows: rows.map((row) =>
        withReturnedPrompts(row, Array.from(marks.get(row)?.values() ?? [])),
      ),
      committed: (withdrawn): void => {
        const ended = new Set(withdrawn.flatMap(messageIds));
        const settled = new Set([
          ...seen.filter((entry) => !missing.includes(entry)),
          ...missing.filter(({ mark }) => ended.has(mark.userMessageId)),
        ]);
        const left = (this.missingByChat.get(chatKey) ?? []).filter(
          (entry) => !settled.has(entry),
        );
        if (left.length > 0) this.missingByChat.set(chatKey, left);
        else this.missingByChat.delete(chatKey);
      },
    };
  }
}

export function returnedPromptRevision(
  queuedMessages: readonly QueueRow[] | undefined,
  userMessageId: string,
): number | undefined {
  return returnedPromptsOf(
    queuedMessages?.find(
      (row) =>
        row.dispatching === true && row.request.userMessageId === userMessageId,
    ),
  ).find((mark) => mark.userMessageId === userMessageId)?.revision;
}
