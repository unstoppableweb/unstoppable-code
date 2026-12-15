import { isSidebarItemGroupColor } from '@canopy/protocol/sidebar';
import { taskUpdateFieldOrder } from '@canopy/protocol/portable-tasks';
import { prisma } from '@/lib/prisma';
import type { OAuthDb } from '@/lib/oauth-server/contract';
import { isGitBranchName } from '@/lib/cloud/cloud-worktree-contracts';
import { CloudWorktreeError } from '@/lib/cloud/cloud-worktree-errors';
import { CloudItemGroupConflictError } from '@/lib/cloud/cloud-item-group-model';
import {
  readManagedChatFields,
  readManagedItemGroup,
  readManagedWorktreeFields,
  setManagedChatTitle,
  setManagedWorktreeMetadata,
  assignManagedItemToNamedGroup,
  removeManagedItemFromGroup,
} from '@/lib/cloud/managed-setters';
import { fitReadPage, truncateReadText } from '../hosts/read-result-budget';
import type { ToolServiceOutcome } from '../../define-tool';
import { safeDisplayName } from '../../display-name';
import type { ManagedHostRoute } from '../../host-tool';
import {
  hostTaskSummarySchema,
  hostTaskUpdateResultSchemaForInput,
  type HostTaskSummary,
  type HostTaskUpdateInput,
  type HostTaskUpdateResult,
} from '../../host-wire/task-chat';
import {
  abandonCloudWriteReceipt,
  claimCloudWriteReceipt,
  cloudWriteArgumentsHash,
  completeCloudWriteReceipt,
  readCloudWriteReceiptProgress,
  writeCloudWriteReceiptProgress,
  deterministicCloudWriteId,
} from '../../cloud-write-receipts';
import {
  runReceiptedFieldStep,
  type ReceiptedFieldOutcome,
} from './receipted-field-steps';
import {
  authorizeManagedWriteProject,
  readManagedWriteReceipt,
} from './lifecycle-write';
import { managedWriteReceipt } from './write-receipt';
import { resolveCloudTask, type CloudTaskResolution } from './task-identities';
import { liveWorktreeRootChatId } from './live-root-chat';
import { readManagedTask } from './task-read';
import { releaseRemoteWriteClaim } from '../remote/remote-write';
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
import { z } from 'zod';

const OPERATION = 'task_update';
const SUCCESS_TEXT = 'Updated the task fields.';
const STALE_SUMMARY_TEXT =
  'Updated the requested task fields. The retained task summary may not include those changes yet.';

const fieldOutcomeSchema = z.enum(['applied', 'failed']);
const taskUpdateProgressSchema = z.strictObject({
  version: z.literal(1),
  target: z.strictObject({
    kind: z.enum(['worktree', 'work_entry']),
    taskId: z.string().min(1),
    workspaceExternalId: z.string().min(1),
    worktreeExternalId: z.string().nullable(),
    itemId: z.string().nullable(),
    projectId: z.string().min(1),
  }),
  lastObservedTask: hostTaskSummarySchema,
  observations: z.strictObject({
    title: z
      .strictObject({
        value: z.string().nullable(),
        titleGeneration: z.number().int().nonnegative().nullable(),
      })
      .optional(),
    group: z
      .strictObject({
        groupId: z.string().nullable(),
        itemId: z.string().nullable(),
        workspaceExternalId: z.string().min(1),
        available: z.boolean(),
      })
      .optional(),
    hidden: z.strictObject({ value: z.boolean() }).optional(),
    baseBranch: z.strictObject({ value: z.string().nullable() }).optional(),
  }),
  fields: z.strictObject({
    title: fieldOutcomeSchema.optional(),
    group: fieldOutcomeSchema.optional(),
    hidden: fieldOutcomeSchema.optional(),
    baseBranch: fieldOutcomeSchema.optional(),
  }),
});
type TaskUpdateProgress = z.infer<typeof taskUpdateProgressSchema>;
type TaskUpdateField = (typeof taskUpdateFieldOrder)[number];

function field(value: unknown) {
  return value === undefined
    ? { requested: false }
    : { requested: true, value };
}

function argumentsHash(input: HostTaskUpdateInput): string {
  return cloudWriteArgumentsHash({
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

function taskResolveInput(input: HostTaskUpdateInput): {
  taskId: string;
  organizationId?: string;
} {
  return {
    taskId: input.taskId,
    ...(input.organizationId === undefined
      ? {}
      : { organizationId: input.organizationId }),
  };
}

function receiptId(
  context: ServerAuthorizedToolContext,
  input: HostTaskUpdateInput,
): string {
  return deterministicCloudWriteId(context, {
    toolName: OPERATION,
    operationKey: input.idempotencyKey,
    purpose: 'receipt',
  });
}

function conflict(): ToolError {
  return toolError(
    'idempotency_conflict',
    'This idempotency key was used for a different task update.',
  );
}

function unknownOutcome(
  context: ServerAuthorizedToolContext,
  input: HostTaskUpdateInput,
): ToolError {
  const error = toolError(
    'host_outcome_unknown',
    'The task update may have been applied. Retry with the same idempotency key.',
    { keyedMutation: true, details: { task_id: input.taskId } },
  );
  error.receiptId = receiptId(context, input);
  return error;
}

function inProgress(
  context: ServerAuthorizedToolContext,
  input: HostTaskUpdateInput,
): ToolError {
  const error = toolError(
    'host_in_progress',
    'The task fields are still being updated. Retry with the same idempotency key.',
    { keyedMutation: true, details: { task_id: input.taskId } },
  );
  error.receiptId = receiptId(context, input);
  return error;
}

function invalidWorkEntryFields(): ToolError {
  return toolError(
    'invalid_argument',
    'Hidden and base branch fields apply only to worktree tasks.',
  );
}

function errorResult(
  error: ToolError,
): ToolServiceOutcome<HostTaskUpdateResult> {
  return { ok: false, error };
}

function readResult(
  value: unknown,
  input: HostTaskUpdateInput,
): HostTaskUpdateResult | null {
  const parsed = hostTaskUpdateResultSchemaForInput(input).safeParse(value);
  return parsed.success ? parsed.data : null;
}

function successText(task: HostTaskSummary): string {
  return task.source === 'cached' ? STALE_SUMMARY_TEXT : SUCCESS_TEXT;
}

function confirmationTarget(title: string): ToolPrepareResult {
  return {
    ok: true,
    resolvedTargets: [
      { resourceKind: 'task', displayName: safeDisplayName(title) },
    ],
  };
}

function resultForTask(
  input: HostTaskUpdateInput,
  task: HostTaskSummary,
  fields: TaskUpdateProgress['fields'],
  receipt: HostTaskUpdateResult['receipt'],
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
      text: SUCCESS_TEXT,
    };
  });
  const fittedTask = fit?.items[0];
  if (fittedTask === undefined) return null;
  return readResult(
    { host: input.host, task: fittedTask, fields, receipt },
    input,
  );
}

function parseProgress(
  value: unknown,
  input: HostTaskUpdateInput,
): TaskUpdateProgress | null {
  const parsed = taskUpdateProgressSchema.safeParse(value);
  if (
    !parsed.success ||
    parsed.data.target.taskId !== input.taskId ||
    parsed.data.lastObservedTask.host !== input.host ||
    parsed.data.lastObservedTask.taskId !== input.taskId ||
    taskUpdateFieldOrder.some(
      (name) =>
        input[name] === undefined && parsed.data.fields[name] !== undefined,
    )
  ) {
    return null;
  }
  return parsed.data;
}

async function snapshotTask(
  context: ServerAuthorizedToolContext,
  target: Extract<CloudTaskResolution, { readonly ok: true }>,
  input: HostTaskUpdateInput,
): Promise<TaskUpdateProgress | null> {
  const lastObservedTask = (await readManagedTask(context, target)).task;
  const observations = await prisma.$transaction(async (tx) => {
    let itemId: string | null = null;
    let titleValue: string | null = null;
    let titleGeneration: number | null = null;
    let hiddenValue: boolean | null = null;
    let baseBranchValue: string | null = null;

    if (target.task.kind === 'worktree') {
      const worktree = await readManagedWorktreeFields(tx, {
        userId: context.user.id,
        worktreeExternalId: target.task.taskId,
      });
      if (worktree === null) return null;
      // The group holds the live root chat, which a closed root hands on.
      itemId =
        (await liveWorktreeRootChatId(tx, target.task.row.id)) ??
        worktree.rootChatExternalId;
      titleValue = worktree.label;
      hiddenValue = worktree.hidden;
      baseBranchValue = worktree.baseBranch;
    } else {
      const chat = await readManagedChatFields(tx, {
        userId: context.user.id,
        chatExternalId: target.task.row.ownerChat.externalId,
      });
      if (chat === null) return null;
      itemId = target.task.row.ownerChat.externalId;
      titleValue = chat.title;
      titleGeneration = chat.titleGeneration;
    }

    let groupId: string | null = null;
    let groupAvailable = false;
    if (input.group !== undefined && itemId !== null) {
      try {
        const group = await readManagedItemGroup(tx, {
          userId: context.user.id,
          workspaceExternalId: target.workspace.externalId,
          itemId,
        });
        groupAvailable = group !== null;
        groupId = group?.groupId ?? null;
      } catch (error) {
        if (!(error instanceof CloudItemGroupConflictError)) throw error;
      }
    }

    return {
      itemId,
      titleValue,
      titleGeneration,
      hiddenValue,
      baseBranchValue,
      groupId,
      groupAvailable,
    };
  });
  if (observations === null) return null;

  const task = target.task;
  const worktreeExternalId = task.kind === 'worktree' ? task.taskId : null;
  const targetItemId =
    task.kind === 'worktree'
      ? observations.itemId
      : task.row.ownerChat.externalId;
  const progress: TaskUpdateProgress = {
    version: 1,
    target: {
      kind: task.kind,
      taskId: task.taskId,
      workspaceExternalId: target.workspace.externalId,
      worktreeExternalId,
      itemId: targetItemId,
      projectId: lastObservedTask.projectId,
    },
    lastObservedTask,
    observations: {
      ...(input.title === undefined
        ? {}
        : {
            title: {
              value: observations.titleValue,
              titleGeneration: observations.titleGeneration,
            },
          }),
      ...(input.group === undefined
        ? {}
        : {
            group: {
              groupId: observations.groupId,
              itemId: targetItemId,
              workspaceExternalId: target.workspace.externalId,
              available: observations.groupAvailable,
            },
          }),
      ...(input.hidden === undefined
        ? {}
        : { hidden: { value: observations.hiddenValue === true } }),
      ...(input.baseBranch === undefined
        ? {}
        : { baseBranch: { value: observations.baseBranchValue } }),
    },
    fields: {},
  };
  return taskUpdateProgressSchema.parse(progress);
}

function withFieldOutcome(
  progress: TaskUpdateProgress,
  name: string,
  outcome: ReceiptedFieldOutcome,
): TaskUpdateProgress {
  const parsedName = taskUpdateFieldOrder.find(
    (fieldName) => fieldName === name,
  );
  if (parsedName === undefined) return progress;
  return {
    ...progress,
    fields: { ...progress.fields, [parsedName]: outcome },
  };
}

async function commitField(
  tx: OAuthDb,
  context: ServerAuthorizedToolContext,
  input: HostTaskUpdateInput,
  progress: TaskUpdateProgress,
  name: TaskUpdateField,
): Promise<ReceiptedFieldOutcome> {
  if (name === 'title') {
    const observation = progress.observations.title;
    if (input.title === undefined || observation === undefined) return 'failed';
    if (progress.target.kind === 'worktree') {
      const worktreeExternalId = progress.target.worktreeExternalId;
      if (worktreeExternalId === null) return 'failed';
      try {
        const result = await setManagedWorktreeMetadata(tx, {
          userId: context.user.id,
          worktreeExternalId,
          field: 'label',
          value: input.title,
          expected: observation.value,
        });
        return result.status === 'applied' ? 'applied' : 'failed';
      } catch (error) {
        if (error instanceof CloudWorktreeError) return 'failed';
        throw error;
      }
    }
    const chatExternalId = progress.target.itemId;
    if (observation.titleGeneration === null || chatExternalId === null)
      return 'failed';
    const result = await setManagedChatTitle(tx, {
      userId: context.user.id,
      chatExternalId,
      title: input.title,
      expectedTitleGeneration: observation.titleGeneration,
    });
    return result.status === 'applied' ? 'applied' : 'failed';
  }

  if (name === 'group') {
    const observation = progress.observations.group;
    if (input.group === undefined || observation === undefined) return 'failed';
    if (!observation.available || observation.itemId === null) return 'failed';
    try {
      if (input.group === null) {
        const result = await removeManagedItemFromGroup(tx, {
          userId: context.user.id,
          workspaceExternalId: observation.workspaceExternalId,
          itemId: observation.itemId,
          expectedGroupId: observation.groupId,
        });
        return result.status === 'applied' ? 'applied' : 'failed';
      }
      const color = input.group.color;
      if (color !== undefined && !isSidebarItemGroupColor(color))
        return 'failed';
      const result = await assignManagedItemToNamedGroup(tx, {
        userId: context.user.id,
        workspaceExternalId: observation.workspaceExternalId,
        itemId: observation.itemId,
        name: input.group.name,
        expectedGroupId: observation.groupId,
        ...(color === undefined ? {} : { color }),
      });
      return result.status === 'applied' ? 'applied' : 'failed';
    } catch (error) {
      if (error instanceof CloudItemGroupConflictError) return 'failed';
      throw error;
    }
  }

  if (name === 'hidden') {
    const observation = progress.observations.hidden;
    const worktreeExternalId = progress.target.worktreeExternalId;
    if (
      input.hidden === undefined ||
      observation === undefined ||
      worktreeExternalId === null
    ) {
      return 'failed';
    }
    const result = await setManagedWorktreeMetadata(tx, {
      userId: context.user.id,
      worktreeExternalId,
      field: 'hidden',
      value: input.hidden,
      expected: observation.value,
    });
    return result.status === 'applied' ? 'applied' : 'failed';
  }

  const observation = progress.observations.baseBranch;
  const worktreeExternalId = progress.target.worktreeExternalId;
  if (
    input.baseBranch === undefined ||
    observation === undefined ||
    worktreeExternalId === null
  ) {
    return 'failed';
  }
  try {
    const result = await setManagedWorktreeMetadata(tx, {
      userId: context.user.id,
      worktreeExternalId,
      field: 'baseBranch',
      value: input.baseBranch,
      expected: observation.value,
    });
    return result.status === 'applied' ? 'applied' : 'failed';
  } catch (error) {
    if (error instanceof CloudWorktreeError) return 'failed';
    throw error;
  }
}

async function discardClaim(
  context: ServerAuthorizedToolContext,
  input: HostTaskUpdateInput,
  claimToken: string,
  error: ToolError,
): Promise<ToolServiceOutcome<HostTaskUpdateResult>> {
  try {
    await abandonCloudWriteReceipt(context, {
      toolName: OPERATION,
      operationKey: input.idempotencyKey,
      claimToken,
    });
    return errorResult(error);
  } catch {
    return errorResult(unknownOutcome(context, input));
  }
}

async function authorizeCollection(
  input: HostTaskUpdateInput,
  context: ServerAuthorizedToolContext,
): Promise<{ ok: true } | { ok: false; error: ToolError }> {
  try {
    const existing = await readManagedWriteReceipt(context, {
      operation: OPERATION,
      operationKey: input.idempotencyKey,
    });
    if (existing !== null) {
      if (existing.argumentsHash !== argumentsHash(input)) {
        return { ok: false, error: conflict() };
      }
      if (existing.status === 'COMPLETED') {
        const output = readResult(existing.resultJson, input);
        if (output === null || output.receipt.projectId === null) {
          return { ok: false, error: unknownOutcome(context, input) };
        }
        return await authorizeManagedWriteProject(
          context,
          output.receipt.projectId,
        );
      }
      const progress = parseProgress(existing.resultJson, input);
      if (progress !== null) {
        if (
          progress.target.kind === 'work_entry' &&
          (input.hidden !== undefined || input.baseBranch !== undefined)
        ) {
          return { ok: false, error: invalidWorkEntryFields() };
        }
        return await authorizeManagedWriteProject(
          context,
          progress.target.projectId,
        );
      }
    }

    const target = await resolveCloudTask(context, taskResolveInput(input), {
      mode: 'write',
    });
    if (!target.ok) return target;
    if (
      target.task.kind === 'work_entry' &&
      (input.hidden !== undefined || input.baseBranch !== undefined)
    ) {
      return { ok: false, error: invalidWorkEntryFields() };
    }
    return await authorizeManagedWriteProject(
      context,
      target.workspace.externalId,
    );
  } catch {
    return {
      ok: false,
      error: toolError('unavailable', 'The task could not be authorized.'),
    };
  }
}

function outputFields(
  progress: TaskUpdateProgress,
): TaskUpdateProgress['fields'] {
  return progress.fields;
}

async function run(
  input: HostTaskUpdateInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolServiceOutcome<HostTaskUpdateResult>> {
  const inputHash = argumentsHash(input);
  let claimToken: string | null = null;
  let progress: TaskUpdateProgress | null = null;
  try {
    const existing = await readManagedWriteReceipt(context, {
      operation: OPERATION,
      operationKey: input.idempotencyKey,
    });
    if (existing !== null && existing.argumentsHash !== inputHash) {
      return errorResult(conflict());
    }
    if (existing?.status === 'COMPLETED') {
      const output = readResult(existing.resultJson, input);
      return output === null
        ? errorResult(unknownOutcome(context, input))
        : { ok: true, output, text: successText(output.task) };
    }

    if (input.baseBranch !== undefined && !isGitBranchName(input.baseBranch)) {
      return errorResult(
        toolError('invalid_argument', 'Choose a valid base branch name.'),
      );
    }

    if (
      existing === null &&
      (input.hidden !== undefined || input.baseBranch !== undefined)
    ) {
      const preflight = await resolveCloudTask(
        context,
        taskResolveInput(input),
        { mode: 'write' },
      );
      if (preflight.ok && preflight.task.kind === 'work_entry') {
        return errorResult(invalidWorkEntryFields());
      }
    }

    const claim = await claimCloudWriteReceipt(context, {
      toolName: OPERATION,
      operationKey: input.idempotencyKey,
      argumentsHash: inputHash,
    });
    if (claim.kind === 'conflict') return errorResult(conflict());
    if (claim.kind === 'replay') {
      const output = readResult(claim.result, input);
      return output === null
        ? errorResult(unknownOutcome(context, input))
        : { ok: true, output, text: successText(output.task) };
    }
    if (claim.kind === 'in_progress') {
      return errorResult(inProgress(context, input));
    }
    claimToken = claim.claimToken;

    const storedProgress = await readCloudWriteReceiptProgress(context, {
      toolName: OPERATION,
      operationKey: input.idempotencyKey,
      claimToken,
    });
    progress =
      storedProgress === null ? null : parseProgress(storedProgress, input);
    if (storedProgress !== null && progress === null) {
      await releaseRemoteWriteClaim(context, {
        toolName: OPERATION,
        operationKey: input.idempotencyKey,
        claimToken,
      });
      claimToken = null;
      return errorResult(unknownOutcome(context, input));
    }

    if (progress === null) {
      const target = await resolveCloudTask(context, taskResolveInput(input), {
        mode: 'write',
      });
      if (!target.ok) {
        return await discardClaim(context, input, claimToken, target.error);
      }
      if (
        target.task.kind === 'work_entry' &&
        (input.hidden !== undefined || input.baseBranch !== undefined)
      ) {
        return await discardClaim(
          context,
          input,
          claimToken,
          invalidWorkEntryFields(),
        );
      }
      progress = await snapshotTask(context, target, input);
      if (progress === null) {
        return await discardClaim(
          context,
          input,
          claimToken,
          toolError('not_found', 'The task could not be found.'),
        );
      }
      await writeCloudWriteReceiptProgress(context, {
        toolName: OPERATION,
        operationKey: input.idempotencyKey,
        claimToken,
        progress,
      });
    } else {
      const current = await resolveCloudTask(context, taskResolveInput(input), {
        mode: 'write',
      });
      if (!current.ok) {
        await releaseRemoteWriteClaim(context, {
          toolName: OPERATION,
          operationKey: input.idempotencyKey,
          claimToken,
        });
        claimToken = null;
        return errorResult(current.error);
      }
      if (current.workspace.externalId !== progress.target.projectId) {
        await releaseRemoteWriteClaim(context, {
          toolName: OPERATION,
          operationKey: input.idempotencyKey,
          claimToken,
        });
        claimToken = null;
        return errorResult(
          toolError(
            'conflict',
            'The task moved to another project after this update started.',
          ),
        );
      }
    }

    for (const name of taskUpdateFieldOrder) {
      if (input[name] === undefined || progress.fields[name] !== undefined) {
        continue;
      }
      const fieldProgress: TaskUpdateProgress = progress;
      progress = await runReceiptedFieldStep(context, {
        toolName: OPERATION,
        operationKey: input.idempotencyKey,
        claimToken,
        progress: fieldProgress,
        field: name,
        commit: (tx) => commitField(tx, context, input, fieldProgress, name),
        withOutcome: withFieldOutcome,
      });
    }

    let currentTask: HostTaskSummary = {
      ...progress.lastObservedTask,
      source: 'cached',
      observedAt: context.now.toISOString(),
    };
    try {
      const latest = await resolveCloudTask(context, taskResolveInput(input), {
        mode: 'write',
      });
      if (latest.ok)
        currentTask = (await readManagedTask(context, latest)).task;
    } catch {
      // The saved summary is the fallback when the post-write read fails.
    }

    const receipt = managedWriteReceipt(context, {
      operation: OPERATION,
      operationKey: input.idempotencyKey,
      projectId: progress.target.projectId,
      taskId: input.taskId,
      status: 'completed',
    });
    const output = resultForTask(
      input,
      currentTask,
      outputFields(progress),
      receipt,
    );
    if (output === null) return errorResult(unknownOutcome(context, input));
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
      : { ok: true, output: stored, text: successText(stored.task) };
  } catch {
    if (claimToken !== null) {
      try {
        await releaseRemoteWriteClaim(context, {
          toolName: OPERATION,
          operationKey: input.idempotencyKey,
          claimToken,
        });
      } catch {
        // Preserve pending progress for same-key reconciliation.
      }
    }
    return errorResult(unknownOutcome(context, input));
  }
}

export const managedTaskUpdateRoute: ManagedHostRoute<
  HostTaskUpdateInput,
  HostTaskUpdateResult
> = {
  managed: run,
  managedPrepare: async (input, context) => {
    const existing = await readManagedWriteReceipt(context, {
      operation: OPERATION,
      operationKey: input.idempotencyKey,
    });
    if (existing !== null && existing.argumentsHash !== argumentsHash(input)) {
      return { ok: false, error: conflict() };
    }
    if (existing !== null) {
      // A replay returns saved results, so it needs the project access a new call would.
      const authorized = await authorizeCollection(input, context);
      if (!authorized.ok) return authorized;
    }
    if (existing?.status === 'COMPLETED') {
      const output = readResult(existing.resultJson, input);
      return output === null
        ? { ok: false, error: unknownOutcome(context, input) }
        : confirmationTarget(output.task.title);
    }
    if (existing?.status === 'PENDING') {
      const saved = parseProgress(existing.resultJson, input);
      return confirmationTarget(saved?.lastObservedTask.title ?? input.taskId);
    }
    if (input.hidden !== undefined || input.baseBranch !== undefined) {
      const target = await resolveCloudTask(context, taskResolveInput(input), {
        mode: 'write',
      });
      if (target.ok && target.task.kind === 'work_entry') {
        return { ok: false, error: invalidWorkEntryFields() };
      }
    }
    return confirmationTarget(input.taskId);
  },
  managedAuthorizeCollection: authorizeCollection,
  managedReconcile: async (input, context) => {
    const existing = await readManagedWriteReceipt(context, {
      operation: OPERATION,
      operationKey: input.idempotencyKey,
    });
    if (existing === null) return null;
    if (existing.argumentsHash !== argumentsHash(input)) {
      return toolErrorResult(conflict());
    }
    if (existing.status !== 'COMPLETED') return null;
    const output = readResult(existing.resultJson, input);
    return output === null
      ? toolErrorResult(unknownOutcome(context, input))
      : toolSuccessResult(output, successText(output.task));
  },
};
