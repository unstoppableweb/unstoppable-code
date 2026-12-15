import type {
  ChatCommandEnvelope,
  ChatCommandResult,
  ChatStateCommandPort,
} from '@canopy/desktop-shared/types';
import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  canopyPermissionDeniedError,
} from '@canopy/core-runtime/runtime/errors';
import { type CanopyDispatcherInstructionHandlerMap } from '@canopy/core-runtime';
import { readErrorClassification } from '@canopy/protocol/app-errors/classification';
import { CoreChatCommandReceiptSchema } from '@canopy/protocol/canopy-core';
import { ChatCommandKeyFingerprints } from './chat-command-key-fingerprints';
import { runCapturedChatCommand } from './core-chat-command-adapter';
import { remoteBridgeOfCaller } from './desktop-ipc-caller';
import type { DesktopInstructionDefinitions } from './desktop-instruction-definitions';
import type { DesktopDomainAdapter } from './desktop-runtime';

/*
 * `core.chat.inputDelivery.action` (CAN-9077): a row action on a chat's
 * input-delivery ledger, served by the desktop dispatcher over the delivery
 * coordinator in Electron main. The coordinator is reached as the chat
 * command it already answers. Actions that resend, re-queue or re-steer
 * still reach a live provider session through main's coordinator; CAN-6995
 * S2 retires that, as chat.set_model's settings host is retired.
 */

type Handlers = Pick<
  CanopyDispatcherInstructionHandlerMap<DesktopInstructionDefinitions>,
  'core.chat.inputDelivery.action'
>;
type Params = Parameters<Handlers['core.chat.inputDelivery.action']>[0];

// The coordinator's refusals, which a direct caller gets in the catalog's terms.
const STALE_ROW =
  'The message changed. Review its current status before trying again.';
const ROW_BUSY = 'Another message action is in progress';

type Receipt = ReturnType<typeof CoreChatCommandReceiptSchema.parse>;

function receipt(result: ChatCommandResult): Receipt {
  return CoreChatCommandReceiptSchema.parse(result);
}

function envelope(params: Params): ChatCommandEnvelope {
  return {
    schemaVersion: 1,
    commandId: params.commandId,
    projectId: params.scope.workspaceId,
    worktreeId: params.scope.worktreeId,
    command: {
      type: 'chat.input_delivery_action',
      chatId: params.chatId,
      rowId: params.rowId,
      rowRevision: params.rowRevision,
      action: params.action,
      ...(params.text === undefined ? {} : { text: params.text }),
      ...(params.editToken === undefined
        ? {}
        : { editToken: params.editToken }),
    },
  };
}

/** A direct caller's action, with the coordinator's refusals as the catalog names them. */
async function directAction(
  port: ChatStateCommandPort,
  params: Params,
): Promise<Receipt> {
  try {
    return receipt(await port.command(envelope(params)));
  } catch (error) {
    if (
      !(error instanceof Error) ||
      readErrorClassification(error)?.code !== 'external.state_changed'
    )
      throw error;
    if (error.message === STALE_ROW) {
      const { revision } = await port.getState({
        projectId: params.scope.workspaceId,
        worktreeId: params.scope.worktreeId,
      });
      return receipt({
        commandId: params.commandId,
        revision,
        outcome: 'conflict',
        reason: error.message,
      });
    }
    if (error.message === ROW_BUSY)
      throw new CanopyOperationError(
        {
          kind: 'unavailable',
          message: error.message,
          retry: { kind: 'same_idempotency_key' },
        },
        error,
      );
    throw new CanopyOperationError(
      {
        kind: 'failed_precondition',
        code: 'core.chat.inputDeliveryActionUnavailable',
        message: error.message,
        retry: { kind: 'after_refresh', resource: 'core.chat.snapshot.get' },
      },
      error,
    );
  }
}

export function createCoreChatInputDeliveryAdapter(
  getPort: () => ChatStateCommandPort,
  fingerprints = new ChatCommandKeyFingerprints(),
): DesktopDomainAdapter {
  const instructions: Handlers = {
    'core.chat.inputDelivery.action': async (params, context) => {
      if (
        context.metadata.idempotencyKey !== params.commandId ||
        params._meta.idempotencyKey !== params.commandId
      )
        throw canopyInvalidArgumentError(
          'Chat command id must match the idempotency key.',
        );
      const release = fingerprints.claim(
        {
          projectId: params.scope.workspaceId,
          worktreeId: params.scope.worktreeId,
        },
        params.commandId,
        'core.chat.inputDelivery.action',
        params,
      );
      try {
        const port = getPort();
        // The legacy command, run as it was sent: a remote controller's
        // pairing check reaches the coordinator with it (CAN-8457).
        const legacy = runCapturedChatCommand(port, params);
        if (legacy) return receipt(await legacy);
        // A direct call carries no pairing check, so a remote device's
        // bridge never acts on a row through it.
        if (remoteBridgeOfCaller(context.caller) !== null)
          throw canopyPermissionDeniedError(
            'Another computer acts on a message through its chat command.',
          );
        const result = await directAction(port, params);
        if (result.outcome === 'conflict') release();
        return result;
      } catch (error) {
        release();
        throw error;
      }
    },
  };
  return { instructions };
}
