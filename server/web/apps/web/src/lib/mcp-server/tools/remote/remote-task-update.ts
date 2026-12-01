import {
  isHostedBranchName,
  isHostedName,
} from '@canopy/protocol/remote-control/channels';
import { fitReadPage, truncateReadText } from '../hosts/read-result-budget';
import { prisma } from '@/lib/prisma';
import {
  abandonCloudWriteReceipt,
  claimCloudWriteReceipt,
  cloudWriteArgumentsHash,
  completeCloudWriteReceipt,
  deterministicCloudWriteId,
  readCloudWriteReceiptProgress,
  writeCloudWriteReceiptProgress,
} from '../../cloud-write-receipts';
import type { ToolServiceOutcome } from '../../define-tool';
import { safeDisplayName } from '../../display-name';
import type { ConnectedHostRoute } from '../../host-tool';
import {
  hostTaskUpdateResultSchemaForInput,
  hostTaskSummarySchema,
  type HostTaskSummary,
  type HostTaskUpdateInput,
  type HostTaskUpdateResult,
} from '../../host-wire/task-chat';
import type { ResolvedRemote } from '../../remotes/types';
import {
  toolError,
  toolErrorResult,
  toolSuccessResult,
  type ToolError,
} from '../../tool-errors';
import type {
  ServerAuthorizedToolContext,
  ToolPrepareResult,
} from '../../types';
import { connectedOrganizationError } from './connected-organization';
import { authorizeConnectedTaskCollection } from './collection-authorization';
import { connectedReceipt } from './connected-receipt';
import {
  CONNECTED_WRITE_DEADLINE_MS,
  ConnectedCommandEnvelopeConflictError,
  isRecord,
} from './create-support';
import {
  applyConnectedTaskUpdateFields,
  type TaskUpdateInputFields,
} from './task-update-support';
import {
  authorizeRemoteProjectWrite,
  releaseRemoteWriteClaim,
  resolveActiveRemoteForWrite,
} from './remote-write';
import { DIRECT_STATUS, directReadError } from './direct-reads';
import { isMultiRepositoryWorkspace } from './connected-workspace';
import { loadConnectedTask, resolveConnectedTaskIdentity } from './projection';
import { remoteAgentReads } from './target';

/**
 * `task_update` on a computer connected directly for agents (CAN-7445): one
 * direct write step per field in contract order (title, group, hidden,
 * baseBranch); see `applyConnectedTaskUpdateFields` for the group algorithm.
 */
const OPERATION = 'task_update';
const SUCCESS_TEXT = 'Updated the task fields.';
const STALE_SUMMARY_TEXT =
  'Updated the requested task fields. The retained task summary may not include those changes yet.';

type SavedTaskTarget = {
  kind: 'worktree' | 'work_entry';
  localWorkspaceId: string;
  localTaskId: string;
  projectId: string;
  lastObservedTask: HostTaskSummary;
};

type SavedTargetRead =
  | { kind: 'missing' }
  | { kind: 'invalid' }
  | { kind: 'saved'; value: SavedTaskTarget };

function receiptId(
  context: ServerAuthorizedToolContext,
  operationKey: string,
): string {
  return deterministicCloudWriteId(context, {
    toolName: OPERATION,
    operationKey,
    purpose: 'receipt',
  });
}

function unknownOutcome(
  context: ServerAuthorizedToolContext,
  input: HostTaskUpdateInput,
): ToolError {
  const error = toolError(
    'host_outcome_unknown',
    'The host may have accepted this request. Retry with the same idempotency key.',
    { keyedMutation: true, details: { task_id: input.taskId } },
  );
  error.receiptId = receiptId(context, input.idempotencyKey);
  return error;
}

function conflict(): ToolError {
  return toolError(
    'idempotency_conflict',
    'This idempotency key was used for a different task update.',
  );
}

function argumentsHash(
  input: HostTaskUpdateInput,
  remote: ResolvedRemote,
): string {
  const field = <T>(value: T | undefined) =>
    value === undefined ? { requested: false } : { requested: true, value };
  return cloudWriteArgumentsHash({
    remoteId: remote.remoteId,
    organizationId: input.organizationId ?? null,
    taskId: input.taskId,
    fields: {
      title: field(input.title),
      group: field(input.group),
      hidden: field(input.hidden),
      baseBranch: field(input.baseBranch),
    },
  });
}

function invalidForKind(
  input: HostTaskUpdateInput,
  kind: SavedTaskTarget['kind'],
): ToolError | null {
  // The hosted policy refuses these values locally, so checking them here
  // keeps a refused field from following fields that were already written.
  if (
    (typeof input.title === 'string' && !isHostedName(input.title)) ||
    (input.group?.name !== undefined && !isHostedName(input.group.name))
  ) {
    return toolError(
      'invalid_argument',
      'Titles and group names can’t contain control characters.',
    );
  }
  if (input.baseBranch !== undefined && !isHostedBranchName(input.baseBranch)) {
    return toolError(
      'invalid_argument',
      'baseBranch must be a valid Git branch name.',
    );
  }
  if (
    kind === 'work_entry' &&
    (input.hidden !== undefined || input.baseBranch !== undefined)
  ) {
    return toolError(
      'invalid_argument',
      'Hidden and base branch fields apply only to worktree tasks.',
    );
  }
  // The desktop prunes hidden worktrees from sidebar groups.
  if (kind === 'worktree' && input.hidden === true && input.group) {
    return toolError(
      'invalid_argument',
      'A hidden task can’t be in a group on this host. Leave out group, or set hidden to false.',
    );
  }
  return null;
}

function identityMatches(
  identity: Awaited<ReturnType<typeof resolveConnectedTaskIdentity>>,
  target: SavedTaskTarget,
): boolean {
  return (
    identity !== null &&
    identity.kind === target.kind &&
    identity.localWorkspaceId === target.localWorkspaceId &&
    identity.localTaskId === target.localTaskId
  );
}

function targetFromProgress(
  progress: unknown,
  input: HostTaskUpdateInput,
): SavedTargetRead {
  if (!isRecord(progress)) return { kind: 'missing' };
  const saved = progress.connectedTaskUpdate;
  if (saved === undefined) return { kind: 'missing' };
  if (
    !isRecord(saved) ||
    (saved.kind !== 'worktree' && saved.kind !== 'work_entry') ||
    typeof saved.localWorkspaceId !== 'string' ||
    saved.localWorkspaceId.length === 0 ||
    saved.localWorkspaceId.length > 512 ||
    typeof saved.localTaskId !== 'string' ||
    saved.localTaskId.length === 0 ||
    saved.localTaskId.length > 512 ||
    typeof saved.projectId !== 'string' ||
    saved.projectId.length === 0
  ) {
    return { kind: 'invalid' };
  }
  const task = hostTaskSummarySchema.safeParse(saved.lastObservedTask);
  if (
    !task.success ||
    task.data.host !== input.host ||
    task.data.taskId !== input.taskId ||
    task.data.source !== 'cached' ||
    task.data.projectId !== saved.projectId
  ) {
    return { kind: 'invalid' };
  }
  return {
    kind: 'saved',
    value: {
      kind: saved.kind,
      localWorkspaceId: saved.localWorkspaceId,
      localTaskId: saved.localTaskId,
      projectId: saved.projectId,
      lastObservedTask: task.data,
    },
  };
}

function hasSavedCommandWork(progress: unknown): boolean {
  if (!isRecord(progress)) return false;
  const steps = isRecord(progress.steps) ? Object.keys(progress.steps) : [];
  const envelopes =
    isRecord(progress.connectedCommandEnvelopes) &&
    isRecord(progress.connectedCommandEnvelopes.steps)
      ? Object.keys(progress.connectedCommandEnvelopes.steps)
      : [];
  return steps.length > 0 || envelopes.length > 0;
}

function readResult(
  value: unknown,
  input: HostTaskUpdateInput,
): HostTaskUpdateResult | null {
  const parsed = hostTaskUpdateResultSchemaForInput(input).safeParse(value);
  return parsed.success ? parsed.data : null;
}

function errorResult(
  error: ToolError,
): ToolServiceOutcome<HostTaskUpdateResult> {
  return { ok: false, error };
}

async function releaseBeforeExecution(
  context: ServerAuthorizedToolContext,
  input: HostTaskUpdateInput,
  claimToken: string,
  isNew: boolean,
  error: ToolError,
): Promise<ToolServiceOutcome<HostTaskUpdateResult>> {
  try {
    if (isNew) {
      await abandonCloudWriteReceipt(context, {
        toolName: OPERATION,
        operationKey: input.idempotencyKey,
        claimToken,
      });
    } else {
      await releaseRemoteWriteClaim(context, {
        toolName: OPERATION,
        operationKey: input.idempotencyKey,
        claimToken,
      });
    }
    return errorResult(error);
  } catch {
    return errorResult(unknownOutcome(context, input));
  }
}

async function authorizeCollection(
  input: HostTaskUpdateInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
) {
  const organization = connectedOrganizationError(input);
  if (organization !== null) return { ok: false as const, error: organization };
  const identity = await resolveConnectedTaskIdentity(
    context,
    remote,
    input.taskId,
  );
  if (identity !== null) {
    const refusal = invalidForKind(input, identity.kind);
    if (refusal !== null) return { ok: false as const, error: refusal };
  }
  return authorizeConnectedTaskCollection(input, context, remote);
}

async function resolveCurrentTask(
  input: HostTaskUpdateInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
) {
  const identity = await resolveConnectedTaskIdentity(
    context,
    remote,
    input.taskId,
  );
  if (identity === null) {
    return {
      ok: false as const,
      error: toolError('not_found', 'The task could not be found.'),
    };
  }
  const refusal = invalidForKind(input, identity.kind);
  if (refusal !== null) return { ok: false as const, error: refusal };
  const active = resolveActiveRemoteForWrite(remote);
  if (!active.ok) return active;
  const loaded = await loadConnectedTask(
    context,
    active.remote,
    remoteAgentReads(active.remote),
    input.taskId,
    false,
  );
  if (!loaded.ok) return loaded;
  if (
    loaded.value.identity.kind !== identity.kind ||
    loaded.value.identity.localWorkspaceId !== identity.localWorkspaceId ||
    loaded.value.identity.localTaskId !== identity.localTaskId
  ) {
    return {
      ok: false as const,
      error: toolError('not_found', 'The task could not be found.'),
    };
  }
  const authorized = await authorizeRemoteProjectWrite(
    context,
    loaded.value.project,
  );
  if (!authorized.ok) return authorized;
  // The desktop reads a base branch per repository in these projects, so one
  // value would report success and change nothing.
  if (input.baseBranch !== undefined) {
    const multiRepository = await isMultiRepositoryWorkspace(
      active.remote,
      identity.localWorkspaceId,
    );
    if (!multiRepository.ok) return multiRepository;
    if (multiRepository.value) {
      return {
        ok: false as const,
        error: toolError(
          'capability_missing',
          'Changing the base branch of a task in a project with several repositories is not available yet.',
        ),
      };
    }
  }
  return { ok: true as const, remote: active.remote, loaded: loaded.value };
}

function resultForTask(
  input: HostTaskUpdateInput,
  task: HostTaskSummary,
  fields: HostTaskUpdateResult['fields'],
  receipt: HostTaskUpdateResult['receipt'],
  text: string,
): HostTaskUpdateResult | null {
  const boundedTask: HostTaskSummary = {
    ...task,
    title: truncateReadText(task.title, 256),
  };
  const fit = fitReadPage([boundedTask], (items) => {
    const item = items[0];
    return {
      structuredContent:
        item === undefined
          ? { host: input.host, fields, receipt }
          : { host: input.host, task: item, fields, receipt },
      text,
    };
  });
  const fittedTask = fit?.items[0];
  if (fittedTask === undefined) return null;
  return readResult(
    { host: input.host, task: fittedTask, fields, receipt },
    input,
  );
}

function successText(result: HostTaskUpdateResult): string {
  return result.task.source === 'cached' ? STALE_SUMMARY_TEXT : SUCCESS_TEXT;
}

async function prepare(
  input: HostTaskUpdateInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<ToolPrepareResult> {
  const organization = connectedOrganizationError(input);
  if (organization !== null) return { ok: false, error: organization };
  const existing = await (
    context.db ?? prisma
  ).agentCloudWriteReceipt.findFirst({
    where: {
      agentConnectionId: context.connection.id,
      toolName: OPERATION,
      operationKey: input.idempotencyKey,
    },
    select: { argumentsHash: true, status: true, resultJson: true },
  });
  if (
    existing !== null &&
    existing.argumentsHash !== argumentsHash(input, remote)
  ) {
    return { ok: false, error: conflict() };
  }
  if (existing?.status === 'COMPLETED') {
    const result = readResult(existing.resultJson, input);
    if (result !== null) {
      const authorized = await authorizeCollection(input, context, remote);
      return authorized.ok
        ? {
            ok: true,
            resolvedTargets: [
              {
                resourceKind: 'remote_task',
                displayName: safeDisplayName(result.task.title),
              },
            ],
          }
        : authorized;
    }
  }
  const resolved = await resolveCurrentTask(input, context, remote);
  if (!resolved.ok) return resolved;
  return {
    ok: true,
    resolvedTargets: [
      {
        resourceKind: 'remote_task',
        displayName: safeDisplayName(resolved.loaded.task.title),
      },
    ],
  };
}

async function reconcile(
  input: HostTaskUpdateInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
) {
  const organization = connectedOrganizationError(input);
  if (organization !== null) return toolErrorResult(organization);
  const row = await (context.db ?? prisma).agentCloudWriteReceipt.findFirst({
    where: {
      agentConnectionId: context.connection.id,
      toolName: OPERATION,
      operationKey: input.idempotencyKey,
    },
    select: { argumentsHash: true, status: true, resultJson: true },
  });
  if (row === null) return null;
  if (row.argumentsHash !== argumentsHash(input, remote)) {
    return toolErrorResult(conflict());
  }
  if (row.status !== 'COMPLETED') return null;
  const output = readResult(row.resultJson, input);
  return output === null
    ? toolErrorResult(unknownOutcome(context, input))
    : toolSuccessResult(output, successText(output));
}

async function run(
  input: HostTaskUpdateInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<ToolServiceOutcome<HostTaskUpdateResult>> {
  const organization = connectedOrganizationError(input);
  if (organization !== null) return errorResult(organization);
  let claimToken: string | null = null;
  let isNew = false;
  try {
    const claim = await claimCloudWriteReceipt(context, {
      toolName: OPERATION,
      operationKey: input.idempotencyKey,
      argumentsHash: argumentsHash(input, remote),
    });
    if (claim.kind === 'conflict') return errorResult(conflict());
    if (claim.kind === 'replay') {
      const output = readResult(claim.result, input);
      return output === null
        ? errorResult(unknownOutcome(context, input))
        : { ok: true, output, text: successText(output) };
    }
    if (claim.kind === 'in_progress') {
      const error = toolError(
        'host_in_progress',
        'The host is still updating this task. Retry with the same idempotency key.',
        { keyedMutation: true, details: { task_id: input.taskId } },
      );
      error.receiptId = receiptId(context, input.idempotencyKey);
      return errorResult(error);
    }
    claimToken = claim.claimToken;
    isNew = claim.kind === 'new';
    const progress = await readCloudWriteReceiptProgress(context, {
      toolName: OPERATION,
      operationKey: input.idempotencyKey,
      claimToken,
    });
    const savedRead = targetFromProgress(progress, input);
    if (savedRead.kind === 'invalid') {
      return await releaseBeforeExecution(
        context,
        input,
        claimToken,
        isNew,
        unknownOutcome(context, input),
      );
    }
    if (
      claim.kind === 'resume' &&
      savedRead.kind === 'missing' &&
      hasSavedCommandWork(progress)
    ) {
      return await releaseBeforeExecution(
        context,
        input,
        claimToken,
        false,
        unknownOutcome(context, input),
      );
    }

    const currentIdentity = await resolveConnectedTaskIdentity(
      context,
      remote,
      input.taskId,
    );
    if (currentIdentity === null) {
      return await releaseBeforeExecution(
        context,
        input,
        claimToken,
        isNew,
        toolError('not_found', 'The task could not be found.'),
      );
    }
    const refusal = invalidForKind(input, currentIdentity.kind);
    if (refusal !== null) {
      return await releaseBeforeExecution(
        context,
        input,
        claimToken,
        isNew,
        refusal,
      );
    }
    const active = resolveActiveRemoteForWrite(remote);
    if (!active.ok) {
      return await releaseBeforeExecution(
        context,
        input,
        claimToken,
        isNew,
        active.error,
      );
    }

    let target: SavedTaskTarget;
    if (savedRead.kind === 'saved') {
      target = savedRead.value;
      if (!identityMatches(currentIdentity, target)) {
        return await releaseBeforeExecution(
          context,
          input,
          claimToken,
          false,
          unknownOutcome(context, input),
        );
      }
      const authorized = await authorizeConnectedTaskCollection(
        input,
        context,
        active.remote,
      );
      if (!authorized.ok) {
        return await releaseBeforeExecution(
          context,
          input,
          claimToken,
          false,
          authorized.error,
        );
      }
    } else {
      const resolved = await resolveCurrentTask(input, context, active.remote);
      if (!resolved.ok) {
        return await releaseBeforeExecution(
          context,
          input,
          claimToken,
          isNew,
          resolved.error,
        );
      }
      target = {
        kind: resolved.loaded.identity.kind,
        localWorkspaceId: resolved.loaded.identity.localWorkspaceId,
        localTaskId: resolved.loaded.identity.localTaskId,
        projectId: resolved.loaded.task.projectId,
        lastObservedTask: resolved.loaded.task,
      };
      await writeCloudWriteReceiptProgress(context, {
        toolName: OPERATION,
        operationKey: input.idempotencyKey,
        claimToken,
        progress: {
          connectedTaskUpdate: target,
        },
      });
    }

    const deadline = new Date(Date.now() + CONNECTED_WRITE_DEADLINE_MS);
    const fieldsToApply: TaskUpdateInputFields = {
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.group === undefined ? {} : { group: input.group }),
      ...(input.hidden === undefined ? {} : { hidden: input.hidden }),
      ...(input.baseBranch === undefined
        ? {}
        : { baseBranch: input.baseBranch }),
    };
    const fieldResults = await applyConnectedTaskUpdateFields({
      context,
      remote: active.remote,
      kind: target.kind,
      localWorkspaceId: target.localWorkspaceId,
      localTaskId: target.localTaskId,
      taskId: input.taskId,
      receiptId: receiptId(context, input.idempotencyKey),
      toolName: OPERATION,
      operationKey: input.idempotencyKey,
      claimToken,
      stepKeyPrefix: 'task-field',
      input: fieldsToApply,
      deadline,
    });
    if (fieldResults.failure !== undefined) {
      claimToken = null;
      return errorResult(fieldResults.failure);
    }
    // An older computer refuses the new channels before any write. The
    // receipt keeps the refused steps, so a same-key retry answers the same.
    if (
      fieldResults.hostOutdated === true &&
      !Object.values(fieldResults.fields).includes('applied')
    ) {
      await releaseRemoteWriteClaim(context, {
        toolName: OPERATION,
        operationKey: input.idempotencyKey,
        claimToken,
      });
      claimToken = null;
      return errorResult(directReadError(DIRECT_STATUS.hostOutdated));
    }

    const currentProgress = await readCloudWriteReceiptProgress(context, {
      toolName: OPERATION,
      operationKey: input.idempotencyKey,
      claimToken,
    });
    await writeCloudWriteReceiptProgress(context, {
      toolName: OPERATION,
      operationKey: input.idempotencyKey,
      claimToken,
      progress: {
        ...(isRecord(currentProgress) ? currentProgress : {}),
        connectedTaskUpdate: {
          ...target,
          fields: fieldResults.fields,
        },
      },
    });
    let refreshed: Awaited<ReturnType<typeof loadConnectedTask>> | null = null;
    try {
      refreshed = await loadConnectedTask(
        context,
        active.remote,
        remoteAgentReads(active.remote),
        input.taskId,
        true,
        new Date(Date.now() + CONNECTED_WRITE_DEADLINE_MS),
      );
    } catch {
      refreshed = null;
    }
    const refreshedTask =
      refreshed?.ok === true &&
      identityMatches(refreshed.value.identity, target)
        ? refreshed.value.task
        : target.lastObservedTask;
    const resultText =
      refreshedTask.source === 'cached' ? STALE_SUMMARY_TEXT : SUCCESS_TEXT;
    const receipt = connectedReceipt(context, {
      operation: OPERATION,
      operationKey: input.idempotencyKey,
      projectId: target.projectId,
      taskId: input.taskId,
      status: 'completed',
    });
    const output = resultForTask(
      input,
      refreshedTask,
      fieldResults.fields,
      receipt,
      resultText,
    );
    if (output === null) {
      return errorResult(unknownOutcome(context, input));
    }
    const stored = readResult(
      await completeCloudWriteReceipt(context, {
        toolName: OPERATION,
        operationKey: input.idempotencyKey,
        claimToken,
        result: output,
      }),
      input,
    );
    claimToken = null;
    return stored === null
      ? errorResult(unknownOutcome(context, input))
      : { ok: true, output: stored, text: successText(stored) };
  } catch (error) {
    if (claimToken !== null) {
      try {
        await releaseRemoteWriteClaim(context, {
          toolName: OPERATION,
          operationKey: input.idempotencyKey,
          claimToken,
        });
      } catch {
        // Keep the original receipt for same-key reconciliation.
      }
    }
    if (error instanceof ConnectedCommandEnvelopeConflictError) {
      return errorResult(conflict());
    }
    return errorResult(unknownOutcome(context, input));
  }
}

export const connectedTaskUpdateRoute: ConnectedHostRoute<
  HostTaskUpdateInput,
  HostTaskUpdateResult
> = {
  connected: run,
  connectedPrepare: prepare,
  connectedReconcile: reconcile,
  connectedAuthorizeCollection: authorizeCollection,
};
