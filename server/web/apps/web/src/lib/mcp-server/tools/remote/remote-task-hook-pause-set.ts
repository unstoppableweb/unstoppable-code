import { z } from 'zod';
import { isHostedId } from '@canopy/protocol/remote-control/channels';
import type { AgentReadResult } from '@/lib/mcp-server/remotes/reads';
import type { HostedHookPauseReply } from '../../remotes/direct/hosted-host-operations';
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
  hostTaskHookListResultSchema,
  hostTaskHookPauseSetInputSchema,
  hostTaskHookPauseSetResultSchemaForInput,
  type HostTaskHookPauseSetInput,
  type HostTaskHookPauseSetResult,
} from '../../host-wire/task-chat';
import type { ResolvedRemote } from '../../remotes/types';
import {
  toolError,
  toolErrorResult,
  toolSuccessResult,
  type ToolError,
  type McpToolResult,
} from '../../tool-errors';
import type {
  ServerAuthorizedToolContext,
  ToolPrepareResult,
} from '../../types';
import { authorizeConnectedTaskCollection } from './collection-authorization';
import { connectedOrganizationError } from './connected-organization';
import { connectedReceipt } from './connected-receipt';
import {
  CONNECTED_WRITE_DEADLINE_MS,
  ConnectedCommandEnvelopeConflictError,
  isRecord,
  remoteStepFailure,
  runConnectedWriteCommandStep,
} from './create-support';
import { readConnectedTaskHooks } from './remote-task-hook-list';
import { loadConnectedTask, resolveConnectedTaskIdentity } from './projection';
import {
  authorizeRemoteProjectWrite,
  releaseRemoteWriteClaim,
  resolveActiveRemoteForWrite,
} from './remote-write';
import { remoteAgentReads } from './target';

/**
 * `task_hook_pause_set` on a computer connected directly for agents
 * (CAN-7445): one `hook:change-pause` step, after a live hook read that
 * refuses an unknown `hookKey` before anything is sent. The reply's
 * `pausedHookKeys` is the authoritative pause set, for `all` too.
 */
const OPERATION = 'task_hook_pause_set';
const SUCCESS_TEXT = 'Updated task hook pause state.';
const savedTargetSchema = z.strictObject({
  localWorkspaceId: z.string().min(1).max(512),
  localTaskId: z.string().min(1).max(512),
  projectId: z.uuid(),
  title: z.string(),
  hooks: hostTaskHookListResultSchema.shape.hooks,
});
type SavedTarget = z.infer<typeof savedTargetSchema>;
type Outcome = ToolServiceOutcome<HostTaskHookPauseSetResult>;

function receiptId(
  context: ServerAuthorizedToolContext,
  input: HostTaskHookPauseSetInput,
): string {
  return deterministicCloudWriteId(context, {
    toolName: OPERATION,
    operationKey: input.idempotencyKey,
    purpose: 'receipt',
  });
}

function unknownOutcome(
  context: ServerAuthorizedToolContext,
  input: HostTaskHookPauseSetInput,
): ToolError {
  return {
    ...toolError(
      'host_outcome_unknown',
      'The host may have accepted this request. Retry with the same idempotency key.',
      { keyedMutation: true, details: { task_id: input.taskId } },
    ),
    receiptId: receiptId(context, input),
  };
}

function conflict(): ToolError {
  return toolError(
    'idempotency_conflict',
    'This idempotency key was used for a different hook pause request.',
  );
}

function argumentsHash(
  input: HostTaskHookPauseSetInput,
  remote: ResolvedRemote,
): string {
  return cloudWriteArgumentsHash({
    remoteId: remote.remoteId,
    organizationId: input.organizationId ?? null,
    taskId: input.taskId,
    paused: input.paused,
    hookKey: input.hookKey ?? null,
    all: input.all === true,
  });
}

function inputError(input: HostTaskHookPauseSetInput): ToolError | null {
  if (!hostTaskHookPauseSetInputSchema.safeParse(input).success) {
    return toolError(
      'invalid_argument',
      'Provide exactly one hook key or all: true and a pause state.',
    );
  }
  return connectedOrganizationError(input);
}

function coworkError(): ToolError {
  return toolError('invalid_argument', 'This task has no hooks.');
}

function readResult(
  value: unknown,
  input: HostTaskHookPauseSetInput,
): HostTaskHookPauseSetResult | null {
  const parsed =
    hostTaskHookPauseSetResultSchemaForInput(input).safeParse(value);
  return parsed.success ? parsed.data : null;
}

function savedTarget(
  progress: unknown,
):
  | { kind: 'missing' }
  | { kind: 'invalid' }
  | { kind: 'saved'; target: SavedTarget } {
  if (!isRecord(progress) || progress.connectedHookPause === undefined)
    return { kind: 'missing' };
  const parsed = savedTargetSchema.safeParse(progress.connectedHookPause);
  return parsed.success
    ? { kind: 'saved', target: parsed.data }
    : { kind: 'invalid' };
}

function hasCommandWork(progress: unknown): boolean {
  if (!isRecord(progress)) return false;
  return (
    (isRecord(progress.steps) && Object.keys(progress.steps).length > 0) ||
    (isRecord(progress.connectedCommandEnvelopes) &&
      isRecord(progress.connectedCommandEnvelopes.steps) &&
      Object.keys(progress.connectedCommandEnvelopes.steps).length > 0)
  );
}

async function authorizeCollection(
  input: HostTaskHookPauseSetInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<{ ok: true } | { ok: false; error: ToolError }> {
  const invalid = inputError(input);
  if (invalid !== null) return { ok: false, error: invalid };
  const identity = await resolveConnectedTaskIdentity(
    context,
    remote,
    input.taskId,
  );
  if (identity?.kind === 'work_entry')
    return { ok: false, error: coworkError() };
  return authorizeConnectedTaskCollection(input, context, remote);
}

async function resolveTarget(
  input: HostTaskHookPauseSetInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<AgentReadResult<{ target: SavedTarget; remote: ResolvedRemote }>> {
  const identity = await resolveConnectedTaskIdentity(
    context,
    remote,
    input.taskId,
  );
  if (identity === null)
    return {
      ok: false,
      error: toolError('not_found', 'The task could not be found.'),
    };
  if (identity.kind === 'work_entry')
    return { ok: false, error: coworkError() };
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
    loaded.value.identity.kind !== 'worktree' ||
    loaded.value.task.taskId !== input.taskId ||
    loaded.value.identity.localWorkspaceId !== identity.localWorkspaceId ||
    loaded.value.identity.localTaskId !== identity.localTaskId
  ) {
    return {
      ok: false,
      error: toolError('not_found', 'The task could not be found.'),
    };
  }
  const authorized = await authorizeRemoteProjectWrite(
    context,
    loaded.value.project,
  );
  if (!authorized.ok) return authorized;
  // A live read: an older computer refuses it, so the call ends
  // `host_unsupported` before any write.
  const read = await readConnectedTaskHooks(active.remote, identity);
  if (!read.ok) return read;
  if (
    input.hookKey !== undefined &&
    !read.hooks.some((hook) => hook.hookKey === input.hookKey)
  ) {
    return {
      ok: false,
      error: toolError(
        'not_found',
        'The hook could not be found in this task.',
      ),
    };
  }
  if (input.hookKey !== undefined && !isHostedId(input.hookKey)) {
    return {
      ok: false,
      error: toolError(
        'failed_precondition',
        'This hook has a key too long for an agent to pause or resume.',
      ),
    };
  }
  return {
    ok: true,
    value: {
      remote: active.remote,
      target: {
        localWorkspaceId: identity.localWorkspaceId,
        localTaskId: identity.localTaskId,
        projectId: loaded.value.task.projectId,
        title: loaded.value.task.title,
        hooks: read.hooks,
      },
    },
  };
}

async function prepare(
  input: HostTaskHookPauseSetInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<ToolPrepareResult> {
  const invalid = inputError(input);
  if (invalid !== null) return { ok: false, error: invalid };
  const row = await (context.db ?? prisma).agentCloudWriteReceipt.findFirst({
    where: {
      agentConnectionId: context.connection.id,
      toolName: OPERATION,
      operationKey: input.idempotencyKey,
    },
    select: { argumentsHash: true, status: true, resultJson: true },
  });
  if (row !== null && row.argumentsHash !== argumentsHash(input, remote))
    return { ok: false, error: conflict() };
  const saved = savedTarget(row?.resultJson);
  if (
    row?.status === 'PENDING' &&
    (saved.kind === 'invalid' ||
      (saved.kind === 'missing' && hasCommandWork(row.resultJson)))
  ) {
    return { ok: false, error: unknownOutcome(context, input) };
  }
  if (row?.status === 'COMPLETED' || saved.kind === 'saved') {
    const authorized = await authorizeCollection(input, context, remote);
    if (!authorized.ok) return authorized;
    if (
      row?.status === 'COMPLETED' &&
      readResult(row.resultJson, input) === null
    )
      return { ok: false, error: unknownOutcome(context, input) };
    return {
      ok: true,
      resolvedTargets: [
        {
          resourceKind: 'remote_task',
          displayName: safeDisplayName(
            saved.kind === 'saved' ? saved.target.title : 'Task',
          ),
        },
      ],
    };
  }
  const resolved = await resolveTarget(input, context, remote);
  return resolved.ok
    ? {
        ok: true,
        resolvedTargets: [
          {
            resourceKind: 'remote_task',
            displayName: safeDisplayName(resolved.value.target.title),
          },
        ],
      }
    : resolved;
}

async function reconcile(
  input: HostTaskHookPauseSetInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<McpToolResult | null> {
  const invalid = inputError(input);
  if (invalid !== null) return toolErrorResult(invalid);
  const row = await (context.db ?? prisma).agentCloudWriteReceipt.findFirst({
    where: {
      agentConnectionId: context.connection.id,
      toolName: OPERATION,
      operationKey: input.idempotencyKey,
    },
    select: { argumentsHash: true, status: true, resultJson: true },
  });
  if (row === null) return null;
  if (row.argumentsHash !== argumentsHash(input, remote))
    return toolErrorResult(conflict());
  if (row.status !== 'COMPLETED') return null;
  const result = readResult(row.resultJson, input);
  return result === null
    ? toolErrorResult(unknownOutcome(context, input))
    : toolSuccessResult(result, SUCCESS_TEXT);
}

async function releaseFailure(
  context: ServerAuthorizedToolContext,
  input: HostTaskHookPauseSetInput,
  claimToken: string,
  abandon: boolean,
  error: ToolError,
): Promise<Outcome> {
  try {
    const claim = {
      toolName: OPERATION,
      operationKey: input.idempotencyKey,
      claimToken,
    };
    if (abandon) await abandonCloudWriteReceipt(context, claim);
    else await releaseRemoteWriteClaim(context, claim);
    return { ok: false, error };
  } catch {
    return { ok: false, error: unknownOutcome(context, input) };
  }
}

/**
 * The saved `hook:change-pause` reply: `{ok: true, pausedHookKeys}` when
 * applied, `{ok: false, code, error}` when the computer refused it.
 */
function hookPauseReply(response: unknown): HostedHookPauseReply | null {
  if (!isRecord(response)) return null;
  if (
    response.ok === true &&
    Array.isArray(response.pausedHookKeys) &&
    response.pausedHookKeys.every((key) => typeof key === 'string')
  ) {
    return { ok: true, pausedHookKeys: response.pausedHookKeys };
  }
  if (
    response.ok === false &&
    (response.code === 'not_found' || response.code === 'invalid_payload')
  ) {
    return {
      ok: false,
      code: response.code,
      error: typeof response.error === 'string' ? response.error : '',
    };
  }
  return null;
}

async function run(
  input: HostTaskHookPauseSetInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<Outcome> {
  const invalid = inputError(input);
  if (invalid !== null) return { ok: false, error: invalid };
  let claimToken: string | null = null;
  try {
    // Kind refusal precedes a claim, including calls that bypass preparation.
    const identity = await resolveConnectedTaskIdentity(
      context,
      remote,
      input.taskId,
    );
    if (identity?.kind === 'work_entry')
      return { ok: false, error: coworkError() };
    const claim = await claimCloudWriteReceipt(context, {
      toolName: OPERATION,
      operationKey: input.idempotencyKey,
      argumentsHash: argumentsHash(input, remote),
    });
    if (claim.kind === 'conflict') return { ok: false, error: conflict() };
    if (claim.kind === 'replay') {
      const output = readResult(claim.result, input);
      return output === null
        ? { ok: false, error: unknownOutcome(context, input) }
        : { ok: true, output, text: SUCCESS_TEXT };
    }
    if (claim.kind === 'in_progress') {
      return {
        ok: false,
        error: {
          ...toolError(
            'host_in_progress',
            'The host is still updating task hooks. Retry with the same idempotency key.',
            { keyedMutation: true },
          ),
          receiptId: receiptId(context, input),
        },
      };
    }
    claimToken = claim.claimToken;
    const progress = await readCloudWriteReceiptProgress(context, {
      toolName: OPERATION,
      operationKey: input.idempotencyKey,
      claimToken,
    });
    const saved = savedTarget(progress);
    if (
      saved.kind === 'invalid' ||
      (claim.kind === 'resume' &&
        saved.kind === 'missing' &&
        hasCommandWork(progress))
    ) {
      return await releaseFailure(
        context,
        input,
        claimToken,
        false,
        unknownOutcome(context, input),
      );
    }
    let target: SavedTarget;
    let activeRemote: ResolvedRemote;
    if (saved.kind === 'saved') {
      target = saved.target;
      if (
        identity === null ||
        identity.kind !== 'worktree' ||
        identity.localWorkspaceId !== target.localWorkspaceId ||
        identity.localTaskId !== target.localTaskId
      )
        return await releaseFailure(
          context,
          input,
          claimToken,
          false,
          unknownOutcome(context, input),
        );
      const authorized = await authorizeCollection(input, context, remote);
      if (!authorized.ok)
        return await releaseFailure(
          context,
          input,
          claimToken,
          false,
          authorized.error,
        );
      const active = resolveActiveRemoteForWrite(remote);
      if (!active.ok)
        return await releaseFailure(
          context,
          input,
          claimToken,
          false,
          active.error,
        );
      activeRemote = active.remote;
    } else {
      const resolved = await resolveTarget(input, context, remote);
      if (!resolved.ok)
        return await releaseFailure(
          context,
          input,
          claimToken,
          claim.kind === 'new',
          resolved.error,
        );
      target = resolved.value.target;
      activeRemote = resolved.value.remote;
      await writeCloudWriteReceiptProgress(context, {
        toolName: OPERATION,
        operationKey: input.idempotencyKey,
        claimToken,
        progress: {
          ...(isRecord(progress) ? progress : {}),
          connectedHookPause: target,
        },
      });
    }
    const step = await runConnectedWriteCommandStep(context, activeRemote, {
      toolName: OPERATION,
      operationKey: input.idempotencyKey,
      claimToken,
      stepKey: 'hook-pause',
      type: input.paused ? 'portal.hook.pause' : 'portal.hook.resume',
      target: {
        workspaceLocalId: target.localWorkspaceId,
        worktreeLocalId: target.localTaskId,
      },
      payload: {
        projectId: target.localWorkspaceId,
        worktreeId: target.localTaskId,
        ...(input.hookKey === undefined
          ? { all: true }
          : { hookKey: input.hookKey }),
      },
      deadline: new Date(Date.now() + CONNECTED_WRITE_DEADLINE_MS),
    });
    const reply = hookPauseReply(
      step.kind === 'completed' || step.kind === 'failed'
        ? step.response
        : null,
    );
    if (step.kind !== 'completed') {
      // Only the computer's own `not_found` means the hook is gone; an
      // `invalid_payload` refusal is the generic delivered refusal.
      const error =
        step.kind === 'failed' &&
        reply?.ok === false &&
        reply.code === 'not_found'
          ? {
              ...toolError(
                'not_found',
                'The hook could not be found in this task.',
              ),
              receiptId: receiptId(context, input),
            }
          : remoteStepFailure(step, receiptId(context, input), input.taskId);
      return await releaseFailure(context, input, claimToken, false, error);
    }
    if (reply === null || !reply.ok) {
      return await releaseFailure(
        context,
        input,
        claimToken,
        false,
        unknownOutcome(context, input),
      );
    }
    // Descriptor reads are not a second mutation. Retain the scoped pre-command
    // descriptors if the cache is temporarily unavailable after acceptance.
    let hooks = target.hooks;
    try {
      const read = await readConnectedTaskHooks(activeRemote, target);
      if (read.ok) hooks = read.hooks;
    } catch {
      // The reply still supplies the authoritative pause set.
    }
    const pausedKeys = new Set(reply.pausedHookKeys);
    const output = readResult(
      {
        host: input.host,
        hooks: hooks.map((hook) => ({
          ...hook,
          paused: pausedKeys.has(hook.hookKey),
        })),
        receipt: connectedReceipt(context, {
          operation: OPERATION,
          operationKey: input.idempotencyKey,
          projectId: target.projectId,
          taskId: input.taskId,
          status: 'completed',
        }),
      },
      input,
    );
    if (output === null)
      return await releaseFailure(
        context,
        input,
        claimToken,
        false,
        unknownOutcome(context, input),
      );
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
      ? { ok: false, error: unknownOutcome(context, input) }
      : { ok: true, output: stored, text: SUCCESS_TEXT };
  } catch (error) {
    if (claimToken !== null) {
      try {
        await releaseRemoteWriteClaim(context, {
          toolName: OPERATION,
          operationKey: input.idempotencyKey,
          claimToken,
        });
      } catch {
        /* Preserve the original keyed receipt. */
      }
    }
    return {
      ok: false,
      error:
        error instanceof ConnectedCommandEnvelopeConflictError
          ? conflict()
          : unknownOutcome(context, input),
    };
  }
}

export const connectedTaskHookPauseSetRoute: ConnectedHostRoute<
  HostTaskHookPauseSetInput,
  HostTaskHookPauseSetResult
> = {
  connected: run,
  connectedPrepare: prepare,
  connectedReconcile: reconcile,
  connectedAuthorizeCollection: authorizeCollection,
};
