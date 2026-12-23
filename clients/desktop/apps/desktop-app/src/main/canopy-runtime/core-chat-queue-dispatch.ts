import type {
  CanopyCallerDescriptor,
  CanopyInstructionParams,
} from '@canopy/protocol/canopy-core';
import {
  CoreChatCommandReceiptSchema,
  CoreChatQueueEntryCancelParamsSchema,
  CoreChatQueueEntryForceParamsSchema,
  CoreChatQueueEntryUpdateParamsSchema,
} from '@canopy/protocol/canopy-core';
import type {
  ChatCommandExecutionOptions,
  ChatCommandRequest,
  ChatCommandResult,
  ChatStateCommandPort,
} from '@canopy/desktop-shared/types';
import {
  CanopyOperationError,
  canopyCapabilityUnavailableError,
  canopyInvalidArgumentError,
} from '@canopy/core-runtime/runtime/errors';
import { assertNewChatIdsWithinCap } from '../lib/new-id-cap';
import type { DesktopCanopyDispatcher } from './desktop-runtime';
import { withChatCommandAdmission } from './core-chat-command-adapter';
import { withLegacyChatMessageCommand } from './core-chat-message-command-adapter';

/**
 * Dedicated per-operation queue command dispatchers for `chat:queue-edit`,
 * `chat:queue-cancel`, `chat:queue-force`, and `chat:queue-set-edit-lock`
 * (CAN-9908). Each shares scope admission and legacy command capture with
 * `dispatchTrustedChatCommand`, while calling only its own canonical
 * `core.chat.queue.entry.*` instruction.
 */

export interface DispatchChatQueueCommandOptions {
  readonly port: ChatStateCommandPort;
  readonly dispatcher: DesktopCanopyDispatcher;
  readonly caller: CanopyCallerDescriptor;
  readonly executionOptions?: ChatCommandExecutionOptions;
}

function queueBaseParams(request: ChatCommandRequest): {
  scope: { workspaceId: string; worktreeId: string };
  commandId: string;
  _meta: { idempotencyKey: string };
  expectedRevision?: number;
} {
  return {
    scope: {
      workspaceId: request.projectId,
      worktreeId: request.worktreeId,
    },
    commandId: request.commandId,
    _meta: { idempotencyKey: request.commandId },
    ...(request.expectedRevision === undefined
      ? {}
      : { expectedRevision: request.expectedRevision }),
  };
}

function buildQueueUpdateParams(
  request: ChatCommandRequest,
): CanopyInstructionParams<'core.chat.queue.entry.update'> {
  const { command } = request;
  if (command.type === 'chat.edit_queued_message') {
    return CoreChatQueueEntryUpdateParamsSchema.parse({
      ...queueBaseParams(request),
      chatId: command.chatId,
      entryId: command.queuedMessageId,
      ...(command.queuedMessageRevision !== undefined
        ? { entryRevision: command.queuedMessageRevision }
        : {}),
      mutation: {
        kind: 'edit',
        text: command.text,
        ...(command.inputMode ? { inputMode: command.inputMode } : {}),
      },
    });
  }
  if (command.type === 'chat.set_queued_message_edit_lock') {
    return CoreChatQueueEntryUpdateParamsSchema.parse({
      ...queueBaseParams(request),
      chatId: command.chatId,
      entryId: command.queuedMessageId,
      ...(command.queuedMessageRevision !== undefined
        ? { entryRevision: command.queuedMessageRevision }
        : {}),
      mutation: {
        kind: 'lock',
        locked: command.locked,
        ...(command.acquisitionId !== undefined
          ? { acquisitionId: command.acquisitionId }
          : {}),
      },
    });
  }
  throw canopyInvalidArgumentError(
    `Expected a chat queue update command, got ${command.type}.`,
  );
}

function buildQueueCancelParams(
  request: ChatCommandRequest,
): CanopyInstructionParams<'core.chat.queue.entry.cancel'> {
  const { command } = request;
  if (command.type !== 'chat.cancel_queued_message') {
    throw canopyInvalidArgumentError(
      `Expected chat.cancel_queued_message, got ${command.type}.`,
    );
  }
  return CoreChatQueueEntryCancelParamsSchema.parse({
    ...queueBaseParams(request),
    chatId: command.chatId,
    entryId: command.queuedMessageId,
    ...(command.queuedMessageRevision !== undefined
      ? { entryRevision: command.queuedMessageRevision }
      : {}),
  });
}

function buildQueueForceParams(
  request: ChatCommandRequest,
): CanopyInstructionParams<'core.chat.queue.entry.force'> {
  const { command } = request;
  if (command.type !== 'chat.force_queued_message') {
    throw canopyInvalidArgumentError(
      `Expected chat.force_queued_message, got ${command.type}.`,
    );
  }
  return CoreChatQueueEntryForceParamsSchema.parse({
    ...queueBaseParams(request),
    chatId: command.chatId,
    entryId: command.queuedMessageId,
    ...(command.queuedMessageRevision !== undefined
      ? { entryRevision: command.queuedMessageRevision }
      : {}),
  });
}

async function runAdmittedQueueInstruction(
  request: ChatCommandRequest,
  options: DispatchChatQueueCommandOptions,
  invoke: () => Promise<unknown>,
): Promise<ChatCommandResult> {
  return withChatCommandAdmission(
    request.projectId,
    request.worktreeId,
    async (releaseAdmission) => {
      assertNewChatIdsWithinCap(request.command);
      const daemonOnly =
        options.dispatcher.daemonChatStatePort === options.port;
      if (
        daemonOnly &&
        (request.origin === 'portal' || options.executionOptions !== undefined)
      ) {
        throw canopyCapabilityUnavailableError();
      }
      if (options.dispatcher.isShuttingDown()) {
        if (daemonOnly) throw canopyCapabilityUnavailableError();
        const fallback = options.executionOptions
          ? options.port.command(request, options.executionOptions)
          : options.port.command(request);
        releaseAdmission();
        return fallback;
      }
      try {
        const result = await withLegacyChatMessageCommand(
          request,
          invoke,
          releaseAdmission,
          options.executionOptions,
        );
        return CoreChatCommandReceiptSchema.parse(result);
      } catch (error) {
        if (
          error instanceof CanopyOperationError &&
          error.runtimeCause instanceof Error
        ) {
          throw error.runtimeCause;
        }
        throw error;
      }
    },
  );
}

/** Dispatches `chat.edit_queued_message` or `chat.set_queued_message_edit_lock` through `core.chat.queue.entry.update`. */
export function dispatchTrustedChatQueueUpdate(
  request: ChatCommandRequest,
  options: DispatchChatQueueCommandOptions,
): Promise<ChatCommandResult> {
  return runAdmittedQueueInstruction(request, options, () =>
    options.dispatcher.instruction(
      'core.chat.queue.entry.update',
      buildQueueUpdateParams(request),
      {
        caller: options.caller,
        metadata: { idempotencyKey: request.commandId },
      },
    ),
  );
}

/** Dispatches `chat.cancel_queued_message` through `core.chat.queue.entry.cancel`. */
export function dispatchTrustedChatQueueCancel(
  request: ChatCommandRequest,
  options: DispatchChatQueueCommandOptions,
): Promise<ChatCommandResult> {
  return runAdmittedQueueInstruction(request, options, () =>
    options.dispatcher.instruction(
      'core.chat.queue.entry.cancel',
      buildQueueCancelParams(request),
      {
        caller: options.caller,
        metadata: { idempotencyKey: request.commandId },
      },
    ),
  );
}

/** Dispatches `chat.force_queued_message` through `core.chat.queue.entry.force`. */
export function dispatchTrustedChatQueueForce(
  request: ChatCommandRequest,
  options: DispatchChatQueueCommandOptions,
): Promise<ChatCommandResult> {
  return runAdmittedQueueInstruction(request, options, () =>
    options.dispatcher.instruction(
      'core.chat.queue.entry.force',
      buildQueueForceParams(request),
      {
        caller: options.caller,
        metadata: { idempotencyKey: request.commandId },
      },
    ),
  );
}
