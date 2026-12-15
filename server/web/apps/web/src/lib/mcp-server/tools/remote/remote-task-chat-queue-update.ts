import { taskChatQueueUpdateResultSchema } from '@canopy/protocol/portable-tasks';
import { cloudWriteArgumentsHash } from '../../cloud-write-receipts';
import { safeDisplayName } from '../../display-name';
import type { ConnectedHostRoute } from '../../host-tool';
import type {
  HostTaskChatQueueUpdateInput,
  HostTaskChatQueueUpdateResult,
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
  connectedChatOrganizationReconcile,
  connectedChatRefusal,
  connectedChatWriteInProgressError,
  connectedChatWriteReceiptId,
  connectedChatWriteStep,
  connectedChatWriteUnknownError,
  connectedQueueRowById,
  connectedQueueRowIsBeingEdited,
  isRecord,
  mintConnectedChatEntityId,
  nonEmptyString,
  reconcileConnectedChatWrite,
  refreshConnectedChatWriteTarget,
  releaseConnectedChatWriteClaim,
  resolveConnectedChatEntityLocalId,
  resolveConnectedChatWriteTarget,
} from './chat-write-support';
import type {
  ConnectedChatWriteTarget,
  ConnectedWriteStep,
} from './chat-write-support';
import type { DirectQueueStepResponse } from './direct-writes';
import { remoteNotFound } from './projection';
import { connectedReceipt } from './connected-receipt';
import { authorizeConnectedChatCollection } from './collection-authorization';

/**
 * `task_chat_queue_update` on a computer connected directly for agents
 * (CAN-7445). A live read of the chat's queue checks the entry before any
 * step: a missing entry is `not_found`, any action on an entry the person is
 * editing is `failed_precondition`, and so is an edit of an entry carrying
 * attachments (a hosted edit replaces the whole queued message, so it would
 * drop them).
 *
 * Steer reads its typed `chat:command` reply. Cancel, edit and interrupt are
 * confirmed by the step's own live re-read of the queue (`direct-writes.ts`),
 * which the receipt saves, so a retry replays the first outcome:
 *
 * - cancel or interrupt, entry gone: `cancelled` or `interrupting`;
 * - edit, entry queued with the requested text: `edited`;
 * - an edit the computer refused because it would run with that computer's
 *   own trust: `remote_edit_refused`, final (CAN-8717);
 * - otherwise `failed_precondition`; a failed re-read is
 *   `host_outcome_unknown`.
 *
 * A message the computer sent on its own between the pre-read and the step
 * also reads as gone, so it reports `cancelled` or `interrupting`; the re-read
 * cannot tell the two apart.
 */
const OPERATION = 'task_chat_queue_update';
const SUCCESS_TEXT: Record<HostTaskChatQueueUpdateResult['outcome'], string> = {
  steered: 'Moved the queued message into the running turn.',
  interrupting:
    'Sent the queued message now, interrupting the running turn. If the computer had just sent it on its own, it reads the same way.',
  cancelled:
    'Removed the queued message. If the computer had just sent it on its own, it also reads as removed.',
  edited: 'Updated the queued message text.',
  queued: 'The queued message stays queued; it could not be steered.',
};

function canonicalArguments(
  input: HostTaskChatQueueUpdateInput,
  remote: ResolvedRemote,
) {
  return {
    remoteId: remote.remoteId,
    taskId: input.taskId,
    chatId: input.chatId,
    queuedMessageId: input.queuedMessageId,
    action: input.action,
    text: input.text ?? null,
  };
}

/**
 * A known refusal of the queued entry, checked from the live read before any
 * step. Every action refuses an entry the person is editing: the desktop's
 * cancel and force don't check its edit lock, so an interrupt or cancel would
 * discard their draft. The desktop clears a queued message's attachments and
 * file references when a hosted edit omits them, so an edit also refuses an
 * entry that has any. The read and the step are not atomic, so a change the
 * person makes between them is not caught (an accepted limitation in the
 * CAN-7445 inventory).
 */
function entryRefusal(
  input: HostTaskChatQueueUpdateInput,
  queued: {
    row: Record<string, unknown> | null;
    loaded: ConnectedChatWriteTarget['loaded'];
  },
): ReturnType<typeof toolError> | null {
  if (queued.row === null) return null;
  if (connectedQueueRowIsBeingEdited(queued.loaded, queued.row)) {
    return toolError(
      'failed_precondition',
      'The queued message is already being edited.',
    );
  }
  if (input.action === 'edit' && queued.row.hasAttachments === true) {
    return toolError(
      'failed_precondition',
      'This queued message has attachments, which an edit from an agent would remove. Cancel it and send a new message instead.',
    );
  }
  return null;
}

function isQueueStepResponse(value: unknown): value is DirectQueueStepResponse {
  return (
    isRecord(value) &&
    typeof value.ok === 'boolean' &&
    (value.entry === 'gone' ||
      value.entry === 'edited' ||
      value.entry === 'queued' ||
      value.entry === 'unknown') &&
    (value.refusal === undefined || value.refusal === 'remote_edit_refused')
  );
}

/** A step the computer settled without applying it. */
function refusedStepError(
  step: Extract<ConnectedWriteStep, { kind: 'failed' | 'undelivered' }>,
): ReturnType<typeof toolError> {
  if (step.kind === 'failed' && isQueueStepResponse(step.response)) {
    // Final: the computer refuses this edit from any other computer.
    if (!step.response.ok && step.response.refusal === 'remote_edit_refused')
      return toolError(
        'remote_edit_refused',
        "This message can't be edited from another computer. Edit it on that computer.",
      );
    return toolError(
      'failed_precondition',
      step.response.entry === 'gone'
        ? // The refusal may have come after the row left the queue (a refused
          // Run now), so never claim it was gone before (CAN-8699).
          "The computer didn't make the change, and the message is no longer queued. It may not have been sent; read the chat before trying again."
        : step.response.entry === 'unknown'
          ? "The computer refused the change, and the queued message's current state couldn't be checked. Read the chat before trying again."
          : 'The computer left the queued message unchanged. It may have been busy; try again with a new idempotency key.',
    );
  }
  // An older computer refuses a channel it doesn't know with
  // `remote_channel_unavailable`: delivered, with no reply.
  if (step.kind === 'failed' && step.delivered && step.response === null) {
    return toolError(
      'host_unsupported',
      'This computer needs an app update before agents can do this.',
    );
  }
  return toolError(
    'failed_precondition',
    'The host could not update the queued chat message.',
  );
}

function outputFor(
  input: HostTaskChatQueueUpdateInput,
  context: ServerAuthorizedToolContext,
  target: ConnectedChatWriteTarget,
  operationKey: string,
  outcome: HostTaskChatQueueUpdateResult['outcome'],
  queuedMessageId: string,
  steerRefusal?: { code: string; summary: string },
): HostTaskChatQueueUpdateResult {
  const receiptDelivery =
    outcome === 'steered' || outcome === 'interrupting' || outcome === 'queued'
      ? outcome
      : undefined;
  return taskChatQueueUpdateResultSchema.parse({
    host: input.host,
    outcome,
    ...(steerRefusal === undefined ? {} : { steerRefusal }),
    receipt: connectedReceipt(context, {
      operation: OPERATION,
      operationKey,
      receiptId: connectedChatWriteReceiptId(context, OPERATION, operationKey),
      projectId: target.loaded.task.projectId,
      taskId: input.taskId,
      chatId: input.chatId,
      queuedMessageId,
      ...(receiptDelivery === undefined ? {} : { delivery: receiptDelivery }),
    }),
  });
}

function storedResult(value: unknown): HostTaskChatQueueUpdateResult | null {
  const parsed = taskChatQueueUpdateResultSchema.safeParse(value);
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
    {
      resourceKind: 'remote_queued_message',
      displayName: 'the selected queued message',
    },
  ];
}

async function resolveQueuedMessage(
  input: HostTaskChatQueueUpdateInput,
  context: ServerAuthorizedToolContext,
  target: ConnectedChatWriteTarget,
  deadline: Date,
  allowMissingRow = false,
) {
  const refreshed = await refreshConnectedChatWriteTarget(
    context,
    target,
    input.chatId,
    deadline,
  );
  if (!refreshed.ok) return { ok: false as const, error: refreshed.error };
  const localId = await resolveConnectedChatEntityLocalId(
    context,
    target.remote,
    refreshed.value,
    'MESSAGE',
    input.queuedMessageId,
  );
  if (localId === null) {
    return { ok: false as const, error: remoteNotFound().error };
  }
  const row = connectedQueueRowById(refreshed.value, localId);
  if (row === null && !allowMissingRow) {
    return { ok: false as const, error: remoteNotFound().error };
  }
  return {
    ok: true as const,
    localId,
    row,
    loaded: refreshed.value,
  };
}

async function failBeforeStep(
  context: ServerAuthorizedToolContext,
  operationKey: string,
  claimToken: string,
  resumed: boolean,
  error: ReturnType<typeof toolError>,
) {
  if (resumed) {
    // The saved step may already have been delivered; keep it available to retry.
    return releasePending(
      context,
      operationKey,
      claimToken,
      connectedChatWriteUnknownError(context, OPERATION, operationKey),
    );
  }
  const released = await abandon(context, operationKey, claimToken);
  return {
    ok: false as const,
    error: released
      ? error
      : connectedChatWriteUnknownError(context, OPERATION, operationKey),
  };
}

async function prepare(
  input: HostTaskChatQueueUpdateInput,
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
          'The saved queued-message receipt could not be read.',
        ),
      };
    }
    return {
      ok: true,
      resolvedTargets: [
        { resourceKind: 'remote_task', displayName: 'Task' },
        { resourceKind: 'remote_task_chat', displayName: 'Chat' },
        {
          resourceKind: 'remote_queued_message',
          displayName: 'the selected queued message',
        },
      ],
    };
  }
  const resolved = await resolveConnectedChatWriteTarget(
    context,
    remote,
    input,
  );
  if (!resolved.ok) return resolved;
  if (input.action === 'edit' && input.text === undefined) {
    return {
      ok: false,
      error: toolError(
        'invalid_argument',
        'Editing a queued message requires text.',
      ),
    };
  }
  const queued = await resolveQueuedMessage(
    input,
    context,
    resolved.target,
    new Date(Date.now() + 25_000),
  );
  if (!queued.ok) return queued;
  const refusal = entryRefusal(input, queued);
  if (refusal !== null) return { ok: false, error: refusal };
  return {
    ok: true,
    resolvedTargets: confirmationTargets(resolved.target),
  };
}

async function reconcile(
  input: HostTaskChatQueueUpdateInput,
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
          'The saved queued-message receipt could not be read.',
        ),
      )
    : toolSuccessResult(output, SUCCESS_TEXT[output.outcome]);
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
  input: HostTaskChatQueueUpdateInput,
  context: ServerAuthorizedToolContext,
  target: ConnectedChatWriteTarget,
  operationKey: string,
  claimToken: string,
  outcome: HostTaskChatQueueUpdateResult['outcome'],
  queuedMessageId: string,
  steerRefusal?: { code: string; summary: string },
): Promise<
  | { ok: true; output: HostTaskChatQueueUpdateResult; text: string }
  | { ok: false; error: ReturnType<typeof toolError> }
> {
  const output = outputFor(
    input,
    context,
    target,
    operationKey,
    outcome,
    queuedMessageId,
    steerRefusal,
  );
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
      : { ok: true, output: stored, text: SUCCESS_TEXT[stored.outcome] };
  } catch {
    return {
      ok: false,
      error: connectedChatWriteUnknownError(context, OPERATION, operationKey),
    };
  }
}

async function run(
  input: HostTaskChatQueueUpdateInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<
  | { ok: true; output: HostTaskChatQueueUpdateResult; text: string }
  | { ok: false; error: ReturnType<typeof toolError> }
> {
  const operationKey = input.idempotencyKey;
  const deadline = new Date(Date.now() + 25_000);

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
        : { ok: true, output, text: SUCCESS_TEXT[output.outcome] };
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
    const resumed = claim.kind === 'resume';
    const resolved = await resolveConnectedChatWriteTarget(
      context,
      remote,
      input,
    );
    if (!resolved.ok) {
      return await failBeforeStep(
        context,
        operationKey,
        claimToken,
        resumed,
        resolved.error,
      );
    }
    if (input.action === 'edit' && input.text === undefined) {
      return await failBeforeStep(
        context,
        operationKey,
        claimToken,
        resumed,
        toolError(
          'invalid_argument',
          'Editing a queued message requires text.',
        ),
      );
    }
    const address = connectedChatAddress(resolved.target.loaded);
    if (address === null) {
      return await failBeforeStep(
        context,
        operationKey,
        claimToken,
        resumed,
        remoteNotFound().error,
      );
    }
    // A resumed step may have removed the row before its receipt was completed.
    const queued = await resolveQueuedMessage(
      input,
      context,
      resolved.target,
      deadline,
      resumed,
    );
    if (!queued.ok) {
      return await failBeforeStep(
        context,
        operationKey,
        claimToken,
        resumed,
        queued.error,
      );
    }
    const refusal = entryRefusal(input, queued);
    if (refusal !== null) {
      return await failBeforeStep(
        context,
        operationKey,
        claimToken,
        resumed,
        refusal,
      );
    }
    const queuedMessageId = await mintConnectedChatEntityId(
      context,
      resolved.target.remote,
      queued.loaded,
      'MESSAGE',
      queued.localId,
    );
    if (queuedMessageId === null) {
      return await failBeforeStep(
        context,
        operationKey,
        claimToken,
        resumed,
        remoteNotFound().error,
      );
    }
    let type:
      | 'portal.chat.queue.steer'
      | 'portal.chat.queue.force'
      | 'portal.chat.queue.cancel'
      | 'portal.chat.queue.edit';
    let outcome: HostTaskChatQueueUpdateResult['outcome'];
    let payload: Record<string, unknown> = {
      ...address.payload,
      entryId:
        queued.row === null
          ? queued.localId
          : (nonEmptyString(queued.row.id) ?? queued.localId),
    };
    switch (input.action) {
      case 'steer':
        type = 'portal.chat.queue.steer';
        outcome = 'steered';
        break;
      case 'interrupt':
        type = 'portal.chat.queue.force';
        outcome = 'interrupting';
        break;
      case 'cancel':
        type = 'portal.chat.queue.cancel';
        outcome = 'cancelled';
        break;
      case 'edit':
        type = 'portal.chat.queue.edit';
        outcome = 'edited';
        payload = { ...payload, text: input.text };
        break;
    }
    const step = await connectedChatWriteStep(context, resolved.target.remote, {
      operation: OPERATION,
      operationKey,
      claimToken,
      stepKey: 'update_queue_message',
      type,
      target: address.target,
      payload,
      deadline,
      // Never retried: a refused step replays its saved outcome.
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
    if (input.action === 'steer' && step.kind === 'failed') {
      const refusal = connectedChatRefusal(step.response);
      if (refusal !== undefined) {
        return await complete(
          input,
          context,
          resolved.target,
          operationKey,
          claimToken,
          'queued',
          queuedMessageId,
          refusal,
        );
      }
    }
    if (step.kind === 'undelivered' || step.kind === 'failed') {
      // Keep the receipt: a retry with the same key replays this outcome.
      const error = refusedStepError(step);
      return await releasePending(context, operationKey, claimToken, {
        ...error,
        receiptId: connectedChatWriteReceiptId(
          context,
          OPERATION,
          operationKey,
        ),
      });
    }
    if (
      input.action !== 'steer' &&
      (!isQueueStepResponse(step.response) || !step.response.ok)
    ) {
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
      queuedMessageId,
    );
  } catch {
    return claimToken === null
      ? {
          ok: false,
          error: toolError(
            'unavailable',
            'The queued chat message could not be updated.',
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

export const connectedTaskChatQueueUpdateRoute: ConnectedHostRoute<
  HostTaskChatQueueUpdateInput,
  HostTaskChatQueueUpdateResult
> = {
  connected: run,
  connectedPrepare: prepare,
  connectedReconcile: reconcile,
  connectedAuthorizeCollection: authorizeConnectedChatCollection,
};
