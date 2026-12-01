import { z } from 'zod';
import type { OwnedWorkspace } from '@/lib/cloud/cloud-service';
import { prisma } from '@/lib/prisma';
import type { ServerAuthorizedToolContext } from '../../types';
import type { OrganizationTarget } from '../../organization-target';
import { toolError, type ToolError } from '../../tool-errors';
import type { ManagedWriteOperation } from './write-receipt';
import {
  derivedCloudProjectOrganizationId,
  resolveCloudProjectForWrite,
} from './common';

export type ManagedLifecycleOperation = 'task_delete' | 'task_chat_archive';

const canonicalId = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u);

const lifecycleProgressSchema = z.strictObject({
  operation: z.enum(['task_delete', 'task_chat_archive']),
  projectId: canonicalId,
  taskId: canonicalId,
  lifecycle: z.enum(['archived', 'deleted']),
  chatId: canonicalId.optional(),
});

const managedQueueCommandSchema = z.strictObject({
  action: z.enum(['edit', 'cancel', 'promote']),
  turnId: z.string().min(1).max(512),
  userMessageId: z.string().min(1).max(512),
  commandId: canonicalId,
  expectedStateVersion: z.string().max(128).regex(/^\d+$/u),
  sourceKey: z.string().min(1).max(512).optional(),
  holdId: canonicalId.optional(),
});

const managedQueueEditHoldSchema = z.strictObject({
  clientKey: canonicalId,
  turnId: z.string().min(1).max(512),
  userMessageId: z.string().min(1).max(512),
  holdId: canonicalId.optional(),
});

const managedQueueCommandPendingSchema = z.strictObject({
  action: z.enum(['edit', 'cancel', 'promote']),
  turnId: z.string().min(1).max(512),
  userMessageId: z.string().min(1).max(512),
});

const managedWriteScopeSchema = z.strictObject({
  operation: z.enum([
    'task_create',
    'task_delete',
    'task_chat_create',
    'task_chat_send',
    'task_chat_queue_update',
    'task_chat_cancel',
    'task_chat_respond',
    'task_chat_archive',
  ]),
  projectId: canonicalId,
  taskId: canonicalId,
  chatId: canonicalId,
  queueCommand: managedQueueCommandSchema.optional(),
  queueEditHold: managedQueueEditHoldSchema.optional(),
  queueCommandPending: managedQueueCommandPendingSchema.optional(),
});

export type ManagedLifecycleProgress = z.infer<typeof lifecycleProgressSchema>;
export type ManagedWriteScope = z.infer<typeof managedWriteScopeSchema>;
export type ManagedQueueCommandEnvelope = z.infer<
  typeof managedQueueCommandSchema
>;
export type ManagedQueueEditHold = z.infer<typeof managedQueueEditHoldSchema>;
export type ManagedQueueCommandPending = z.infer<
  typeof managedQueueCommandPendingSchema
>;

/** Read only the stable, current-policy scope persisted in a pending receipt. */
export function parseManagedWriteScope(
  value: unknown,
  operation: ManagedWriteOperation,
): ManagedWriteScope | null {
  const parsed = managedWriteScopeSchema.safeParse(value);
  return parsed.success && parsed.data.operation === operation
    ? parsed.data
    : null;
}

/** Resolve a receipt's project after rechecking current organization and project policy. */
export async function resolveManagedWriteProject(
  context: ServerAuthorizedToolContext,
  projectId: string,
): Promise<
  | {
      readonly ok: true;
      readonly organization: OrganizationTarget;
      readonly workspace: OwnedWorkspace;
    }
  | { readonly ok: false; readonly error: ToolError }
> {
  const organizationId = await derivedCloudProjectOrganizationId(
    context,
    projectId,
  );
  if (organizationId === null) {
    return {
      ok: false,
      error: toolError('not_found', 'This project was not found.'),
    };
  }
  const authorized = await resolveCloudProjectForWrite(context, {
    organizationId,
    projectId,
  });
  return authorized;
}

/** Reauthorize a saved write result against its current project and organization. */
export async function authorizeManagedWriteProject(
  context: ServerAuthorizedToolContext,
  projectId: string,
): Promise<
  { readonly ok: true } | { readonly ok: false; readonly error: ToolError }
> {
  const authorized = await resolveManagedWriteProject(context, projectId);
  return authorized.ok ? { ok: true } : authorized;
}

/** Read a connection-scoped write receipt before consulting live task/chat state. */
export function readManagedWriteReceipt(
  context: ServerAuthorizedToolContext,
  input: {
    readonly operation: ManagedWriteOperation;
    readonly operationKey: string;
  },
) {
  return (context.db ?? prisma).agentCloudWriteReceipt.findFirst({
    where: {
      agentConnectionId: context.connection.id,
      toolName: input.operation,
      operationKey: input.operationKey,
    },
    select: { argumentsHash: true, status: true, resultJson: true },
  });
}

export function parseManagedLifecycleProgress(
  value: unknown,
): ManagedLifecycleProgress | null {
  const parsed = lifecycleProgressSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export async function readManagedLifecycleReceipt(
  context: ServerAuthorizedToolContext,
  input: {
    readonly operation: ManagedLifecycleOperation;
    readonly operationKey: string;
  },
) {
  return readManagedWriteReceipt(context, input);
}
