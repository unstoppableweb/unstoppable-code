import { CoreApiError } from '@/lib/agentic-core/core-facade';
import {
  commandOwnedConversationTurn,
  holdOwnedConversationTurn,
} from '@/lib/cloud/cloud-conversation-service';
import {
  hostTaskChatQueueUpdateResultSchema,
  type HostTaskChatQueueUpdateInput,
  type HostTaskChatQueueUpdateResult,
} from '../../host-wire/task-chat';
import type { ToolServiceOutcome } from '../../define-tool';
import type { ManagedHostRoute } from '../../host-tool';
import {
  toolError,
  toolErrorResult,
  toolSuccessResult,
  type ToolError,
} from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import {
  abandonCloudWriteReceipt,
  claimCloudWriteReceipt,
  cloudWriteArgumentsHash,
  completeCloudWriteReceipt,
  deterministicCloudWriteId,
  readCloudWriteReceiptProgress,
  writeCloudWriteReceiptProgress,
} from '../../cloud-write-receipts';
import { creditCeilingRefusal } from '../../limits/connection-limits';
import { releaseRemoteWriteClaim } from '../remote/remote-write';
import {
  authorizeManagedWriteProject,
  parseManagedWriteScope,
  type ManagedQueueCommandPending,
  type ManagedQueueEditHold,
  type ManagedQueueCommandEnvelope,
  readManagedWriteReceipt,
} from './lifecycle-write';
import { derivedCloudId } from './common';
import { managedSteeringUnavailable } from './delivery';
import { resolveCloudTaskChat } from './task-identities';
import {
  activeConversationSourceKey,
  loadManagedConversationSnapshot,
  managedQueueCommandId,
  queuedTurnInSnapshot,
} from './queued-turn';
import { managedWriteReceipt } from './write-receipt';
import { prisma } from '@/lib/prisma';

const TOOL_NAME = 'task_chat_queue_update';
const QUEUED_MESSAGE_NOT_FOUND = 'The queued chat message was not found.';
const QUEUE_UNAVAILABLE = 'The chat queue could not be updated.';

type ResolvedChat = Extract<
  Awaited<ReturnType<typeof resolveCloudTaskChat>>,
  { ok: true }
>;

function unavailable(): ToolError {
  return toolError('unavailable', QUEUE_UNAVAILABLE, { keyedMutation: true });
}

function outcomeUnknown(): ToolError {
  return toolError(
    'host_outcome_unknown',
    'The queue update may have been applied. Read the chat before retrying with the same key.',
  );
}

function commandError(error: unknown): ToolError {
  if (error instanceof CoreApiError) {
    if (error.code === 'AGENT_CONVERSATION_PROTOCOL_MISMATCH') {
      return toolError(
        'capability_missing',
        'This chat does not support queue updates.',
      );
    }
    if (error.status === 404) {
      return toolError('not_found', QUEUED_MESSAGE_NOT_FOUND);
    }
    if (error.status === 409) {
      return toolError(
        'failed_precondition',
        'The queued message changed before the update could be applied.',
      );
    }
    if ([400, 401, 403, 422].includes(error.status)) {
      return toolError(
        'failed_precondition',
        'The queue update could not be applied in the current chat state.',
      );
    }
  }
  return unavailable();
}

function canonicalArguments(input: HostTaskChatQueueUpdateInput): string {
  return cloudWriteArgumentsHash({
    taskId: input.taskId,
    chatId: input.chatId,
    queuedMessageId: input.queuedMessageId,
    action: input.action,
    text: input.text ?? null,
  });
}

function storedResult(
  result: unknown,
): ToolServiceOutcome<HostTaskChatQueueUpdateResult> {
  const parsed = hostTaskChatQueueUpdateResultSchema.safeParse(result);
  return parsed.success
    ? { ok: true, output: parsed.data, text: 'Updated the chat queue.' }
    : { ok: false, error: unavailable() };
}

type ReceiptInspection =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'pending';
      readonly scope: ReturnType<typeof parseManagedWriteScope>;
    }
  | {
      readonly kind: 'return';
      readonly outcome: ToolServiceOutcome<HostTaskChatQueueUpdateResult>;
    };

async function inspectReceipt(
  input: HostTaskChatQueueUpdateInput,
  context: ServerAuthorizedToolContext,
): Promise<ReceiptInspection> {
  let row: Awaited<ReturnType<typeof readManagedWriteReceipt>>;
  try {
    row = await readManagedWriteReceipt(context, {
      operation: TOOL_NAME,
      operationKey: input.idempotencyKey,
    });
  } catch {
    return { kind: 'return', outcome: { ok: false, error: unavailable() } };
  }
  if (row === null) return { kind: 'none' };
  if (row.argumentsHash !== canonicalArguments(input)) {
    return {
      kind: 'return',
      outcome: {
        ok: false,
        error: toolError(
          'idempotency_conflict',
          'This idempotency key was used for a different queue update.',
        ),
      },
    };
  }
  if (row.status === 'PENDING') {
    const scope = parseManagedWriteScope(row.resultJson, TOOL_NAME);
    if (
      scope === null ||
      scope.taskId !== input.taskId ||
      scope.chatId !== input.chatId
    ) {
      return { kind: 'pending', scope: null };
    }
    try {
      const authorized = await authorizeManagedWriteProject(
        context,
        scope.projectId,
      );
      return authorized.ok
        ? { kind: 'pending', scope }
        : { kind: 'return', outcome: authorized };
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
    const authorized = await authorizeManagedWriteProject(context, projectId);
    if (!authorized.ok) return { kind: 'return', outcome: authorized };
  } catch {
    return { kind: 'return', outcome: { ok: false, error: unavailable() } };
  }
  return { kind: 'return', outcome: saved };
}

async function authorizeStoredResult(
  result: unknown,
  context: ServerAuthorizedToolContext,
): Promise<ToolServiceOutcome<HostTaskChatQueueUpdateResult>> {
  const saved = storedResult(result);
  if (!saved.ok) return saved;
  const projectId = saved.output.receipt.projectId;
  if (projectId === null) return { ok: false, error: unavailable() };
  try {
    const authorized = await authorizeManagedWriteProject(context, projectId);
    return authorized.ok ? saved : authorized;
  } catch {
    return { ok: false, error: unavailable() };
  }
}

function queueOutput(
  context: ServerAuthorizedToolContext,
  input: HostTaskChatQueueUpdateInput,
  target: ResolvedChat,
  turn: {
    readonly turnId: string;
    readonly userMessageId: string;
  },
  outcome: HostTaskChatQueueUpdateResult['outcome'],
  receiptStatus: 'accepted' | 'completed' = 'accepted',
): HostTaskChatQueueUpdateResult {
  const messageId = derivedCloudId('message', input.chatId, turn.userMessageId);
  const turnId = derivedCloudId('turn', input.chatId, turn.turnId);
  const receiptDelivery =
    outcome === 'queued'
      ? 'queued'
      : outcome === 'interrupting'
        ? 'interrupting'
        : undefined;
  return {
    host: 'linux-managed',
    outcome,
    ...(outcome === 'queued'
      ? { steerRefusal: managedSteeringUnavailable }
      : {}),
    receipt: managedWriteReceipt(context, {
      operation: TOOL_NAME,
      operationKey: input.idempotencyKey,
      projectId: target.workspace.externalId,
      taskId: input.taskId,
      chatId: input.chatId,
      messageId,
      turnId,
      queuedMessageId: input.queuedMessageId,
      status: receiptStatus,
      ...(receiptDelivery === undefined ? {} : { delivery: receiptDelivery }),
    }),
  };
}

function isDefiniteNoEffect(error: unknown): boolean {
  return (
    error instanceof CoreApiError && error.status >= 400 && error.status < 500
  );
}

async function abandon(
  context: ServerAuthorizedToolContext,
  operationKey: string,
  claimToken: string,
): Promise<void> {
  await abandonCloudWriteReceipt(context, {
    toolName: TOOL_NAME,
    operationKey,
    claimToken,
  }).catch(() => undefined);
}

async function releaseHold(
  target: ResolvedChat,
  turnId: string,
  holdId: string,
): Promise<void> {
  await holdOwnedConversationTurn(target.chat, turnId, {
    operation: 'release',
    holdId,
  }).catch(() => undefined);
}

async function resolveTarget(
  input: HostTaskChatQueueUpdateInput,
  context: ServerAuthorizedToolContext,
): Promise<Awaited<ReturnType<typeof resolveCloudTaskChat>>> {
  try {
    return await resolveCloudTaskChat(context, input, { mode: 'write' });
  } catch {
    return { ok: false, error: unavailable() };
  }
}

async function run(
  input: HostTaskChatQueueUpdateInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolServiceOutcome<HostTaskChatQueueUpdateResult>> {
  const inspection = await inspectReceipt(input, context);
  if (inspection.kind === 'return') return inspection.outcome;
  if (inspection.kind === 'pending' && inspection.scope === null) {
    return { ok: false, error: unavailable() };
  }
  if (input.action === 'edit' && input.text === undefined) {
    return {
      ok: false,
      error: toolError(
        'invalid_argument',
        'Text is required to edit a message.',
      ),
    };
  }

  let claimToken: string | undefined;
  let resumedClaim = false;
  let resumedCommand: ManagedQueueCommandEnvelope | null = null;
  let resumedEditHold: ManagedQueueEditHold | null = null;
  let resumedCommandPending: ManagedQueueCommandPending | null = null;
  try {
    const claim = await claimCloudWriteReceipt(context, {
      toolName: TOOL_NAME,
      operationKey: input.idempotencyKey,
      argumentsHash: canonicalArguments(input),
    });
    if (claim.kind === 'conflict') {
      return {
        ok: false,
        error: toolError(
          'idempotency_conflict',
          'This idempotency key was used for a different queue update.',
        ),
      };
    }
    if (claim.kind === 'replay') {
      return await authorizeStoredResult(claim.result, context);
    }
    if (claim.kind === 'in_progress') {
      const latest =
        inspection.kind === 'pending'
          ? inspection
          : await inspectReceipt(input, context);
      if (latest.kind === 'return') return latest.outcome;
      if (latest.kind !== 'pending' || latest.scope === null) {
        return { ok: false, error: unavailable() };
      }
      return {
        ok: false,
        error: toolError(
          'host_in_progress',
          'This queue update is still being processed. Retry with the same key.',
          { details: { task_id: input.taskId } },
        ),
      };
    }
    claimToken = claim.claimToken;
    resumedClaim = claim.kind === 'resume';
    const releaseClaim = async () => {
      if (claimToken === undefined) return;
      if (resumedClaim) {
        await releaseRemoteWriteClaim(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          claimToken,
        }).catch(() => undefined);
      } else {
        await abandon(context, input.idempotencyKey, claimToken);
      }
    };

    if (resumedClaim) {
      let progress: unknown | null;
      try {
        progress = await readCloudWriteReceiptProgress(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          claimToken,
        });
      } catch {
        await releaseClaim();
        return { ok: false, error: outcomeUnknown() };
      }
      const scope = parseManagedWriteScope(progress, TOOL_NAME);
      if (
        scope === null ||
        scope.taskId !== input.taskId ||
        scope.chatId !== input.chatId
      ) {
        await releaseClaim();
        return { ok: false, error: unavailable() };
      }
      const authorized = await authorizeManagedWriteProject(
        context,
        scope.projectId,
      );
      if (!authorized.ok) {
        await releaseClaim();
        return authorized;
      }
      resumedCommand = scope.queueCommand ?? null;
      resumedEditHold = scope.queueEditHold ?? null;
      resumedCommandPending = scope.queueCommandPending ?? null;
      if (input.action === 'interrupt') {
        const ceilingRefusal = creditCeilingRefusal(context);
        if (ceilingRefusal !== null) {
          await releaseClaim();
          return { ok: false, error: ceilingRefusal };
        }
      }
      if (input.action !== 'steer') {
        const expectedAction =
          input.action === 'interrupt' ? 'promote' : input.action;
        const canResumeHold =
          input.action === 'edit' &&
          resumedCommand === null &&
          resumedEditHold !== null &&
          resumedEditHold.turnId === input.queuedMessageId;
        const canResumePendingCommand =
          resumedCommand === null &&
          resumedCommandPending !== null &&
          resumedCommandPending.action === expectedAction &&
          resumedCommandPending.turnId === input.queuedMessageId;
        const canResumeCommand =
          resumedCommand !== null &&
          resumedCommand.action === expectedAction &&
          resumedCommand.turnId === input.queuedMessageId;
        if (!canResumeHold && !canResumePendingCommand && !canResumeCommand) {
          await releaseClaim();
          return { ok: false, error: outcomeUnknown() };
        }
      }
    }
    const targetResult = await resolveTarget(input, context);
    if (!targetResult.ok) {
      await releaseClaim();
      return resumedClaim
        ? { ok: false, error: outcomeUnknown() }
        : targetResult;
    }
    const target = targetResult;

    let snapshot: Awaited<
      ReturnType<typeof loadManagedConversationSnapshot>
    > | null = null;
    if (
      !resumedClaim ||
      input.action === 'steer' ||
      resumedCommandPending !== null
    ) {
      try {
        snapshot = await loadManagedConversationSnapshot(target.chat);
      } catch (error) {
        await releaseClaim();
        if (resumedClaim) return { ok: false, error: outcomeUnknown() };
        return { ok: false, error: commandError(error) };
      }
    }
    let queuedTurn =
      resumedCommand === null
        ? resumedEditHold !== null
          ? {
              turnId: resumedEditHold.turnId,
              userMessageId: resumedEditHold.userMessageId,
            }
          : resumedCommandPending !== null
            ? {
                turnId: resumedCommandPending.turnId,
                userMessageId: resumedCommandPending.userMessageId,
              }
            : snapshot === null
              ? null
              : queuedTurnInSnapshot(snapshot, input.queuedMessageId)
        : {
            turnId: resumedCommand.turnId,
            userMessageId: resumedCommand.userMessageId,
          };
    if (queuedTurn === null) {
      if (input.action === 'steer') {
        await abandon(context, input.idempotencyKey, claimToken);
        return {
          ok: false,
          error: toolError('not_found', QUEUED_MESSAGE_NOT_FOUND),
        };
      }
      if (claim.kind === 'resume') {
        await releaseClaim();
        return { ok: false, error: outcomeUnknown() };
      }
      await releaseClaim();
      return {
        ok: false,
        error: toolError('not_found', QUEUED_MESSAGE_NOT_FOUND),
      };
    }

    if (resumedCommandPending !== null) {
      const currentQueuedTurn =
        snapshot === null
          ? null
          : queuedTurnInSnapshot(snapshot, input.queuedMessageId);
      if (currentQueuedTurn === null) {
        await abandon(context, input.idempotencyKey, claimToken);
        return {
          ok: false,
          error: toolError('not_found', QUEUED_MESSAGE_NOT_FOUND),
        };
      }
      if (currentQueuedTurn.userMessageId !== queuedTurn.userMessageId) {
        await abandon(context, input.idempotencyKey, claimToken);
        return {
          ok: false,
          error: toolError(
            'failed_precondition',
            'The queued message changed before the update could be applied.',
          ),
        };
      }
      queuedTurn = currentQueuedTurn;
    }

    if (!resumedClaim) {
      try {
        const usesEditHold =
          input.action === 'edit' &&
          snapshot?.capabilities?.queuedEditHold === true;
        const progress = {
          operation: TOOL_NAME,
          projectId: target.workspace.externalId,
          taskId: input.taskId,
          chatId: input.chatId,
        };
        await writeCloudWriteReceiptProgress(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          claimToken,
          progress:
            input.action === 'steer'
              ? progress
              : usesEditHold
                ? {
                    ...progress,
                    queueEditHold: {
                      clientKey: deterministicCloudWriteId(context, {
                        toolName: TOOL_NAME,
                        operationKey: input.idempotencyKey,
                        purpose: `edit-hold:${input.queuedMessageId}`,
                      }),
                      turnId: queuedTurn.turnId,
                      userMessageId: queuedTurn.userMessageId,
                    },
                  }
                : {
                    ...progress,
                    queueCommandPending: {
                      action:
                        input.action === 'interrupt' ? 'promote' : input.action,
                      turnId: queuedTurn.turnId,
                      userMessageId: queuedTurn.userMessageId,
                    },
                  },
        });
      } catch {
        await releaseClaim();
        return { ok: false, error: unavailable() };
      }
    }

    if (input.action === 'steer') {
      const output = queueOutput(
        context,
        input,
        target,
        queuedTurn,
        'queued',
        'completed',
      );
      try {
        const saved = await completeCloudWriteReceipt(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          claimToken,
          result: output,
        });
        return storedResult(saved);
      } catch {
        return storedResult(output);
      }
    }

    let holdId: string | undefined = resumedCommand?.holdId;
    let editHold = resumedEditHold;
    const shouldAcquireEditHold =
      input.action === 'edit' &&
      resumedCommand === null &&
      (editHold !== null ||
        (!resumedClaim && snapshot?.capabilities?.queuedEditHold === true));
    if (shouldAcquireEditHold && queuedTurn !== null) {
      const marker: ManagedQueueEditHold = editHold ?? {
        clientKey: deterministicCloudWriteId(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          purpose: `edit-hold:${input.queuedMessageId}`,
        }),
        turnId: queuedTurn.turnId,
        userMessageId: queuedTurn.userMessageId,
      };
      editHold = marker;

      let hold: Awaited<ReturnType<typeof holdOwnedConversationTurn>>;
      try {
        hold = await holdOwnedConversationTurn(target.chat, marker.turnId, {
          operation: 'acquire',
          clientKey: marker.clientKey,
        });
        if (!('holdId' in hold)) {
          await releaseRemoteWriteClaim(context, {
            toolName: TOOL_NAME,
            operationKey: input.idempotencyKey,
            claimToken,
          }).catch(() => undefined);
          return { ok: false, error: outcomeUnknown() };
        }
        holdId = hold.holdId;
      } catch (error) {
        if (isDefiniteNoEffect(error)) {
          await abandon(context, input.idempotencyKey, claimToken);
          return { ok: false, error: commandError(error) };
        }
        await releaseRemoteWriteClaim(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          claimToken,
        }).catch(() => undefined);
        return { ok: false, error: outcomeUnknown() };
      }

      editHold = { ...marker, holdId };
      try {
        await writeCloudWriteReceiptProgress(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          claimToken,
          progress: {
            operation: TOOL_NAME,
            projectId: target.workspace.externalId,
            taskId: input.taskId,
            chatId: input.chatId,
            queueEditHold: editHold,
          },
        });
      } catch {
        await releaseRemoteWriteClaim(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          claimToken,
        }).catch(() => undefined);
        return { ok: false, error: outcomeUnknown() };
      }

      try {
        snapshot = await loadManagedConversationSnapshot(target.chat);
      } catch {
        await releaseHold(target, marker.turnId, holdId);
        await releaseRemoteWriteClaim(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          claimToken,
        }).catch(() => undefined);
        return { ok: false, error: outcomeUnknown() };
      }
      const currentQueuedTurn = queuedTurnInSnapshot(
        snapshot,
        input.queuedMessageId,
      );
      if (
        currentQueuedTurn === null ||
        currentQueuedTurn.turnId !== marker.turnId ||
        currentQueuedTurn.userMessageId !== marker.userMessageId
      ) {
        await releaseHold(target, marker.turnId, holdId);
        await abandon(context, input.idempotencyKey, claimToken);
        return {
          ok: false,
          error: toolError(
            'failed_precondition',
            'The queued message changed before the update could be applied.',
          ),
        };
      }
      queuedTurn = currentQueuedTurn;
    }

    let sourceKey: string | null = resumedCommand?.sourceKey ?? null;
    if (resumedCommand === null && input.action === 'interrupt') {
      if (snapshot === null) {
        await releaseClaim();
        return { ok: false, error: unavailable() };
      }
      try {
        sourceKey = await activeConversationSourceKey(target.chat, snapshot);
      } catch {
        sourceKey = null;
      }
      const liveRunningTurn = snapshot.turns.some(
        (turn) =>
          turn.status === 'RUNNING' && turn.historySegment === undefined,
      );
      if (liveRunningTurn && sourceKey === null) {
        await releaseClaim();
        return {
          ok: false,
          error: toolError(
            'failed_precondition',
            'The active turn could not be verified before promoting the queued message.',
          ),
        };
      }
      const ceilingRefusal = creditCeilingRefusal(context);
      if (ceilingRefusal !== null) {
        if (claim.kind === 'new') {
          await releaseClaim();
        } else {
          await releaseRemoteWriteClaim(context, {
            toolName: TOOL_NAME,
            operationKey: input.idempotencyKey,
            claimToken,
          }).catch(() => undefined);
        }
        return { ok: false, error: ceilingRefusal };
      }
    }

    const action = input.action === 'interrupt' ? 'promote' : input.action;
    let command = resumedCommand;
    if (command === null) {
      if (snapshot === null) {
        if (holdId !== undefined) {
          await releaseHold(target, queuedTurn.turnId, holdId);
        }
        await releaseClaim();
        return { ok: false, error: unavailable() };
      }
      command = {
        action,
        turnId: queuedTurn.turnId,
        userMessageId: queuedTurn.userMessageId,
        commandId: managedQueueCommandId(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          action,
          stateVersion: snapshot.stateVersion,
          ...(sourceKey === null ? {} : { sourceKey }),
        }),
        expectedStateVersion: snapshot.stateVersion,
        ...(sourceKey === null ? {} : { sourceKey }),
        ...(holdId === undefined ? {} : { holdId }),
      };
      try {
        // The canonical argument hash binds edit text; keep receipt progress
        // to the bounded replay envelope.
        await writeCloudWriteReceiptProgress(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          claimToken,
          progress: {
            operation: TOOL_NAME,
            projectId: target.workspace.externalId,
            taskId: input.taskId,
            chatId: input.chatId,
            queueCommand: command,
          },
        });
      } catch {
        if (holdId !== undefined) {
          await releaseHold(target, queuedTurn.turnId, holdId);
        }
        await releaseRemoteWriteClaim(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          claimToken,
        }).catch(() => undefined);
        return { ok: false, error: unavailable() };
      }
    }
    let commandStarted = false;
    try {
      commandStarted = true;
      await commandOwnedConversationTurn(
        target.chat,
        command.turnId,
        command.action,
        {
          commandId: command.commandId,
          expectedStateVersion: command.expectedStateVersion,
          ...(input.action === 'edit' ? { content: input.text } : {}),
          ...(command.holdId === undefined ? {} : { holdId: command.holdId }),
          ...(command.sourceKey === undefined
            ? {}
            : { interruptTurnId: command.sourceKey }),
        },
      );
    } catch (error) {
      if (isDefiniteNoEffect(error)) {
        if (command.holdId !== undefined) {
          await releaseHold(target, command.turnId, command.holdId);
        }
        await releaseClaim();
        return { ok: false, error: commandError(error) };
      }
      if (!commandStarted) {
        if (holdId !== undefined) {
          await releaseHold(target, queuedTurn.turnId, holdId);
        }
        await releaseClaim();
        return { ok: false, error: unavailable() };
      }
      return { ok: false, error: outcomeUnknown() };
    }

    if (holdId !== undefined) {
      await releaseHold(target, command.turnId, holdId);
    }

    const outcome =
      input.action === 'interrupt'
        ? 'interrupting'
        : input.action === 'cancel'
          ? 'cancelled'
          : 'edited';
    const output = queueOutput(context, input, target, queuedTurn, outcome);
    try {
      const saved = await completeCloudWriteReceipt(context, {
        toolName: TOOL_NAME,
        operationKey: input.idempotencyKey,
        claimToken,
        result: output,
      });
      return storedResult(saved);
    } catch {
      return storedResult(output);
    }
  } catch {
    if (claimToken !== undefined) {
      if (resumedClaim) {
        await releaseRemoteWriteClaim(context, {
          toolName: TOOL_NAME,
          operationKey: input.idempotencyKey,
          claimToken,
        }).catch(() => undefined);
      } else {
        await abandon(context, input.idempotencyKey, claimToken);
      }
    }
    return { ok: false, error: unavailable() };
  }
}

export const managedTaskChatQueueUpdateRoute: ManagedHostRoute<
  HostTaskChatQueueUpdateInput,
  HostTaskChatQueueUpdateResult
> = {
  managed: run,
  managedPrepare: async (input, context) => {
    const inspection = await inspectReceipt(input, context);
    if (inspection.kind === 'return') {
      return inspection.outcome.ok
        ? {
            ok: true,
            resolvedTargets: [
              { resourceKind: 'task_chat', displayName: 'Chat' },
              { resourceKind: 'task_turn', displayName: 'the queued message' },
            ],
          }
        : { ok: false, error: inspection.outcome.error };
    }
    if (inspection.kind === 'pending') {
      return inspection.scope === null
        ? { ok: false, error: unavailable() }
        : {
            ok: true,
            resolvedTargets: [
              { resourceKind: 'task_chat', displayName: 'Chat' },
              { resourceKind: 'task_turn', displayName: 'the queued message' },
            ],
          };
    }
    if (input.action === 'edit' && input.text === undefined) {
      return {
        ok: false,
        error: toolError(
          'invalid_argument',
          'Text is required to edit a message.',
        ),
      };
    }
    const target = await resolveTarget(input, context);
    if (!target.ok) return target;
    return {
      ok: true,
      resolvedTargets: [
        { resourceKind: 'task_chat', displayName: 'Chat' },
        { resourceKind: 'task_turn', displayName: 'the queued message' },
      ],
    };
  },
  managedReconcile: async (input, context) => {
    const inspection = await inspectReceipt(input, context);
    if (inspection.kind === 'return') {
      return inspection.outcome.ok
        ? toolSuccessResult(inspection.outcome.output, inspection.outcome.text)
        : toolErrorResult(inspection.outcome.error);
    }
    if (inspection.kind === 'pending') {
      return inspection.scope === null ? toolErrorResult(unavailable()) : null;
    }
    try {
      const target = await resolveCloudTaskChat(context, input, {
        mode: 'write',
        includeArchived: true,
      });
      if (!target.ok) return toolErrorResult(target.error);
      const row = await (context.db ?? prisma).agentCloudWriteReceipt.findFirst(
        {
          where: {
            agentConnectionId: context.connection.id,
            toolName: TOOL_NAME,
            operationKey: input.idempotencyKey,
          },
          select: { argumentsHash: true, status: true, resultJson: true },
        },
      );
      if (row === null) return null;
      if (row.argumentsHash !== canonicalArguments(input)) {
        return toolErrorResult(
          toolError(
            'idempotency_conflict',
            'This idempotency key was used for a different queue update.',
          ),
        );
      }
      if (row.status !== 'COMPLETED') return null;
      const saved = storedResult(row.resultJson);
      return saved.ok
        ? toolSuccessResult(saved.output, saved.text)
        : toolErrorResult(saved.error);
    } catch {
      return toolErrorResult(unavailable());
    }
  },
};
