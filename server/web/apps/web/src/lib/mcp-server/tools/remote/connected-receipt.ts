import type { Receipt } from '@canopy/protocol/portable-tasks';
import { deterministicCloudWriteId } from '../../cloud-write-receipts';
import type { ServerAuthorizedToolContext } from '../../types';

type Operation =
  | 'task_create'
  | 'task_update'
  | 'task_hook_pause_set'
  | 'task_delete'
  | 'task_chat_create'
  | 'task_chat_send'
  | 'task_chat_update'
  | 'task_chat_queue_update'
  | 'task_chat_cancel'
  | 'task_chat_respond'
  | 'task_chat_archive';

type ReceiptInput<O extends Operation> = {
  operation: O;
  operationKey: string;
  receiptId?: string;
  projectId?: string | null;
  taskId?: string | null;
  chatId?: string | null;
  messageId?: string | null;
  turnId?: string | null;
  queuedMessageId?: string | null;
  status?: 'accepted' | 'completed' | 'failed';
  delivery?: 'started' | 'queued' | 'steered' | 'interrupting';
};

/** One receipt shape for every connected task/chat write. */
export function connectedReceipt<O extends Operation>(
  context: ServerAuthorizedToolContext,
  input: ReceiptInput<O>,
): Receipt & { operation: O } {
  return {
    receiptId:
      input.receiptId ??
      deterministicCloudWriteId(context, {
        toolName: input.operation,
        operationKey: input.operationKey,
        purpose: 'receipt',
      }),
    operation: input.operation,
    projectId: input.projectId ?? null,
    taskId: input.taskId ?? null,
    chatId: input.chatId ?? null,
    messageId: input.messageId ?? null,
    turnId: input.turnId ?? null,
    queuedMessageId: input.queuedMessageId ?? null,
    status: input.status ?? 'accepted',
    ...(input.delivery === undefined ? {} : { delivery: input.delivery }),
    createdAt: context.now.toISOString(),
    observedAt: null,
    error: null,
  };
}
