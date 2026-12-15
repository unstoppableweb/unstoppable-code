import {
  CloudLifecycleConflictError,
  setChatLifecycle,
} from '@/lib/cloud/cloud-lifecycle-service';
import { CloudNotFoundError } from '@/lib/cloud/cloud-errors';
import { CloudWorktreeError } from '@/lib/cloud/cloud-worktree-errors';
import { applyCloudWorktreeLifecycleAction } from '@/lib/cloud/cloud-worktree-lifecycle-actions';
import { prisma } from '@/lib/prisma';
import {
  CloudWriteClaimLostError,
  abandonCloudWriteReceipt,
  claimCloudWriteReceipt,
  cloudWriteArgumentsHash,
  completeCloudWriteReceipt,
  readCloudWriteReceiptProgress,
  writeCloudWriteReceiptProgress,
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
  hostTaskDeleteResultSchema,
  type HostTaskDeleteInput,
  type HostTaskDeleteResult,
} from '../../host-wire/task-chat';
import { mapCloudReadError } from './common';
import { managedWriteReceipt } from './write-receipt';
import {
  resolveCloudTask,
  type ResolvedCloudTaskData,
} from './task-identities';
import {
  parseManagedLifecycleProgress,
  resolveManagedWriteProject,
  readManagedLifecycleReceipt,
} from './lifecycle-write';
import { releaseRemoteWriteClaim } from '../remote/remote-write';

const TOOL_NAME = 'task_delete';
const NOT_FOUND_MESSAGE = 'This task could not be found.';
const UNAVAILABLE_MESSAGE = 'The task lifecycle could not be changed.';

type AuthorizedTask =
  | { readonly ok: true; readonly value: ResolvedCloudTaskData }
  | { readonly ok: false; readonly error: ToolError };

type Lifecycle = 'active' | 'archived' | 'deleted';

type TaskDeleteArguments = {
  readonly organizationId: string | null;
  readonly taskId: string;
  readonly archive: boolean;
};

function unavailable(): ToolError {
  return toolError('unavailable', UNAVAILABLE_MESSAGE, {
    keyedMutation: true,
  });
}

function inProgress(taskId: string): ToolError {
  return toolError(
    'host_in_progress',
    'The task lifecycle is still being updated. Retry with the same idempotency key.',
    { details: { task_id: taskId } },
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

function lifecycleError(error: unknown, taskId: string): ToolError {
  if (error instanceof CloudNotFoundError) {
    return toolError('not_found', NOT_FOUND_MESSAGE);
  }
  if (error instanceof CloudLifecycleConflictError) {
    return toolError(
      'conflict',
      'The task changed before its lifecycle could be updated.',
    );
  }
  if (error instanceof CloudWorktreeError) {
    if (error.retryable || error.code === 'cloud-worktree-archiving') {
      return inProgress(taskId);
    }
    if (
      error.code === 'cloud-worktree-changed' ||
      error.code === 'cloud-worktree-combining' ||
      error.code === 'cloud-worktree-parent-moved'
    ) {
      return toolError(
        'conflict',
        'The task changed before its lifecycle could be updated.',
      );
    }
    return toolError(
      'failed_precondition',
      'The task lifecycle cannot be updated in its current state.',
    );
  }
  return resolveError(error);
}

async function resolveTaskForDelete(
  input: HostTaskDeleteInput,
  context: ServerAuthorizedToolContext,
): Promise<AuthorizedTask> {
  try {
    const resolved = await resolveCloudTask(
      context,
      { taskId: input.taskId, organizationId: input.organizationId },
      { mode: 'write', includeArchived: true },
    );
    return resolved.ok
      ? { ok: true, value: resolved }
      : { ok: false, error: resolved.error };
  } catch (error) {
    return { ok: false, error: resolveError(error) };
  }
}

function expectedLifecycle(input: HostTaskDeleteInput): 'archived' | 'deleted' {
  return input.archive ? 'archived' : 'deleted';
}

function canonicalArguments(
  input: HostTaskDeleteInput,
  target: ResolvedCloudTaskData,
): TaskDeleteArguments {
  return canonicalArgumentsForOrganization(
    input,
    target.organization?.externalId ?? null,
  );
}

function canonicalArgumentsForOrganization(
  input: HostTaskDeleteInput,
  organizationId: string | null,
): TaskDeleteArguments {
  return {
    organizationId,
    taskId: input.taskId,
    archive: input.archive,
  };
}

async function readLifecycle(
  context: ServerAuthorizedToolContext,
  target: ResolvedCloudTaskData,
): Promise<Lifecycle | null> {
  const db = context.db ?? prisma;
  if (target.task.kind === 'worktree') {
    const row = await db.cloudWorktree.findFirst({
      where: {
        id: target.task.row.id,
        cloudWorkspaceId: target.workspace.id,
        purgedAt: null,
      },
      select: { archivedAt: true, expiresAt: true },
    });
    if (row === null) return null;
    if (row.archivedAt === null) return 'active';
    return row.expiresAt === null ? 'archived' : 'deleted';
  }
  const row = await db.cloudChat.findFirst({
    where: {
      id: target.task.row.ownerChat.id,
      workspaceId: target.workspace.id,
      taskChatExternalId: null,
      purgedAt: null,
    },
    select: { archivedAt: true, expiresAt: true },
  });
  if (row === null) return null;
  if (row.archivedAt === null) return 'active';
  return row.expiresAt === null ? 'archived' : 'deleted';
}

function progressMatches(
  value: unknown,
  target: ResolvedCloudTaskData,
  input: HostTaskDeleteInput,
) {
  const progress = parseManagedLifecycleProgress(value);
  return (
    progress !== null &&
    progress.operation === TOOL_NAME &&
    progress.projectId === target.workspace.externalId &&
    progress.taskId === input.taskId &&
    progress.lifecycle === expectedLifecycle(input) &&
    progress.chatId === undefined
  );
}

function outputFor(
  input: HostTaskDeleteInput,
  target: ResolvedCloudTaskData,
  context: ServerAuthorizedToolContext,
): HostTaskDeleteResult {
  const lifecycle = expectedLifecycle(input);
  return {
    host: 'linux-managed',
    taskId: input.taskId,
    lifecycle,
    receipt: managedWriteReceipt(context, {
      operation: TOOL_NAME,
      operationKey: input.idempotencyKey,
      projectId: target.workspace.externalId,
      taskId: input.taskId,
      status: 'completed',
    }),
  };
}

function storedResult(
  result: unknown,
): ToolServiceOutcome<HostTaskDeleteResult> {
  const parsed = hostTaskDeleteResultSchema.safeParse(result);
  return parsed.success
    ? { ok: true, output: parsed.data, text: 'Task lifecycle updated.' }
    : { ok: false, error: unavailable() };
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
      readonly outcome: ToolServiceOutcome<HostTaskDeleteResult>;
    };

async function inspectReceipt(
  input: HostTaskDeleteInput,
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
    if (progress === null || progress.operation !== TOOL_NAME) {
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
          outcome: {
            ok: false,
            error: toolError(
              'idempotency_conflict',
              'This idempotency key was used for a different task lifecycle request.',
            ),
          },
        };
      }
      if (
        progress.taskId !== input.taskId ||
        progress.lifecycle !== expectedLifecycle(input) ||
        progress.chatId !== undefined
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
      : {
          kind: 'return',
          outcome: {
            ok: false,
            error: toolError(
              'idempotency_conflict',
              'This idempotency key was used for a different task lifecycle request.',
            ),
          },
        };
  } catch {
    return { kind: 'return', outcome: { ok: false, error: unavailable() } };
  }
}

async function prepareManaged(
  input: HostTaskDeleteInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolPrepareResult> {
  const inspection = await inspectReceipt(input, context);
  if (inspection.kind === 'return') {
    return inspection.outcome.ok
      ? {
          ok: true,
          resolvedTargets: [
            { resourceKind: 'task', displayName: safeDisplayName('Task') },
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
            { resourceKind: 'task', displayName: safeDisplayName('Task') },
          ],
        };
  }
  const resolved = await resolveTaskForDelete(input, context);
  if (!resolved.ok) return resolved;
  return {
    ok: true,
    resolvedTargets: [
      { resourceKind: 'task', displayName: safeDisplayName('Task') },
    ],
  };
}

async function authorizeManaged(
  input: HostTaskDeleteInput,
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
  const resolved = await resolveTaskForDelete(input, context);
  return resolved.ok ? { ok: true } : resolved;
}

async function reconcileManaged(
  input: HostTaskDeleteInput,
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
    const resolved = await resolveTaskForDelete(input, context);
    if (!resolved.ok) {
      return resolved.error.code === 'not_found'
        ? null
        : toolErrorResult(resolved.error);
    }
    if (!progressMatches(inspection.progress, resolved.value, input)) {
      return null;
    }
    if (
      (await readLifecycle(context, resolved.value)) !==
      expectedLifecycle(input)
    ) {
      return null;
    }
    return toolSuccessResult(
      outputFor(input, resolved.value, context),
      'Task lifecycle updated.',
    );
  }
  const resolved = await resolveTaskForDelete(input, context);
  if (!resolved.ok) return toolErrorResult(resolved.error);
  const target = resolved.value;
  const row = await readManagedLifecycleReceipt(context, {
    operation: TOOL_NAME,
    operationKey: input.idempotencyKey,
  });
  if (row === null) return null;
  if (
    row.argumentsHash !==
    cloudWriteArgumentsHash(canonicalArguments(input, target))
  ) {
    return toolErrorResult(
      toolError(
        'idempotency_conflict',
        'This idempotency key was used for a different task lifecycle request.',
      ),
    );
  }
  if (row.status === 'COMPLETED' && row.resultJson !== null) {
    const output = storedResult(row.resultJson);
    return output.ok
      ? toolSuccessResult(output.output, output.text)
      : toolErrorResult(output.error);
  }
  if (!progressMatches(row.resultJson, target, input)) return null;
  if ((await readLifecycle(context, target)) !== expectedLifecycle(input)) {
    return null;
  }
  const output = outputFor(input, target, context);
  return toolSuccessResult(output, 'Task lifecycle updated.');
}

async function finish(
  input: HostTaskDeleteInput,
  target: ResolvedCloudTaskData,
  context: ServerAuthorizedToolContext,
  claimToken: string,
): Promise<ToolServiceOutcome<HostTaskDeleteResult>> {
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
  input: HostTaskDeleteInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolServiceOutcome<HostTaskDeleteResult>> {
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
    const resolved = await resolveTaskForDelete(input, context);
    if (!resolved.ok) return resolved;
    target = resolved.value;
    argumentsHash = cloudWriteArgumentsHash(canonicalArguments(input, target));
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
    return {
      ok: false,
      error: toolError(
        'idempotency_conflict',
        'This idempotency key was used for a different task lifecycle request.',
      ),
    };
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
  const lifecycle = expectedLifecycle(input);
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
      return { ok: false, error: unavailable() };
    }
    const progress = parseManagedLifecycleProgress(rawProgress);
    if (
      progress === null ||
      progress.operation !== TOOL_NAME ||
      progress.taskId !== input.taskId ||
      progress.lifecycle !== lifecycle ||
      progress.chatId !== undefined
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
      return {
        ok: false,
        error: toolError(
          'idempotency_conflict',
          'This idempotency key was used for a different task lifecycle request.',
        ),
      };
    }
    if (target === undefined) {
      const resolved = await resolveTaskForDelete(input, context);
      if (!resolved.ok) {
        await releaseResumedClaim();
        return {
          ok: false,
          error: toolError(
            'host_outcome_unknown',
            'The task lifecycle may have changed. Read the task before retrying with the same key.',
          ),
        };
      }
      target = resolved.value;
    }
  }
  if (target === undefined) {
    await releaseResumedClaim();
    return { ok: false, error: unavailable() };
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
          lifecycle,
        },
      });
    }
    if ((await readLifecycle(context, target)) === lifecycle) {
      return await finish(input, target, context, claimToken);
    }

    if (target.task.kind === 'worktree') {
      const action = await applyCloudWorktreeLifecycleAction(
        context.user.id,
        target.task.row.externalId,
        {
          kind: 'transition',
          state: lifecycle,
          expectedRevision: target.task.row.lifecycleRevision,
          wake: false,
          cancelProvisioning:
            target.task.row.state === 'CREATING' ||
            target.task.row.state === 'FAILED',
        },
      );
      if (action.worktree === null) {
        return {
          ok: false,
          error: toolError('not_found', NOT_FOUND_MESSAGE),
        };
      }
      if (action.pending || action.worktree.lifecycle !== lifecycle) {
        return { ok: false, error: inProgress(input.taskId) };
      }
    } else {
      await setChatLifecycle(
        context.user.id,
        target.task.row.ownerChat.externalId,
        lifecycle,
      );
      if ((await readLifecycle(context, target)) !== lifecycle) {
        return {
          ok: false,
          error: toolError(
            'failed_precondition',
            'The task lifecycle could not be confirmed.',
          ),
        };
      }
    }
    return await finish(input, target, context, claimToken);
  } catch (error) {
    if (error instanceof CloudWriteClaimLostError) {
      return { ok: false, error: inProgress(input.taskId) };
    }
    if ((await readLifecycle(context, target)) === lifecycle) {
      return finish(input, target, context, claimToken);
    }
    const mapped = lifecycleError(error, input.taskId);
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

export const managedTaskDeleteRoute: ManagedHostRoute<
  HostTaskDeleteInput,
  HostTaskDeleteResult
> = {
  managed: runManaged,
  managedPrepare: prepareManaged,
  managedReconcile: reconcileManaged,
  managedAuthorizeCollection: authorizeManaged,
};
