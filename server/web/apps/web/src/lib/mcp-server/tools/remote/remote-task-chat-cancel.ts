import { REMOTE_CONTROL_CAPABILITY_CHAT_CANCEL_TURN } from '@canopy/protocol/remote-control/shell';
import { taskChatCancelResultSchema } from '@canopy/protocol/portable-tasks';
import { cloudWriteArgumentsHash } from '../../cloud-write-receipts';
import { safeDisplayName } from '../../display-name';
import type { ConnectedHostRoute } from '../../host-tool';
import type {
  HostTaskChatCancelInput,
  HostTaskChatCancelResult,
} from '../../host-wire/task-chat';
import type { ResolvedRemote } from '../../remotes/types';
import {
  toolError,
  toolErrorResult,
  toolSuccessResult,
} from '../../tool-errors';
import type {
  ResolvedConfirmationTarget,
  ServerAuthorizedToolContext,
  ToolPrepareResult,
} from '../../types';
import {
  abandonConnectedChatWrite,
  claimConnectedChatWrite,
  completeConnectedChatWrite,
  connectedChatAddress,
  connectedChatCapabilityError,
  connectedChatOrganizationReconcile,
  connectedChatWriteInProgressError,
  connectedChatWriteReceiptId,
  connectedChatWriteStep,
  connectedChatWriteUnknownError,
  isRecord,
  reconcileConnectedChatWrite,
  releaseConnectedChatWriteClaim,
  resolveConnectedChatEntityLocalId,
  resolveConnectedChatWriteTarget,
} from './chat-write-support';
import type { ConnectedChatWriteTarget } from './chat-write-support';
import { remoteNotFound } from './projection';
import { connectedReceipt } from './connected-receipt';
import { authorizeConnectedChatCollection } from './collection-authorization';

const OPERATION = 'task_chat_cancel';
const SUCCESS_TEXT = 'Requested a stop for the specified chat turn.';
const CAPABILITY_ERROR = 'This host cannot stop one exact chat turn.';

function canonicalArguments(
  input: HostTaskChatCancelInput,
  remote: ResolvedRemote,
) {
  return {
    remoteId: remote.remoteId,
    taskId: input.taskId,
    chatId: input.chatId,
    turnId: input.turnId,
  };
}

function requiredError(
  target: ConnectedChatWriteTarget,
  remote: ResolvedRemote,
) {
  const capability = connectedChatCapabilityError(
    remote,
    REMOTE_CONTROL_CAPABILITY_CHAT_CANCEL_TURN,
  );
  if (capability !== null) return capability;
  return target.loaded.local.kind === 'worktree' &&
    target.loaded.local.localWorktreeId !== null
    ? null
    : toolError('capability_missing', CAPABILITY_ERROR);
}

function statusFromLastTurn(
  input: HostTaskChatCancelInput,
  target: ConnectedChatWriteTarget,
  outcome: 'stop_requested' | 'turn_not_active',
): HostTaskChatChatStatus {
  const lastTurn = target.loaded.chat.lastTurn;
  if (lastTurn !== null && lastTurn.turnId === input.turnId) {
    switch (lastTurn.status) {
      case 'queued':
      case 'running':
      case 'waiting_for_input':
      case 'waiting_for_approval':
        return lastTurn.status;
      case 'complete':
        return 'idle';
      case 'failed':
        return 'failed';
      case 'cancelled':
        return 'stopped';
    }
  }
  return outcome === 'stop_requested' ? 'running' : 'idle';
}

type HostTaskChatChatStatus = HostTaskChatCancelResult['turnStatus'];

function commandOutcome(value: unknown) {
  if (typeof value !== 'object' || value === null || !('outcome' in value)) {
    return null;
  }
  const outcome = value.outcome;
  return outcome === 'stop_requested' || outcome === 'turn_not_active'
    ? outcome
    : null;
}

function outputFor(
  input: HostTaskChatCancelInput,
  context: ServerAuthorizedToolContext,
  target: ConnectedChatWriteTarget,
  operationKey: string,
  outcome: 'stop_requested' | 'turn_not_active',
): HostTaskChatCancelResult {
  return taskChatCancelResultSchema.parse({
    host: input.host,
    outcome,
    stopRequested: outcome === 'stop_requested',
    turnStatus: statusFromLastTurn(input, target, outcome),
    receipt: connectedReceipt(context, {
      operation: OPERATION,
      operationKey,
      receiptId: connectedChatWriteReceiptId(context, OPERATION, operationKey),
      projectId: target.loaded.task.projectId,
      taskId: input.taskId,
      chatId: input.chatId,
      turnId: input.turnId,
      status: outcome === 'stop_requested' ? 'accepted' : 'completed',
    }),
  });
}

function storedResult(value: unknown): HostTaskChatCancelResult | null {
  const parsed = taskChatCancelResultSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function confirmationTargets(
  target: ConnectedChatWriteTarget,
): ResolvedConfirmationTarget[] {
  return [
    {
      resourceKind: 'remote_task',
      displayName: safeDisplayName(target.loaded.task.title),
    },
    {
      resourceKind: 'remote_task_chat',
      displayName: safeDisplayName(target.loaded.chat.title),
    },
    { resourceKind: 'remote_task_turn', displayName: 'the requested turn' },
  ];
}

async function resolveTurnLocalId(
  input: HostTaskChatCancelInput,
  context: ServerAuthorizedToolContext,
  target: ConnectedChatWriteTarget,
) {
  return resolveConnectedChatEntityLocalId(
    context,
    target.remote,
    target.loaded,
    'TURN',
    input.turnId,
  );
}

async function prepare(
  input: HostTaskChatCancelInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<ToolPrepareResult> {
  const authorization = await authorizeConnectedChatCollection(
    input,
    context,
    remote,
  );
  if (!authorization.ok) return authorization;
  const receipt = await reconcileConnectedChatWrite(
    context,
    OPERATION,
    input.idempotencyKey,
    cloudWriteArgumentsHash(canonicalArguments(input, remote)),
  );
  if (receipt.kind === 'conflict') {
    return {
      ok: false,
      error: toolError(
        'idempotency_conflict',
        'This idempotency key was used for a different chat operation.',
      ),
    };
  }
  if (receipt.kind === 'completed' || receipt.kind === 'pending') {
    if (receipt.kind === 'completed' && storedResult(receipt.result) === null) {
      return {
        ok: false,
        error: toolError(
          'internal_error',
          'The saved chat stop receipt could not be read.',
        ),
      };
    }
    return {
      ok: true,
      resolvedTargets: [
        { resourceKind: 'remote_task', displayName: 'Task' },
        { resourceKind: 'remote_task_chat', displayName: 'Chat' },
        { resourceKind: 'remote_task_turn', displayName: 'the requested turn' },
      ],
    };
  }
  const resolved = await resolveConnectedChatWriteTarget(
    context,
    remote,
    input,
  );
  if (!resolved.ok) return resolved;
  const unsupported = requiredError(resolved.target, resolved.target.remote);
  if (unsupported !== null) return { ok: false, error: unsupported };
  const localTurnId = await resolveTurnLocalId(input, context, resolved.target);
  if (localTurnId === null) return remoteNotFound();
  return {
    ok: true,
    resolvedTargets: confirmationTargets(resolved.target),
  };
}

async function reconcile(
  input: HostTaskChatCancelInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
) {
  const organizationResult = connectedChatOrganizationReconcile(input);
  if (organizationResult !== null) return organizationResult;
  const operationKey = input.idempotencyKey;
  const receipt = await reconcileConnectedChatWrite(
    context,
    OPERATION,
    operationKey,
    cloudWriteArgumentsHash(canonicalArguments(input, remote)),
  );
  if (receipt.kind === 'conflict') {
    return toolErrorResult(
      toolError(
        'idempotency_conflict',
        'This idempotency key was used for a different chat operation.',
      ),
    );
  }
  if (receipt.kind !== 'completed') return null;
  const output = storedResult(receipt.result);
  return output === null
    ? toolErrorResult(
        toolError(
          'internal_error',
          'The saved chat stop receipt could not be read.',
        ),
      )
    : toolSuccessResult(output, SUCCESS_TEXT);
}

async function releasePending(
  context: ServerAuthorizedToolContext,
  operationKey: string,
  claimToken: string,
  error: ReturnType<typeof toolError>,
) {
  try {
    await releaseConnectedChatWriteClaim(
      context,
      OPERATION,
      operationKey,
      claimToken,
    );
    return { ok: false as const, error };
  } catch {
    return {
      ok: false as const,
      error: connectedChatWriteUnknownError(context, OPERATION, operationKey),
    };
  }
}

async function abandon(
  context: ServerAuthorizedToolContext,
  operationKey: string,
  claimToken: string,
): Promise<boolean> {
  try {
    await abandonConnectedChatWrite(
      context,
      OPERATION,
      operationKey,
      claimToken,
    );
    return true;
  } catch {
    return false;
  }
}

async function complete(
  input: HostTaskChatCancelInput,
  context: ServerAuthorizedToolContext,
  target: ConnectedChatWriteTarget,
  operationKey: string,
  claimToken: string,
  outcome: 'stop_requested' | 'turn_not_active',
): Promise<
  | { ok: true; output: HostTaskChatCancelResult; text: string }
  | { ok: false; error: ReturnType<typeof toolError> }
> {
  const output = outputFor(input, context, target, operationKey, outcome);
  try {
    const result = await completeConnectedChatWrite(
      context,
      OPERATION,
      operationKey,
      claimToken,
      output,
    );
    const stored = storedResult(result);
    return stored === null
      ? {
          ok: false,
          error: connectedChatWriteUnknownError(
            context,
            OPERATION,
            operationKey,
          ),
        }
      : { ok: true, output: stored, text: SUCCESS_TEXT };
  } catch {
    return {
      ok: false,
      error: connectedChatWriteUnknownError(context, OPERATION, operationKey),
    };
  }
}

async function run(
  input: HostTaskChatCancelInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<
  | { ok: true; output: HostTaskChatCancelResult; text: string }
  | { ok: false; error: ReturnType<typeof toolError> }
> {
  const operationKey = input.idempotencyKey;
  let claimToken: string | null = null;
  try {
    const authorization = await authorizeConnectedChatCollection(
      input,
      context,
      remote,
    );
    if (!authorization.ok) return authorization;
    const claim = await claimConnectedChatWrite(
      context,
      OPERATION,
      operationKey,
      canonicalArguments(input, remote),
    );
    if (claim.kind === 'conflict') {
      return {
        ok: false,
        error: toolError(
          'idempotency_conflict',
          'This idempotency key was used for a different chat operation.',
        ),
      };
    }
    if (claim.kind === 'replay') {
      const output = storedResult(claim.result);
      return output === null
        ? {
            ok: false,
            error: connectedChatWriteUnknownError(
              context,
              OPERATION,
              operationKey,
            ),
          }
        : { ok: true, output, text: SUCCESS_TEXT };
    }
    if (claim.kind === 'in_progress') {
      return {
        ok: false,
        error: connectedChatWriteInProgressError(
          context,
          OPERATION,
          operationKey,
          input.taskId,
        ),
      };
    }
    claimToken = claim.claimToken;
    const resolved = await resolveConnectedChatWriteTarget(
      context,
      remote,
      input,
    );
    if (!resolved.ok) {
      if (claim.kind === 'new') {
        const released = await abandon(context, operationKey, claimToken);
        return released
          ? resolved
          : {
              ok: false,
              error: connectedChatWriteUnknownError(
                context,
                OPERATION,
                operationKey,
              ),
            };
      }
      return await releasePending(
        context,
        operationKey,
        claimToken,
        connectedChatWriteUnknownError(context, OPERATION, operationKey),
      );
    }
    const unsupported = requiredError(resolved.target, resolved.target.remote);
    if (unsupported !== null) {
      if (claim.kind === 'new') {
        const released = await abandon(context, operationKey, claimToken);
        return released
          ? { ok: false, error: unsupported }
          : {
              ok: false,
              error: connectedChatWriteUnknownError(
                context,
                OPERATION,
                operationKey,
              ),
            };
      }
      return await releasePending(
        context,
        operationKey,
        claimToken,
        connectedChatWriteUnknownError(context, OPERATION, operationKey),
      );
    }
    const address = connectedChatAddress(resolved.target.loaded);
    const localTurnId = await resolveTurnLocalId(
      input,
      context,
      resolved.target,
    );
    if (address === null || localTurnId === null) {
      const error = remoteNotFound().error;
      if (claim.kind === 'new') {
        const released = await abandon(context, operationKey, claimToken);
        return released
          ? { ok: false, error }
          : {
              ok: false,
              error: connectedChatWriteUnknownError(
                context,
                OPERATION,
                operationKey,
              ),
            };
      }
      return await releasePending(context, operationKey, claimToken, error);
    }
    const step = await connectedChatWriteStep(context, resolved.target.remote, {
      operation: OPERATION,
      operationKey,
      claimToken,
      stepKey: 'stop_turn',
      type: 'portal.chat.cancel_turn',
      target: address.target,
      payload: { ...address.payload, turnId: localTurnId },
      deadline: new Date(Date.now() + 25_000),
      retryFailedAttempts: true,
    });
    if (step.kind === 'pending') {
      return await releasePending(
        context,
        operationKey,
        claimToken,
        step.outcomeUnknown
          ? connectedChatWriteUnknownError(context, OPERATION, operationKey)
          : connectedChatWriteInProgressError(
              context,
              OPERATION,
              operationKey,
              input.taskId,
            ),
      );
    }
    if (step.kind === 'undelivered' || step.kind === 'failed') {
      const released = await abandon(context, operationKey, claimToken);
      return {
        ok: false,
        error: released
          ? toolError(
              'failed_precondition',
              'The host could not process the chat turn stop request.',
            )
          : connectedChatWriteUnknownError(context, OPERATION, operationKey),
      };
    }
    if (isRecord(step.response) && step.response.ok === false) {
      const released = await abandon(context, operationKey, claimToken);
      return {
        ok: false,
        error: released
          ? toolError(
              'failed_precondition',
              'The host could not process the chat turn stop request.',
            )
          : connectedChatWriteUnknownError(context, OPERATION, operationKey),
      };
    }
    const outcome = commandOutcome(step.response);
    if (outcome === null) {
      return await releasePending(
        context,
        operationKey,
        claimToken,
        connectedChatWriteUnknownError(context, OPERATION, operationKey),
      );
    }
    return await complete(
      input,
      context,
      resolved.target,
      operationKey,
      claimToken,
      outcome,
    );
  } catch {
    return claimToken === null
      ? {
          ok: false,
          error: toolError(
            'unavailable',
            'The chat turn could not be stopped.',
            { keyedMutation: true },
          ),
        }
      : releasePending(
          context,
          operationKey,
          claimToken,
          connectedChatWriteUnknownError(context, OPERATION, operationKey),
        );
  }
}

export const connectedTaskChatCancelRoute: ConnectedHostRoute<
  HostTaskChatCancelInput,
  HostTaskChatCancelResult
> = {
  connected: run,
  connectedPrepare: prepare,
  connectedReconcile: reconcile,
};
