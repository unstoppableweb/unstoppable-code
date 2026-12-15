import { CloudLifecycleConflictError } from '@/lib/cloud/cloud-lifecycle-service';
import { CloudNotFoundError } from '@/lib/cloud/cloud-errors';
import { closeChatTab } from '@/lib/cloud/cloud-service';
import { prisma } from '@/lib/prisma';
import {
  abandonCloudWriteReceipt,
  claimCloudWriteReceipt,
  cloudWriteArgumentsHash,
  completeCloudWriteReceipt,
  readCloudWriteReceiptProgress,
  writeCloudWriteReceiptProgress,
  CloudWriteClaimLostError,
  type CloudWriteClaim,
} from '../../cloud-write-receipts';
import type { ManagedHostRoute } from '../../host-tool';
import type { ToolServiceOutcome } from '../../define-tool';
import { safeDisplayName } from '../../display-name';
import {
  toolError,
  toolErrorResult,
  toolSuccessResult,
  type McpToolResult,
  type ToolError,
} from '../../tool-errors';
import type {
  ServerAuthorizedToolContext,
  ToolPrepareResult,
} from '../../types';
import {
  hostTaskChatArchiveResultSchema,
  type HostTaskChatArchiveInput,
  type HostTaskChatArchiveResult,
} from '../../host-wire/task-chat';
import { mapCloudReadError } from './common';
import { managedWriteReceipt } from './write-receipt';
import {
  resolveCloudTask,
  resolveCloudTaskChat,
  type ResolvedCloudTaskData,
} from './task-identities';
import {
  parseManagedLifecycleProgress,
  resolveManagedWriteProject,
  readManagedLifecycleReceipt,
} from './lifecycle-write';
import { releaseRemoteWriteClaim } from '../remote/remote-write';

const TOOL_NAME = 'task_chat_archive';
const NOT_FOUND_MESSAGE = 'This chat could not be found.';
const UNAVAILABLE_MESSAGE = 'The chat lifecycle could not be changed.';

type AuthorizedTask =
  | { readonly ok: true; readonly value: ResolvedCloudTaskData }
  | { readonly ok: false; readonly error: ToolError };

type ChatLifecycle = 'active' | 'archived';

type TaskChatArchiveArguments = {
  readonly organizationId: string | null;
  readonly taskId: string;
  readonly chatId: string;
};

function unavailable(): ToolError {
  return toolError('unavailable', UNAVAILABLE_MESSAGE, {
    keyedMutation: true,
  });
}

function inProgress(taskId: string): ToolError {
  return toolError(
    'host_in_progress',
    'The chat lifecycle is still being updated. Retry with the same idempotency key.',
    { details: { task_id: taskId } },
  );
}

function outcomeUnknown(): ToolError {
  return toolError(
    'host_outcome_unknown',
    'The chat lifecycle may have changed. Read the chat before retrying with the same key.',
  );
}

function resolveError(error: unknown): ToolError {
  if (error instanceof CloudNotFoundError) {
    return toolError('not_found', NOT_FOUND_MESSAGE);
  }
  try {
    return mapCloudReadError(error, {
      notFound: NOT_FOUND_MESSAGE,
      unavailable: UNAVAILABLE_MESSAGE,
    });
  } catch {
    return unavailable();
  }
}

function lifecycleError(error: unknown): ToolError {
  if (error instanceof CloudLifecycleConflictError) {
    return toolError(
      'conflict',
      'The chat changed before its lifecycle could be updated.',
    );
  }
  return resolveError(error);
}

function ownerChatRefusal(
  input: HostTaskChatArchiveInput,
  target: ResolvedCloudTaskData,
): ToolError | null {
  return target.task.kind === 'work_entry' &&
    input.chatId === target.task.row.ownerChat.externalId
    ? toolError(
        'invalid_argument',
        'Use task_delete to close the task’s main chat.',
      )
    : null;
}

function canonicalArguments(
  input: HostTaskChatArchiveInput,
  target: ResolvedCloudTaskData,
): TaskChatArchiveArguments {
  return canonicalArgumentsForOrganization(
    input,
    target.organization?.externalId ?? null,
  );
}

function canonicalArgumentsForOrganization(
  input: HostTaskChatArchiveInput,
  organizationId: string | null,
): TaskChatArchiveArguments {
  return {
    organizationId,
    taskId: input.taskId,
    chatId: input.chatId,
  };
}

async function resolveTaskForArchive(
  input: HostTaskChatArchiveInput,
  context: ServerAuthorizedToolContext,
): Promise<AuthorizedTask> {
  try {
    const resolved = await resolveCloudTask(
      context,
      { taskId: input.taskId },
      { mode: 'write', includeArchived: true },
    );
    return resolved.ok
      ? { ok: true, value: resolved }
      : { ok: false, error: resolved.error };
  } catch (error) {
    return { ok: false, error: resolveError(error) };
  }
}

async function resolveActiveChat(
  input: HostTaskChatArchiveInput,
  context: ServerAuthorizedToolContext,
): Promise<
  { readonly ok: true } | { readonly ok: false; readonly error: ToolError }
> {
  try {
    const resolved = await resolveCloudTaskChat(
      context,
      { taskId: input.taskId, chatId: input.chatId },
      { mode: 'write' },
    );
    return resolved.ok ? { ok: true } : { ok: false, error: resolved.error };
  } catch (error) {
    return { ok: false, error: resolveError(error) };
  }
}

function progressMatches(
  value: unknown,
  target: ResolvedCloudTaskData,
  input: HostTaskChatArchiveInput,
): boolean {
  const progress = parseManagedLifecycleProgress(value);
  return (
    progress !== null &&
    progress.operation === TOOL_NAME &&
    progress.projectId === target.workspace.externalId &&
    progress.taskId === input.taskId &&
    progress.chatId === input.chatId &&
    progress.lifecycle === 'archived'
  );
}

async function readChatLifecycle(
  context: ServerAuthorizedToolContext,
  target: ResolvedCloudTaskData,
  input: HostTaskChatArchiveInput,
): Promise<ChatLifecycle | null> {
  const db = context.db ?? prisma;
  const row =
    target.task.kind === 'worktree'
      ? await db.cloudChat.findFirst({
          where: {
            externalId: input.chatId,
            workspaceId: target.workspace.id,
            cloudWorktreeId: target.task.row.id,
            purgedAt: null,
            provisioningState: 'READY',
            delegationClaimedAt: null,
          },
          select: { archivedAt: true },
        })
      : await db.cloudChat.findFirst({
          where: {
            externalId: input.chatId,
            workspaceId: target.workspace.id,
            purgedAt: null,
            provisioningState: 'READY',
            delegationClaimedAt: null,
            OR: [
              {
                externalId: target.task.row.ownerChat.externalId,
                taskChatExternalId: null,
              },
              { taskChatExternalId: target.task.row.ownerChat.externalId },
            ],
          },
          select: { archivedAt: true },
        });
  if (row === null) return null;
  return row.archivedAt === null ? 'active' : 'archived';
}

function outputFor(
  input: HostTaskChatArchiveInput,
  target: ResolvedCloudTaskData,
  context: ServerAuthorizedToolContext,
): HostTaskChatArchiveResult {
  return {
    host: 'linux-managed',
    chatId: input.chatId,
    lifecycle: 'archived',
    receipt: managedWriteReceipt(context, {
      operation: TOOL_NAME,
      operationKey: input.idempotencyKey,
      projectId: target.workspace.externalId,
      taskId: input.taskId,
      chatId: input.chatId,
      status: 'completed',
    }),
  };
}

function storedResult(
  result: unknown,
): ToolServiceOutcome<HostTaskChatArchiveResult> {
  const parsed = hostTaskChatArchiveResultSchema.safeParse(result);
  return parsed.success
    ? { ok: true, output: parsed.data, text: 'Chat archived.' }
    : { ok: false, error: unavailable() };
}

async function readTargetAndReceipt(
  input: HostTaskChatArchiveInput,
  context: ServerAuthorizedToolContext,
): Promise<
  | { readonly ok: false; readonly error: ToolError }
  | {
      readonly ok: true;
      readonly target: ResolvedCloudTaskData;
      readonly argumentsHash: string;
      readonly row: Awaited<ReturnType<typeof readManagedLifecycleReceipt>>;
    }
> {
  const resolved = await resolveTaskForArchive(input, context);
  if (!resolved.ok) return resolved;
  const target = resolved.value;
  const refusal = ownerChatRefusal(input, target);
  if (refusal !== null) return { ok: false, error: refusal };
  const argumentsHash = cloudWriteArgumentsHash(
    canonicalArguments(input, target),
  );
  const row = await readManagedLifecycleReceipt(context, {
    operation: TOOL_NAME,
    operationKey: input.idempotencyKey,
  });
  return { ok: true, target, argumentsHash, row };
}

function receiptConflict(): ToolError {
  return toolError(
    'idempotency_conflict',
    'This idempotency key was used for a different chat lifecycle request.',
  );
}

function storedReceiptOutcome(
  row: NonNullable<Awaited<ReturnType<typeof readManagedLifecycleReceipt>>>,
  argumentsHash: string,
): ToolServiceOutcome<HostTaskChatArchiveResult> | null {
  if (row.argumentsHash !== argumentsHash) {
    return { ok: false, error: receiptConflict() };
  }
  if (row.status === 'COMPLETED' && row.resultJson !== null) {
    return storedResult(row.resultJson);
  }
  return null;
}

type ReceiptInspection =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'pending';
      readonly progress: ReturnType<typeof parseManagedLifecycleProgress>;
      readonly argumentsHash: string | null;
    }
  | {
      readonly kind: 'return';
      readonly outcome: ToolServiceOutcome<HostTaskChatArchiveResult>;
    };

async function inspectReceipt(
  input: HostTaskChatArchiveInput,
  context: ServerAuthorizedToolContext,
): Promise<ReceiptInspection> {
  let row: Awaited<ReturnType<typeof readManagedLifecycleReceipt>>;
  try {
    row = await readManagedLifecycleReceipt(context, {
      operation: TOOL_NAME,
      operationKey: input.idempotencyKey,
    });
  } catch {
    return { kind: 'return', outcome: { ok: false, error: unavailable() } };
  }
  if (row === null) return { kind: 'none' };
  if (row.status === 'PENDING') {
    const progress = parseManagedLifecycleProgress(row.resultJson);
    if (
      progress === null ||
      progress.operation !== TOOL_NAME ||
      progress.lifecycle !== 'archived'
    ) {
      return { kind: 'pending', progress: null, argumentsHash: null };
    }
    try {
      const authorized = await resolveManagedWriteProject(
        context,
        progress.projectId,
      );
      if (!authorized.ok) return { kind: 'return', outcome: authorized };
      const argumentsHash = cloudWriteArgumentsHash(
        canonicalArgumentsForOrganization(
          input,
          authorized.organization.externalId,
        ),
      );
      if (row.argumentsHash !== argumentsHash) {
        return {
          kind: 'return',
          outcome: { ok: false, error: receiptConflict() },
        };
      }
      if (
        progress.taskId !== input.taskId ||
        progress.chatId !== input.chatId
      ) {
        return { kind: 'pending', progress: null, argumentsHash: null };
      }
      return { kind: 'pending', progress, argumentsHash };
    } catch {
      return { kind: 'return', outcome: { ok: false, error: unavailable() } };
    }
  }
  const saved = storedResult(row.resultJson);
  if (!saved.ok) return { kind: 'return', outcome: saved };
  const projectId = saved.output.receipt.projectId;
  if (projectId === null) {
    return { kind: 'return', outcome: { ok: false, error: unavailable() } };
  }
  try {
    const authorized = await resolveManagedWriteProject(context, projectId);
    if (!authorized.ok) return { kind: 'return', outcome: authorized };
    const expectedHash = cloudWriteArgumentsHash(
      canonicalArgumentsForOrganization(
        input,
        authorized.organization.externalId,
      ),
    );
    return row.argumentsHash === expectedHash
      ? { kind: 'return', outcome: saved }
      : { kind: 'return', outcome: { ok: false, error: receiptConflict() } };
  } catch {
    return { kind: 'return', outcome: { ok: false, error: unavailable() } };
  }
}

async function prepareManaged(
  input: HostTaskChatArchiveInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolPrepareResult> {
  const inspection = await inspectReceipt(input, context);
  if (inspection.kind === 'return') {
    return inspection.outcome.ok
      ? {
          ok: true,
          resolvedTargets: [
            { resourceKind: 'chat', displayName: safeDisplayName('Chat') },
          ],
        }
      : { ok: false, error: inspection.outcome.error };
  }
  if (inspection.kind === 'pending') {
    return inspection.progress === null
      ? { ok: false, error: unavailable() }
      : {
          ok: true,
          resolvedTargets: [
            { resourceKind: 'chat', displayName: safeDisplayName('Chat') },
          ],
        };
  }
  const resolved = await readTargetAndReceipt(input, context);
  if (!resolved.ok) return resolved;
  const receiptOutcome =
    resolved.row === null
      ? null
      : storedReceiptOutcome(resolved.row, resolved.argumentsHash);
  if (receiptOutcome !== null) {
    return receiptOutcome.ok
      ? {
          ok: true,
          resolvedTargets: [
            { resourceKind: 'chat', displayName: safeDisplayName('Chat') },
          ],
        }
      : { ok: false, error: receiptOutcome.error };
  }
  if (
    resolved.row !== null &&
    progressMatches(resolved.row.resultJson, resolved.target, input) &&
    (await readChatLifecycle(context, resolved.target, input)) === 'archived'
  ) {
    return {
      ok: true,
      resolvedTargets: [
        { resourceKind: 'chat', displayName: safeDisplayName('Chat') },
      ],
    };
  }
  const active = await resolveActiveChat(input, context);
  if (!active.ok) return active;
  return {
    ok: true,
    resolvedTargets: [
      { resourceKind: 'chat', displayName: safeDisplayName('Chat') },
    ],
  };
}

async function authorizeManaged(
  input: HostTaskChatArchiveInput,
  context: ServerAuthorizedToolContext,
): Promise<
  { readonly ok: true } | { readonly ok: false; readonly error: ToolError }
> {
  const inspection = await inspectReceipt(input, context);
  if (inspection.kind === 'return') {
    return inspection.outcome.ok
      ? { ok: true }
      : { ok: false, error: inspection.outcome.error };
  }
  if (inspection.kind === 'pending') {
    return inspection.progress === null
      ? { ok: false, error: unavailable() }
      : { ok: true };
  }
  const resolved = await readTargetAndReceipt(input, context);
  if (!resolved.ok) return resolved;
  const receiptOutcome =
    resolved.row === null
      ? null
      : storedReceiptOutcome(resolved.row, resolved.argumentsHash);
  if (receiptOutcome !== null) {
    return receiptOutcome.ok
      ? { ok: true }
      : { ok: false, error: receiptOutcome.error };
  }
  if (
    resolved.row !== null &&
    progressMatches(resolved.row.resultJson, resolved.target, input) &&
    (await readChatLifecycle(context, resolved.target, input)) === 'archived'
  ) {
    return { ok: true };
  }
  return resolveActiveChat(input, context);
}

async function reconcileManaged(
  input: HostTaskChatArchiveInput,
  context: ServerAuthorizedToolContext,
): Promise<McpToolResult | null> {
  const inspection = await inspectReceipt(input, context);
  if (inspection.kind === 'return') {
    return inspection.outcome.ok
      ? toolSuccessResult(inspection.outcome.output, inspection.outcome.text)
      : toolErrorResult(inspection.outcome.error);
  }
  if (inspection.kind === 'pending') {
    if (inspection.progress === null) return toolErrorResult(unavailable());
    const resolved = await resolveTaskForArchive(input, context);
    if (!resolved.ok) {
      return resolved.error.code === 'not_found'
        ? null
        : toolErrorResult(resolved.error);
    }
    if (!progressMatches(inspection.progress, resolved.value, input)) {
      return null;
    }
    if (
      (await readChatLifecycle(context, resolved.value, input)) !== 'archived'
    ) {
      return null;
    }
    return toolSuccessResult(
      outputFor(input, resolved.value, context),
      'Chat archived.',
    );
  }
  const resolved = await readTargetAndReceipt(input, context);
  if (!resolved.ok) return toolErrorResult(resolved.error);
  const { target, row, argumentsHash } = resolved;
  if (row === null) {
    const active = await resolveActiveChat(input, context);
    return active.ok ? null : toolErrorResult(active.error);
  }
  if (row.argumentsHash !== argumentsHash) {
    return toolErrorResult(receiptConflict());
  }
  if (row.status === 'COMPLETED' && row.resultJson !== null) {
    const output = storedResult(row.resultJson);
    return output.ok
      ? toolSuccessResult(output.output, output.text)
      : toolErrorResult(output.error);
  }
  if (
    progressMatches(row.resultJson, target, input) &&
    (await readChatLifecycle(context, target, input)) === 'archived'
  ) {
    const output = outputFor(input, target, context);
    return toolSuccessResult(output, 'Chat archived.');
  }
  const active = await resolveActiveChat(input, context);
  return active.ok ? null : toolErrorResult(active.error);
}

async function finish(
  input: HostTaskChatArchiveInput,
  target: ResolvedCloudTaskData,
  context: ServerAuthorizedToolContext,
  claimToken: string,
): Promise<ToolServiceOutcome<HostTaskChatArchiveResult>> {
  const output = outputFor(input, target, context);
  try {
    const completed = await completeCloudWriteReceipt(context, {
      toolName: TOOL_NAME,
      operationKey: input.idempotencyKey,
      claimToken,
      result: output,
    });
    return storedResult(completed);
  } catch {
    return storedResult(output);
  }
}

async function runManaged(
  input: HostTaskChatArchiveInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolServiceOutcome<HostTaskChatArchiveResult>> {
  const inspection = await inspectReceipt(input, context);
  if (inspection.kind === 'return') return inspection.outcome;
  if (inspection.kind === 'pending' && inspection.progress === null) {
    return { ok: false, error: unavailable() };
  }
  let target: ResolvedCloudTaskData | undefined;
  let argumentsHash: string;
  if (inspection.kind === 'pending') {
    if (inspection.argumentsHash === null) {
      return { ok: false, error: unavailable() };
    }
    argumentsHash = inspection.argumentsHash;
  } else {
    const resolved = await readTargetAndReceipt(input, context);
    if (!resolved.ok) return resolved;
    target = resolved.target;
    argumentsHash = resolved.argumentsHash;
    const active = await resolveActiveChat(input, context);
    if (!active.ok) return active;
  }

  let claim: CloudWriteClaim;
  try {
    claim = await claimCloudWriteReceipt(context, {
      toolName: TOOL_NAME,
      operationKey: input.idempotencyKey,
      argumentsHash,
    });
  } catch {
    return { ok: false, error: unavailable() };
  }
  if (claim.kind === 'conflict') {
    return { ok: false, error: receiptConflict() };
  }
  if (claim.kind === 'replay') {
    const latest = await inspectReceipt(input, context);
    return latest.kind === 'return'
      ? latest.outcome
      : { ok: false, error: unavailable() };
  }
  if (claim.kind === 'in_progress') {
    const latest =
      inspection.kind === 'pending'
        ? inspection
        : await inspectReceipt(input, context);
    if (latest.kind === 'return') return latest.outcome;
    if (latest.kind !== 'pending' || latest.progress === null) {
      return { ok: false, error: unavailable() };
    }
    return { ok: false, error: inProgress(input.taskId) };
  }
  const claimToken = claim.claimToken;
  const resumedClaim = claim.kind === 'resume';
  const releaseResumedClaim = async () => {
    if (!resumedClaim) return;
    await releaseRemoteWriteClaim(context, {
      toolName: TOOL_NAME,
      operationKey: input.idempotencyKey,
      claimToken,
    }).catch(() => undefined);
  };

  if (resumedClaim) {
    let rawProgress: unknown | null;
    try {
      rawProgress = await readCloudWriteReceiptProgress(context, {
        toolName: TOOL_NAME,
        operationKey: input.idempotencyKey,
        claimToken,
      });
    } catch {
      await releaseResumedClaim();
      return { ok: false, error: outcomeUnknown() };
    }
    const progress = parseManagedLifecycleProgress(rawProgress);
    if (
      progress === null ||
      progress.operation !== TOOL_NAME ||
      progress.taskId !== input.taskId ||
      progress.chatId !== input.chatId ||
      progress.lifecycle !== 'archived'
    ) {
      await releaseResumedClaim();
      return { ok: false, error: unavailable() };
    }
    const authorized = await resolveManagedWriteProject(
      context,
      progress.projectId,
    );
    if (!authorized.ok) {
      await releaseResumedClaim();
      return authorized;
    }
    if (
      cloudWriteArgumentsHash(
        canonicalArgumentsForOrganization(
          input,
          authorized.organization.externalId,
        ),
      ) !== argumentsHash
    ) {
      await releaseResumedClaim();
      return { ok: false, error: receiptConflict() };
    }
    if (target === undefined) {
      const resolved = await resolveTaskForArchive(input, context);
      if (!resolved.ok) {
        await releaseResumedClaim();
        return { ok: false, error: outcomeUnknown() };
      }
      target = resolved.value;
      const refusal = ownerChatRefusal(input, target);
      if (refusal !== null) {
        await releaseResumedClaim();
        return { ok: false, error: outcomeUnknown() };
      }
    }
  }
  if (target === undefined) {
    await releaseResumedClaim();
    return { ok: false, error: unavailable() };
  }
  if (
    resumedClaim &&
    (await readChatLifecycle(context, target, input)) === 'archived'
  ) {
    return finish(input, target, context, claimToken);
  }
  if (resumedClaim) {
    const active = await resolveActiveChat(input, context);
    if (!active.ok) {
      await releaseResumedClaim();
      return { ok: false, error: outcomeUnknown() };
    }
  }

  try {
    if (!resumedClaim) {
      await writeCloudWriteReceiptProgress(context, {
        toolName: TOOL_NAME,
        operationKey: input.idempotencyKey,
        claimToken,
        progress: {
          operation: TOOL_NAME,
          projectId: target.workspace.externalId,
          taskId: input.taskId,
          chatId: input.chatId,
          lifecycle: 'archived',
        },
      });
    }
    if ((await readChatLifecycle(context, target, input)) !== 'archived') {
      await closeChatTab(context.user.id, input.chatId);
    }
    if ((await readChatLifecycle(context, target, input)) !== 'archived') {
      return { ok: false, error: inProgress(input.taskId) };
    }
    return await finish(input, target, context, claimToken);
  } catch (error) {
    if (error instanceof CloudWriteClaimLostError) {
      return { ok: false, error: inProgress(input.taskId) };
    }
    if ((await readChatLifecycle(context, target, input)) === 'archived') {
      return finish(input, target, context, claimToken);
    }
    const mapped = lifecycleError(error);
    if (mapped.code !== 'host_in_progress') {
      if (resumedClaim) await releaseResumedClaim();
      else {
        await abandonCloudWriteReceipt(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          claimToken,
        });
      }
    }
    return { ok: false, error: mapped };
  }
}

export const managedTaskChatArchiveRoute: ManagedHostRoute<
  HostTaskChatArchiveInput,
  HostTaskChatArchiveResult
> = {
  managed: runManaged,
  managedPrepare: prepareManaged,
  managedReconcile: reconcileManaged,
  managedAuthorizeCollection: authorizeManaged,
};
