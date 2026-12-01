import type { Receipt } from '@canopy/protocol/portable-tasks';
import type { ServerAuthorizedToolContext } from '../../types';
import { deterministicCloudWriteId } from '../../cloud-write-receipts';

export type ManagedWriteOperation =
  | 'task_create'
  | 'task_delete'
  | 'task_update'
  | 'task_chat_create'
  | 'task_chat_update'
  | 'task_chat_send'
  | 'task_chat_queue_update'
  | 'task_chat_cancel'
  | 'task_chat_respond'
  | 'task_chat_archive';

/** One constructor for task/chat receipts, shared by every managed write. */
export function managedWriteReceipt<Operation extends ManagedWriteOperation>(
  context: ServerAuthorizedToolContext,
  input: {
    operation: Operation;
    operationKey: string;
    projectId: string;
    taskId: string;
    chatId?: string | null;
    messageId?: string | null;
    turnId?: string | null;
    queuedMessageId?: string | null;
    delivery?: 'started' | 'queued' | 'steered' | 'interrupting';
    status?: 'accepted' | 'completed' | 'failed';
  },
): Omit<Receipt, 'operation'> & { operation: Operation } {
  return {
    receiptId: deterministicCloudWriteId(context, {
      toolName: input.operation,
      operationKey: input.operationKey,
      purpose: 'receipt',
    }),
    operation: input.operation,
    projectId: input.projectId,
    taskId: input.taskId,
    chatId: input.chatId ?? null,
    messageId: input.messageId ?? null,
    turnId: input.turnId ?? null,
    queuedMessageId: input.queuedMessageId ?? null,
    status: input.status ?? 'completed',
    ...(input.delivery === undefined ? {} : { delivery: input.delivery }),
    createdAt: context.now.toISOString(),
    observedAt: null,
    error: null,
  };
}
