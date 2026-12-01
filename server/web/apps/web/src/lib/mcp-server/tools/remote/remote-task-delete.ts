import type { TaskSummary } from '@canopy/protocol/portable-tasks';
import { isHostedExpectedCreatedAt } from '@canopy/protocol/remote-control/channels';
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
  hostTaskDeleteResultSchema,
  type HostTaskDeleteInput,
  type HostTaskDeleteResult,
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
import { authorizeConnectedTaskCollection } from './collection-authorization';
import { connectedOrganizationError } from './connected-organization';
import { connectedReceipt } from './connected-receipt';
import { readConnectedWorkspaceFacts } from './connected-workspace';
import { CONNECTED_WRITE_DEADLINE_MS, isRecord } from './create-support';
import { DIRECT_STATUS, directReadError } from './direct-reads';
import { hasDirectWriteProgress } from './direct-writes';
import { loadConnectedTask, resolveConnectedTaskIdentity } from './projection';
import {
  authorizeRemoteProjectWrite,
  releaseRemoteWriteClaim,
  type RemoteProjectWriteAuthorization,
  resolveActiveRemoteForWrite,
  runRemoteWriteCommandStep,
} from './remote-write';
import { remoteAgentReads } from './target';

/**
 * `task_delete` on a computer connected directly for agents (CAN-7446). Only
 * the archive is available there: the computer archives the task as locked
 * and restorable, keeping its branch. Delete stays refused until it can be
 * undone, before any confirmation, receipt or call.
 *
 * The first call resolves the task from live reads (its kind, its workspace's
 * kind and the worktree's own `createdAt`), refuses work in progress, and
 * saves that target in the receipt before the one archive step. A resumed
 * claim reuses the saved target, never a fresh read, so a worktree replaced
 * since the first call still fails the computer's `createdAt` comparison
 * whenever the computer reported a `createdAt` to compare.
 * Nothing from the computer's refusal reaches the agent or the receipt.
 */
const OPERATION = 'task_delete';
const STEP_KEY = 'archive';
const SUCCESS_TEXT = 'Archived the task.';

const DELETE_UNAVAILABLE =
  "Deleting a task isn't available on a computer connected for agents. Archive it instead: leave out archive or set it to true.";
const WORK_IN_PROGRESS =
  'This task has chats with work in progress. Wait for them to finish, or stop them, then archive the task.';
const ARCHIVE_REFUSED =
  "The computer didn't archive the task. Check the task on the computer, then try again.";
// A same-key retry never resends a submitted archive, so only a new key can.
const ARCHIVE_NOT_APPLIED =
  "The computer didn't archive the task. Check the task on the computer, then try again with a new idempotency key.";
const WORKSPACE_KIND_UNKNOWN =
  "The computer didn't report this task's project type, so the task wasn't archived. Try again.";

type SavedArchiveTarget = {
  kind: 'worktree' | 'work_entry';
  localWorkspaceId: string;
  localTaskId: string;
  projectId: string;
  title: string;
  /** Worktree tasks only. */
  workspaceKind?: 'single-repo' | 'multi-repo';
  /** Worktree tasks only, and only when the computer reported one. */
  expectedCreatedAt?: string;
};

type SavedTargetRead =
  | { kind: 'missing' }
  | { kind: 'invalid' }
  | { kind: 'saved'; value: SavedArchiveTarget };

type Resolved =
  | { ok: true; remote: ResolvedRemote; target: SavedArchiveTarget }
  | { ok: false; error: ToolError };

/** Refused before anything else runs: no confirmation, receipt or call. */
function deleteRefusal(input: HostTaskDeleteInput): ToolError | null {
  return input.archive === false
    ? toolError('host_unsupported', DELETE_UNAVAILABLE)
    : null;
}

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
  input: HostTaskDeleteInput,
): ToolError {
  const error = toolError(
    'host_outcome_unknown',
    'The host may have archived this task. Retry with the same idempotency key.',
    { keyedMutation: true, details: { task_id: input.taskId } },
  );
  error.receiptId = receiptId(context, input.idempotencyKey);
  return error;
}

function conflict(): ToolError {
  return toolError(
    'idempotency_conflict',
    'This idempotency key was used for a different task deletion.',
  );
}

/** `archive` is normalized first, so an omitted value and `true` share a receipt. */
function argumentsHash(
  input: HostTaskDeleteInput,
  remote: ResolvedRemote,
): string {
  return cloudWriteArgumentsHash({
    remoteId: remote.remoteId,
    organizationId: input.organizationId ?? null,
    taskId: input.taskId,
    archive: input.archive !== false,
  });
}

function boundedString(value: unknown, max = 512): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function targetFromProgress(progress: unknown): SavedTargetRead {
  if (!isRecord(progress)) return { kind: 'missing' };
  const saved = progress.connectedTaskDelete;
  if (saved === undefined) return { kind: 'missing' };
  if (
    !isRecord(saved) ||
    (saved.kind !== 'worktree' && saved.kind !== 'work_entry') ||
    !boundedString(saved.localWorkspaceId) ||
    !boundedString(saved.localTaskId) ||
    !boundedString(saved.projectId) ||
    typeof saved.title !== 'string'
  ) {
    return { kind: 'invalid' };
  }
  if (saved.kind === 'worktree') {
    if (
      saved.workspaceKind !== 'single-repo' &&
      saved.workspaceKind !== 'multi-repo'
    )
      return { kind: 'invalid' };
    // Held to the wire policy, so a saved value can't fail the step parse.
    if (
      saved.expectedCreatedAt !== undefined &&
      (typeof saved.expectedCreatedAt !== 'string' ||
        !isHostedExpectedCreatedAt(saved.expectedCreatedAt))
    )
      return { kind: 'invalid' };
    return {
      kind: 'saved',
      value: {
        kind: 'worktree',
        localWorkspaceId: saved.localWorkspaceId,
        localTaskId: saved.localTaskId,
        projectId: saved.projectId,
        title: saved.title,
        workspaceKind: saved.workspaceKind,
        ...(typeof saved.expectedCreatedAt === 'string'
          ? { expectedCreatedAt: saved.expectedCreatedAt }
          : {}),
      },
    };
  }
  if (
    saved.workspaceKind !== undefined ||
    saved.expectedCreatedAt !== undefined
  )
    return { kind: 'invalid' };
  return {
    kind: 'saved',
    value: {
      kind: 'work_entry',
      localWorkspaceId: saved.localWorkspaceId,
      localTaskId: saved.localTaskId,
      projectId: saved.projectId,
      title: saved.title,
    },
  };
}

/**
 * Whether an earlier call already sent the archive and never learned its
 * outcome: the step stays submitted for good and is never resent.
 */
function stepWasSubmitted(progress: unknown): boolean {
  if (!isRecord(progress) || !isRecord(progress.directSteps)) return false;
  const step = progress.directSteps[STEP_KEY];
  return isRecord(step) && step.status === 'submitted';
}

function hasSavedCommandWork(progress: unknown): boolean {
  if (!isRecord(progress)) return false;
  const steps = isRecord(progress.steps) ? Object.keys(progress.steps) : [];
  return steps.length > 0 || hasDirectWriteProgress(progress);
}

/** Active or waiting chats: the web refuses to archive over them. */
function hasWorkInProgress(task: TaskSummary): boolean {
  return task.chats.active > 0 || task.chats.blocked > 0;
}

function readResult(value: unknown): HostTaskDeleteResult | null {
  const parsed = hostTaskDeleteResultSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function errorResult(
  error: ToolError,
): ToolServiceOutcome<HostTaskDeleteResult> {
  return { ok: false, error };
}

async function releaseBeforeExecution(
  context: ServerAuthorizedToolContext,
  input: HostTaskDeleteInput,
  claimToken: string,
  isNew: boolean,
  error: ToolError,
): Promise<ToolServiceOutcome<HostTaskDeleteResult>> {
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
  input: HostTaskDeleteInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<RemoteProjectWriteAuthorization> {
  const refusal = deleteRefusal(input);
  if (refusal !== null) return { ok: false, error: refusal };
  return authorizeConnectedTaskCollection(input, context, remote);
}

/** A live load of the task, held to the identity the task ID resolves to. */
async function loadLiveTask(
  input: HostTaskDeleteInput,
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
  const loaded = await loadConnectedTask(
    context,
    remote,
    remoteAgentReads(remote),
    input.taskId,
    true,
    new Date(Date.now() + CONNECTED_WRITE_DEADLINE_MS),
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
  return { ok: true as const, loaded: loaded.value };
}

/** Resolves the archive target on a first call; see the module comment. */
async function resolveTarget(
  input: HostTaskDeleteInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<Resolved> {
  const organization = connectedOrganizationError(input);
  if (organization !== null) return { ok: false, error: organization };
  const active = resolveActiveRemoteForWrite(remote);
  if (!active.ok) return active;
  const live = await loadLiveTask(input, context, active.remote);
  if (!live.ok) return live;
  const { loaded } = live;
  const authorized = await authorizeRemoteProjectWrite(context, loaded.project);
  if (!authorized.ok) return authorized;
  if (hasWorkInProgress(loaded.task)) {
    return {
      ok: false,
      error: toolError('failed_precondition', WORK_IN_PROGRESS),
    };
  }
  const base = {
    localWorkspaceId: loaded.identity.localWorkspaceId,
    localTaskId: loaded.identity.localTaskId,
    projectId: loaded.task.projectId,
    title: loaded.task.title,
  };
  if (loaded.identity.kind === 'work_entry') {
    return {
      ok: true,
      remote: active.remote,
      target: { kind: 'work_entry', ...base },
    };
  }
  const facts = await readConnectedWorkspaceFacts(
    active.remote,
    loaded.identity.localWorkspaceId,
    loaded.identity.localTaskId,
  );
  if (!facts.ok) return facts;
  // Never guess: a single-repo default could archive through the wrong
  // channel.
  const workspaceKind = facts.value.type;
  if (workspaceKind !== 'single-repo' && workspaceKind !== 'multi-repo') {
    return {
      ok: false,
      error: toolError('failed_precondition', WORKSPACE_KIND_UNKNOWN),
    };
  }
  return {
    ok: true,
    remote: active.remote,
    target: {
      kind: 'worktree',
      ...base,
      workspaceKind,
      ...(facts.value.worktreeCreatedAt === null
        ? {}
        : { expectedCreatedAt: facts.value.worktreeCreatedAt }),
    },
  };
}

function outputFor(
  input: HostTaskDeleteInput,
  context: ServerAuthorizedToolContext,
  target: SavedArchiveTarget,
): HostTaskDeleteResult | null {
  return readResult({
    host: input.host,
    taskId: input.taskId,
    lifecycle: 'archived',
    receipt: connectedReceipt(context, {
      operation: OPERATION,
      operationKey: input.idempotencyKey,
      projectId: target.projectId,
      taskId: input.taskId,
      status: 'completed',
    }),
  });
}

async function prepare(
  input: HostTaskDeleteInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<ToolPrepareResult> {
  const refusal = deleteRefusal(input);
  if (refusal !== null) return { ok: false, error: refusal };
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
  // A saved or finished archive may have removed the task already, so it is
  // confirmed against the stable identity's project, not a live read.
  if (existing !== null) {
    const authorized = await authorizeConnectedTaskCollection(
      input,
      context,
      remote,
    );
    return authorized.ok
      ? {
          ok: true,
          resolvedTargets: [
            { resourceKind: 'remote_task', displayName: 'Task' },
          ],
        }
      : authorized;
  }
  const resolved = await resolveTarget(input, context, remote);
  if (!resolved.ok) return resolved;
  return {
    ok: true,
    resolvedTargets: [
      {
        resourceKind: 'remote_task',
        displayName: safeDisplayName(resolved.target.title),
      },
    ],
  };
}

async function reconcile(
  input: HostTaskDeleteInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
) {
  const refusal = deleteRefusal(input);
  if (refusal !== null) return toolErrorResult(refusal);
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
  const output = readResult(row.resultJson);
  return output === null
    ? toolErrorResult(unknownOutcome(context, input))
    : toolSuccessResult(output, SUCCESS_TEXT);
}

async function run(
  input: HostTaskDeleteInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<ToolServiceOutcome<HostTaskDeleteResult>> {
  const refusal = deleteRefusal(input);
  if (refusal !== null) return errorResult(refusal);
  const organization = connectedOrganizationError(input);
  if (organization !== null) return errorResult(organization);
  let claimToken: string | null = null;
  try {
    const claim = await claimCloudWriteReceipt(context, {
      toolName: OPERATION,
      operationKey: input.idempotencyKey,
      argumentsHash: argumentsHash(input, remote),
    });
    if (claim.kind === 'conflict') return errorResult(conflict());
    if (claim.kind === 'replay') {
      const output = readResult(claim.result);
      return output === null
        ? errorResult(unknownOutcome(context, input))
        : { ok: true, output, text: SUCCESS_TEXT };
    }
    if (claim.kind === 'in_progress') {
      const error = toolError(
        'host_in_progress',
        'The host is still archiving this task. Retry with the same idempotency key.',
        { keyedMutation: true, details: { task_id: input.taskId } },
      );
      error.receiptId = receiptId(context, input.idempotencyKey);
      return errorResult(error);
    }
    const token = claim.claimToken;
    claimToken = token;
    const isNew = claim.kind === 'new';
    const release = (error: ToolError, asNew = isNew) =>
      releaseBeforeExecution(context, input, token, asNew, error);

    const progress = await readCloudWriteReceiptProgress(context, {
      toolName: OPERATION,
      operationKey: input.idempotencyKey,
      claimToken: token,
    });
    const savedRead = targetFromProgress(progress);
    if (savedRead.kind === 'invalid') {
      claimToken = null;
      return await release(unknownOutcome(context, input));
    }
    if (
      claim.kind === 'resume' &&
      savedRead.kind === 'missing' &&
      hasSavedCommandWork(progress)
    ) {
      claimToken = null;
      return await release(unknownOutcome(context, input), false);
    }

    let target: SavedArchiveTarget;
    let activeRemote: ResolvedRemote;
    if (savedRead.kind === 'saved') {
      // Resumed: the saved target, never a fresh read. The archive may
      // already have removed the task, so it need not load.
      target = savedRead.value;
      const identity = await resolveConnectedTaskIdentity(
        context,
        remote,
        input.taskId,
      );
      if (
        identity === null ||
        identity.kind !== target.kind ||
        identity.localWorkspaceId !== target.localWorkspaceId ||
        identity.localTaskId !== target.localTaskId
      ) {
        claimToken = null;
        return await release(unknownOutcome(context, input), false);
      }
      const active = resolveActiveRemoteForWrite(remote);
      if (!active.ok) {
        claimToken = null;
        return await release(active.error, false);
      }
      activeRemote = active.remote;
      const authorized = await authorizeConnectedTaskCollection(
        input,
        context,
        activeRemote,
      );
      if (!authorized.ok) {
        claimToken = null;
        return await release(authorized.error, false);
      }
      // A submitted archive is never resent, so the step below settles it
      // from a live read; only a step that may still be sent needs the
      // work-in-progress check.
      if (!stepWasSubmitted(progress)) {
        const live = await loadLiveTask(input, context, activeRemote);
        // Only a task that is gone may skip the work-in-progress check.
        if (!live.ok && live.error.code !== 'not_found') {
          claimToken = null;
          return await release(unknownOutcome(context, input), false);
        }
        if (live.ok && hasWorkInProgress(live.loaded.task)) {
          claimToken = null;
          return await release(
            toolError('failed_precondition', WORK_IN_PROGRESS),
            false,
          );
        }
      }
    } else {
      const resolved = await resolveTarget(input, context, remote);
      if (!resolved.ok) {
        claimToken = null;
        return await release(resolved.error);
      }
      target = resolved.target;
      activeRemote = resolved.remote;
      await writeCloudWriteReceiptProgress(context, {
        toolName: OPERATION,
        operationKey: input.idempotencyKey,
        claimToken: token,
        progress: {
          ...(isRecord(progress) ? progress : {}),
          connectedTaskDelete: target,
        },
      });
    }

    const step = await runRemoteWriteCommandStep(context, activeRemote, {
      toolName: OPERATION,
      operationKey: input.idempotencyKey,
      claimToken: token,
      stepKey: STEP_KEY,
      ...(target.kind === 'worktree'
        ? {
            type: 'portal.worktree.archive' as const,
            payload: {
              workspaceId: target.localWorkspaceId,
              worktreeId: target.localTaskId,
              workspaceKind: target.workspaceKind,
              ...(target.expectedCreatedAt === undefined
                ? {}
                : { expectedCreatedAt: target.expectedCreatedAt }),
            },
          }
        : {
            type: 'portal.work_entry.delete' as const,
            payload: {
              projectLocalId: target.localWorkspaceId,
              entryId: target.localTaskId,
              archive: true,
            },
          }),
      deadline: new Date(Date.now() + CONNECTED_WRITE_DEADLINE_MS),
      retryFailedAttempts: true,
    });

    switch (step.kind) {
      case 'completed': {
        const output = outputFor(input, context, target);
        if (output === null) {
          claimToken = null;
          return await release(unknownOutcome(context, input), false);
        }
        const stored = readResult(
          await completeCloudWriteReceipt(context, {
            toolName: OPERATION,
            operationKey: input.idempotencyKey,
            claimToken: token,
            result: output,
          }),
        );
        claimToken = null;
        return stored === null
          ? errorResult(unknownOutcome(context, input))
          : { ok: true, output: stored, text: SUCCESS_TEXT };
      }
      case 'failed':
      case 'undelivered': {
        claimToken = null;
        const delivered = step.kind === 'failed' && step.delivered;
        // An older computer refuses the archive channels before anything.
        if (delivered && step.response === null) {
          return await release(
            directReadError(DIRECT_STATUS.hostOutdated),
            false,
          );
        }
        if (delivered) {
          return await release(
            toolError('failed_precondition', ARCHIVE_REFUSED),
            false,
          );
        }
        // Refused before reaching the computer: nothing ran.
        return await release(
          toolError(
            'unavailable',
            'The computer could not be reached to archive the task. Try again.',
            { keyedMutation: true },
          ),
          false,
        );
      }
      case 'pending': {
        claimToken = null;
        if (!stepWasSubmitted(progress))
          return await release(unknownOutcome(context, input), false);
        // A same-key retry of an archive whose outcome was never learned:
        // settled by a live read of the task. Gone reads as archived, even
        // if something else removed it in the meantime.
        const live = await loadLiveTask(input, context, activeRemote);
        if (live.ok) {
          return await release(
            toolError('failed_precondition', ARCHIVE_NOT_APPLIED),
            false,
          );
        }
        if (live.error.code !== 'not_found')
          return await release(unknownOutcome(context, input), false);
        const output = outputFor(input, context, target);
        if (output === null)
          return await release(unknownOutcome(context, input), false);
        const stored = readResult(
          await completeCloudWriteReceipt(context, {
            toolName: OPERATION,
            operationKey: input.idempotencyKey,
            claimToken: token,
            result: output,
          }),
        );
        return stored === null
          ? errorResult(unknownOutcome(context, input))
          : { ok: true, output: stored, text: SUCCESS_TEXT };
      }
    }
  } catch {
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
    return errorResult(unknownOutcome(context, input));
  }
}

export const connectedTaskDeleteRoute: ConnectedHostRoute<
  HostTaskDeleteInput,
  HostTaskDeleteResult
> = {
  connected: run,
  connectedPrepare: prepare,
  connectedReconcile: reconcile,
  connectedAuthorizeCollection: authorizeCollection,
};
