import type { AgentSendAcceptanceFacts } from '@canopy/desktop-shared/lib/chat-send-actions';
import type {
  ChatSendMessageRequest,
  PersistedCommandReceipt,
} from '@canopy/desktop-shared/types';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  CORE_INSTRUCTION_DEFINITIONS,
  CoreChatCommandReceiptSchema,
  type CanopyInstructionHandlerMap,
  type CanopyInstructionParams,
  type CanopyInstructionResult,
} from '@canopy/protocol/canopy-core';
import type {
  ChatCommand,
  ChatCommandEnvelope,
  ChatCommandExecutionOptions,
  ChatStateCommandPort,
} from '@canopy/desktop-shared/types';
import {
  CanopyOperationError,
  canopyInvalidArgumentError,
} from '@canopy/core-runtime/runtime/errors';
import { type CanopyHandlerContext } from '@canopy/core-runtime';
import type { DesktopDomainAdapter } from './desktop-runtime';
import type { ChatCommandRoute } from './core-chat-command-adapter';
import { ChatCommandKeyFingerprints } from './chat-command-key-fingerprints';

const legacyRequest = new AsyncLocalStorage<{
  request: ChatCommandEnvelope;
  executionOptions?: ChatCommandExecutionOptions;
  releaseAdmission?: () => void;
  acceptance?: AgentSendAcceptanceFacts;
}>();

export function withLegacyChatMessageCommand<Result>(
  request: ChatCommandEnvelope,
  call: () => Promise<Result>,
  releaseAdmission?: () => void,
  executionOptions?: ChatCommandExecutionOptions,
): Promise<Result> {
  return legacyRequest.run(
    { request, releaseAdmission, executionOptions },
    call,
  );
}

/** The terminal prompt command fields `core.chat.message.send` carries. */
const TERMINAL_PROMPT_WIRE_FIELDS: ReadonlySet<string> = new Set([
  'type',
  'chatId',
  'userMessageId',
  'turnTimerMessageId',
  'text',
]);

/**
 * CAN-9199 B2-A (S31b): the `chat.send_message` fields `core.chat.message.send`
 * carries; a standard send with anything else keeps main-only state.
 */
const SEND_MESSAGE_WIRE_FIELDS: ReadonlySet<string> = new Set([
  'type',
  'chatId',
  'userMessageId',
  'text',
  'sendWhileRunning',
  'steerTurnId',
  'trackedPlanImplementation',
  'planReviewApproval',
]);

const WIRE_FIELDS: Readonly<Record<string, ReadonlySet<string>>> = {
  'chat.commit_terminal_initial_prompt': TERMINAL_PROMPT_WIRE_FIELDS,
  'chat.send_message': SEND_MESSAGE_WIRE_FIELDS,
};

function isPortableChatMessage(
  request: ChatCommandEnvelope,
  options?: ChatCommandExecutionOptions,
): boolean {
  const { command } = request;
  const wire = WIRE_FIELDS[command.type];
  // Portal-origin commands keep their origin checks in process.
  return (
    request.origin !== 'portal' &&
    options === undefined &&
    wire !== undefined &&
    Object.entries(command).every(
      ([field, value]) => value === undefined || wire.has(field),
    )
  );
}

export function isPortableTerminalPrompt(
  request: ChatCommandEnvelope,
  options?: ChatCommandExecutionOptions,
): boolean {
  return (
    request.command.type === 'chat.commit_terminal_initial_prompt' &&
    isPortableChatMessage(request, options)
  );
}

/**
 * CAN-9199 S31a: what a daemon route needs from the legacy command this
 * instruction runs for, if any: whether it carries main-only state the wire
 * params drop (attachments, file references, pending system instructions,
 * input mode, watcher facts, execution options), and its admission release.
 */
export function capturedLegacyChatMessageCommand():
  | {
      readonly carriesHostState: boolean;
      readonly releaseAdmission: () => void;
    }
  | undefined {
  const context = legacyRequest.getStore();
  if (!context) return undefined;
  const carriesHostState = !isPortableChatMessage(
    context.request,
    context.executionOptions,
  );
  return {
    carriesHostState,
    releaseAdmission: () => context.releaseAdmission?.(),
  };
}

/**
 * CAN-9909 SO-1: `agentSend` named by a `core.chat.message.send` caller.
 * Electron main forwards a routed send on its own proven peer, which holds
 * `core.chat.agentSend`, so a caller's facts are refused here, never relayed.
 */
/**
 * CAN-9908: main's own send's facts (`hostSend`) named by a caller. Only
 * main's own trusted host send carries them (`daemon-host-send-trust.ts`);
 * any other caller's are refused here, never relayed on main's peer.
 */
export function hostSendFromCaller(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'Only the desktop app can send this message on its own behalf.',
    details: { reason: 'host_send_untrusted' },
    retry: { kind: 'never' },
  });
}

export function agentSendFromCaller(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message:
      'An agent-sent message is accepted only from the desktop app that checks its sender.',
    details: { reason: 'agent_sender_unverifiable' },
    retry: { kind: 'never' },
  });
}

/**
 * The legacy command and host-only execution options captured for the
 * current chat message instruction, if a legacy entry point dispatched it.
 * A route that sends the instruction elsewhere reads them to keep the
 * remote-controller authorization the in-process port enforces.
 */
export function currentLegacyChatMessageCommand():
  | {
      readonly request: ChatCommandEnvelope;
      readonly executionOptions?: ChatCommandExecutionOptions;
    }
  | undefined {
  const context = legacyRequest.getStore();
  if (!context) return undefined;
  return context.executionOptions
    ? { request: context.request, executionOptions: context.executionOptions }
    : { request: context.request };
}

/** Main-only acceptance bookkeeping, carried beside the portable command. */
export function agentSendAcceptanceReceipt(
  request: ChatSendMessageRequest,
  acceptance: AgentSendAcceptanceFacts,
): Omit<PersistedCommandReceipt, 'revision'> | undefined {
  const context = legacyRequest.getStore();
  if (
    !request.agentSenderProvenance ||
    !context ||
    context.acceptance ||
    context.request.command.type !== 'chat.send_message' ||
    context.request.command.userMessageId !== request.userMessageId ||
    context.request.command.chatId !== request.chatId ||
    acceptance.acceptedInputId !== request.userMessageId ||
    context.request.projectId !== request.projectId ||
    context.request.worktreeId !== request.worktreeId
  )
    return undefined;
  return {
    commandId: context.request.commandId,
    outcome: 'applied',
    entityId: request.chatId,
    messageId: request.userMessageId,
    agentSendAcceptance: acceptance,
  };
}

export function reportAgentSendAccepted(
  request: ChatSendMessageRequest,
  acceptance: AgentSendAcceptanceFacts,
): void {
  const context = legacyRequest.getStore();
  if (!agentSendAcceptanceReceipt(request, acceptance) || !context) return;
  context.acceptance = acceptance;
  // A bookkeeping callback cannot turn a durable acceptance into a failed send.
  try {
    context.executionOptions?.onAgentSendAccepted?.(acceptance);
  } catch {
    /* Acceptance remains durable. */
  }
}

function requestScope(request: ChatCommandEnvelope): {
  workspaceId: string;
  worktreeId: string;
} {
  return { workspaceId: request.projectId, worktreeId: request.worktreeId };
}

function baseParams(request: ChatCommandEnvelope): {
  scope: { workspaceId: string; worktreeId: string };
  commandId: string;
  expectedRevision?: number;
  _meta: { idempotencyKey: string };
} {
  return {
    scope: requestScope(request),
    commandId: request.commandId,
    _meta: { idempotencyKey: request.commandId },
    ...(request.expectedRevision === undefined
      ? {}
      : { expectedRevision: request.expectedRevision }),
  };
}

function requireCommand<Type extends ChatCommand['type']>(
  command: ChatCommand,
  type: Type,
): Extract<ChatCommand, { type: Type }> {
  if (!isCommandType(command, type)) {
    throw new Error(`Expected ${type} chat command.`);
  }
  return command;
}

function isCommandType<Type extends ChatCommand['type']>(
  command: ChatCommand,
  type: Type,
): command is Extract<ChatCommand, { type: Type }> {
  return command.type === type;
}

type MessageInstructionName =
  | 'core.chat.message.send'
  | 'core.chat.queue.entry.cancel'
  | 'core.chat.queue.entry.update'
  | 'core.chat.queue.entry.force';

export const CHAT_MESSAGE_COMMAND_ROUTES: Partial<
  Record<ChatCommand['type'], ChatCommandRoute>
> = {
  'chat.send_message': {
    instruction: 'core.chat.message.send',
    toParams: (command, request) => {
      const send = requireCommand(command, 'chat.send_message');
      return {
        ...baseParams(request),
        chatId: send.chatId,
        messageId: send.userMessageId,
        text: send.text,
        ...(send.sendWhileRunning !== undefined
          ? { sendWhileRunning: send.sendWhileRunning }
          : {}),
        ...(send.steerTurnId !== undefined
          ? { steerTurnId: send.steerTurnId }
          : {}),
        ...(send.trackedPlanImplementation
          ? { trackedPlanImplementation: send.trackedPlanImplementation }
          : {}),
        ...(send.planReviewApproval
          ? { planReviewApproval: send.planReviewApproval }
          : {}),
      };
    },
    toLegacyResult: (result) => CoreChatCommandReceiptSchema.parse(result),
  },
  'chat.commit_terminal_initial_prompt': {
    instruction: 'core.chat.message.send',
    toParams: (command, request) => {
      const prompt = requireCommand(
        command,
        'chat.commit_terminal_initial_prompt',
      );
      return {
        ...baseParams(request),
        chatId: prompt.chatId,
        messageId: prompt.userMessageId,
        text: prompt.text,
        origin: {
          kind: 'terminalInitialPrompt',
          turnTimerMessageId: prompt.turnTimerMessageId,
        },
      };
    },
    toLegacyResult: (result) => CoreChatCommandReceiptSchema.parse(result),
  },
  'chat.cancel_queued_message': {
    instruction: 'core.chat.queue.entry.cancel',
    toParams: (command, request) => {
      const cancel = requireCommand(command, 'chat.cancel_queued_message');
      return {
        ...baseParams(request),
        chatId: cancel.chatId,
        entryId: cancel.queuedMessageId,
        ...(cancel.queuedMessageRevision !== undefined
          ? { entryRevision: cancel.queuedMessageRevision }
          : {}),
      };
    },
    toLegacyResult: (result) => CoreChatCommandReceiptSchema.parse(result),
  },
  'chat.edit_queued_message': {
    instruction: 'core.chat.queue.entry.update',
    toParams: (command, request) => {
      const edit = requireCommand(command, 'chat.edit_queued_message');
      return {
        ...baseParams(request),
        chatId: edit.chatId,
        entryId: edit.queuedMessageId,
        ...(edit.queuedMessageRevision !== undefined
          ? { entryRevision: edit.queuedMessageRevision }
          : {}),
        mutation: {
          kind: 'edit',
          text: edit.text,
          ...(edit.inputMode ? { inputMode: edit.inputMode } : {}),
        },
      };
    },
    toLegacyResult: (result) => CoreChatCommandReceiptSchema.parse(result),
  },
  'chat.steer_queued_message': {
    instruction: 'core.chat.queue.entry.update',
    toParams: (command, request) => {
      const steer = requireCommand(command, 'chat.steer_queued_message');
      return {
        ...baseParams(request),
        chatId: steer.chatId,
        entryId: steer.queuedMessageId,
        ...(steer.queuedMessageRevision !== undefined
          ? { entryRevision: steer.queuedMessageRevision }
          : {}),
        mutation: { kind: 'steer' },
      };
    },
    toLegacyResult: (result) => CoreChatCommandReceiptSchema.parse(result),
  },
  'chat.move_queued_message': {
    instruction: 'core.chat.queue.entry.update',
    toParams: (command, request) => {
      const move = requireCommand(command, 'chat.move_queued_message');
      return {
        ...baseParams(request),
        chatId: move.chatId,
        entryId: move.queuedMessageId,
        ...(move.queuedMessageRevision !== undefined
          ? { entryRevision: move.queuedMessageRevision }
          : {}),
        mutation: { kind: 'move', beforeEntryId: move.beforeQueuedMessageId },
      };
    },
    toLegacyResult: (result) => CoreChatCommandReceiptSchema.parse(result),
  },
  'chat.set_queued_message_edit_lock': {
    instruction: 'core.chat.queue.entry.update',
    toParams: (command, request) => {
      const lock = requireCommand(command, 'chat.set_queued_message_edit_lock');
      return {
        ...baseParams(request),
        chatId: lock.chatId,
        entryId: lock.queuedMessageId,
        ...(lock.queuedMessageRevision !== undefined
          ? { entryRevision: lock.queuedMessageRevision }
          : {}),
        mutation: {
          kind: 'lock',
          locked: lock.locked,
          ...(lock.acquisitionId !== undefined
            ? { acquisitionId: lock.acquisitionId }
            : {}),
        },
      };
    },
    toLegacyResult: (result) => CoreChatCommandReceiptSchema.parse(result),
  },
  'chat.force_queued_message': {
    instruction: 'core.chat.queue.entry.force',
    toParams: (command, request) => {
      const force = requireCommand(command, 'chat.force_queued_message');
      return {
        ...baseParams(request),
        chatId: force.chatId,
        entryId: force.queuedMessageId,
        ...(force.queuedMessageRevision !== undefined
          ? { entryRevision: force.queuedMessageRevision }
          : {}),
      };
    },
    toLegacyResult: (result) => CoreChatCommandReceiptSchema.parse(result),
  },
};

function queueUpdateCommand(
  params: CanopyInstructionParams<'core.chat.queue.entry.update'>,
): ChatCommand {
  const { mutation } = params;
  switch (mutation.kind) {
    case 'steer':
      return {
        type: 'chat.steer_queued_message',
        chatId: params.chatId,
        queuedMessageId: params.entryId,
        ...(params.entryRevision !== undefined
          ? { queuedMessageRevision: params.entryRevision }
          : {}),
      };
    case 'move':
      return {
        type: 'chat.move_queued_message',
        chatId: params.chatId,
        queuedMessageId: params.entryId,
        beforeQueuedMessageId: mutation.beforeEntryId,
        ...(params.entryRevision !== undefined
          ? { queuedMessageRevision: params.entryRevision }
          : {}),
      };
    case 'edit':
      return {
        type: 'chat.edit_queued_message',
        chatId: params.chatId,
        queuedMessageId: params.entryId,
        text: mutation.text,
        ...(mutation.inputMode ? { inputMode: mutation.inputMode } : {}),
        ...(params.entryRevision !== undefined
          ? { queuedMessageRevision: params.entryRevision }
          : {}),
      };
    case 'lock':
      return {
        type: 'chat.set_queued_message_edit_lock',
        chatId: params.chatId,
        queuedMessageId: params.entryId,
        locked: mutation.locked,
        ...(mutation.acquisitionId !== undefined
          ? { acquisitionId: mutation.acquisitionId }
          : {}),
        ...(params.entryRevision !== undefined
          ? { queuedMessageRevision: params.entryRevision }
          : {}),
      };
  }
}

type MessageHandlers = Pick<
  CanopyInstructionHandlerMap<CanopyHandlerContext>,
  MessageInstructionName
>;

export function createCoreChatMessageAdapter(
  getPort: () => ChatStateCommandPort,
  fingerprints = new ChatCommandKeyFingerprints(),
): DesktopDomainAdapter {
  const invoke = async <Name extends MessageInstructionName>(
    name: Name,
    params: CanopyInstructionParams<Name>,
    command: ChatCommand,
    context: CanopyHandlerContext,
  ): Promise<CanopyInstructionResult<MessageInstructionName>> => {
    if (
      context.metadata.idempotencyKey !== params.commandId ||
      params._meta.idempotencyKey !== params.commandId
    ) {
      throw canopyInvalidArgumentError(
        'Chat command id must match the idempotency key.',
      );
    }
    const release = fingerprints.claim(
      {
        projectId: params.scope.workspaceId,
        worktreeId: params.scope.worktreeId,
      },
      params.commandId,
      name,
      params,
    );
    try {
      return await invokeClaimed(name, params, command);
    } catch (error) {
      release();
      throw error;
    }
  };
  const invokeClaimed = async <Name extends MessageInstructionName>(
    name: Name,
    params: CanopyInstructionParams<Name>,
    command: ChatCommand,
  ): Promise<CanopyInstructionResult<MessageInstructionName>> => {
    const capture = legacyRequest.getStore();
    const captured = capture?.request;
    let request: ChatCommandEnvelope = captured ?? {
      schemaVersion: 1,
      commandId: params.commandId,
      projectId: params.scope.workspaceId,
      worktreeId: params.scope.worktreeId,
      ...(params.expectedRevision === undefined
        ? {}
        : { expectedRevision: params.expectedRevision }),
      command,
    };
    if (
      request.commandId !== params.commandId ||
      request.projectId !== params.scope.workspaceId ||
      request.worktreeId !== params.scope.worktreeId ||
      request.expectedRevision !== params.expectedRevision ||
      CHAT_MESSAGE_COMMAND_ROUTES[request.command.type]?.instruction !== name
    ) {
      throw new Error(`${name} requires a matching chat command.`);
    }
    const port = getPort();
    if (!captured && command.type === 'chat.edit_queued_message') {
      const scope = {
        projectId: request.projectId,
        worktreeId: request.worktreeId,
      };
      const receipt = await port.getCommandReceipt?.({
        ...scope,
        commandId: request.commandId,
      });
      if (!receipt) {
        const snapshot = await port.getState(scope);
        if (
          params.expectedRevision !== undefined &&
          params.expectedRevision !== snapshot.revision
        ) {
          return CoreChatCommandReceiptSchema.parse({
            commandId: request.commandId,
            revision: snapshot.revision,
            outcome: 'conflict',
            reason: `Expected revision ${params.expectedRevision}, current revision is ${snapshot.revision}`,
          });
        }
        const entry = snapshot.queue
          .find((queue) => queue.chatId === command.chatId)
          ?.queue.find((entry) => entry.id === command.queuedMessageId);
        if (!entry) {
          return CoreChatCommandReceiptSchema.parse({
            commandId: request.commandId,
            revision: snapshot.revision,
            outcome: 'not_found',
          });
        }
        request = {
          ...request,
          expectedRevision: snapshot.revision,
          command: {
            ...command,
            fileReferences: entry.fileReferences,
            attachmentPaths: entry.attachmentPaths,
            attachmentPromptContexts: entry.attachmentPromptContexts,
          },
        };
      }
    }
    const result = capture?.executionOptions
      ? port.command(request, capture.executionOptions)
      : port.command(request);
    capture?.releaseAdmission?.();
    return CORE_INSTRUCTION_DEFINITIONS[name].result.parse(await result);
  };
  const instructions: MessageHandlers = {
    'core.chat.message.send': (params, context) => {
      // CAN-9909 SO-1: a caller never asserts an agent sender; Electron main's
      // own send orchestration is the only source of those facts.
      if (params.agentSend !== undefined) throw agentSendFromCaller();
      // A cloud send's accepted-turn revision (CAN-6092); desktop advertises none.
      if (params.revision !== undefined)
        throw new CanopyOperationError({
          kind: 'capability_unavailable',
          message: 'Desktop chats do not serve this revision.',
          details: { unsupported: ['revision'], reason: 'unserved' },
          retry: {
            kind: 'after_refresh',
            resource: 'core.runtime.manifest.get',
          },
        });
      // Desktop attachments and composer settings stay in the trusted
      // in-process binding; refused rather than dropped (CAN-6092).
      const unsupported = (
        [
          'attachments',
          'model',
          'modelConfig',
          'fileReferences',
          'initiationSource',
        ] as const
      ).filter((field) => params[field] !== undefined);
      if (unsupported.length > 0)
        throw new CanopyOperationError({
          kind: 'capability_unavailable',
          message: 'These send fields are not available on this core.',
          details: { unsupported },
          retry: { kind: 'never' },
        });
      return invoke(
        'core.chat.message.send',
        params,
        params.origin
          ? {
              type: 'chat.commit_terminal_initial_prompt',
              chatId: params.chatId,
              userMessageId: params.messageId,
              turnTimerMessageId: params.origin.turnTimerMessageId,
              text: params.text,
            }
          : {
              type: 'chat.send_message',
              chatId: params.chatId,
              userMessageId: params.messageId,
              text: params.text,
              ...(params.sendWhileRunning !== undefined
                ? { sendWhileRunning: params.sendWhileRunning }
                : {}),
              ...(params.steerTurnId !== undefined
                ? { steerTurnId: params.steerTurnId }
                : {}),
              ...(params.trackedPlanImplementation
                ? {
                    trackedPlanImplementation: params.trackedPlanImplementation,
                  }
                : {}),
              ...(params.planReviewApproval
                ? { planReviewApproval: params.planReviewApproval }
                : {}),
            },
        context,
      );
    },
    'core.chat.queue.entry.cancel': (params, context) =>
      invoke(
        'core.chat.queue.entry.cancel',
        params,
        {
          type: 'chat.cancel_queued_message',
          chatId: params.chatId,
          queuedMessageId: params.entryId,
          ...(params.entryRevision !== undefined
            ? { queuedMessageRevision: params.entryRevision }
            : {}),
        },
        context,
      ),
    'core.chat.queue.entry.update': (params, context) => {
      // A cloud hold rides an edit only on the web core (CAN-6106); the
      // desktop's own lock is the separate `lock` mutation.
      if (
        params.mutation.kind === 'edit' &&
        params.mutation.acquisitionId !== undefined
      )
        throw new CanopyOperationError({
          kind: 'capability_unavailable',
          message: 'Held edits are not available on this core.',
          details: {
            reason: 'unserved',
            unsupported: ['mutation.acquisitionId'],
          },
          retry: { kind: 'never' },
        });
      // The window's own edit sets its attachments from the captured legacy
      // command; a core caller's host paths are refused, never dropped
      // (CAN-9199 S29a). Only the daemon route's trusted binding sends them.
      if (
        params.mutation.kind === 'edit' &&
        params.mutation.attachments !== undefined
      )
        throw new CanopyOperationError({
          kind: 'capability_unavailable',
          message: 'Queued edit attachments are not available on this core.',
          details: {
            reason: 'unserved',
            unsupported: ['mutation.attachments'],
          },
          retry: { kind: 'never' },
        });
      return invoke(
        'core.chat.queue.entry.update',
        params,
        queueUpdateCommand(params),
        context,
      );
    },
    'core.chat.queue.entry.force': (params, context) => {
      // A cloud Send now's interrupt and kept settings, the web core's
      // revision 2 (CAN-6924); desktop advertises none.
      const unserved = (
        ['revision', 'interruptTurnId', 'settings'] as const
      ).filter((field) => params[field] !== undefined);
      if (unserved.length > 0)
        throw new CanopyOperationError({
          kind: 'capability_unavailable',
          message: 'Desktop chats do not serve these fields.',
          details: { unsupported: unserved, reason: 'unserved' },
          retry: {
            kind: 'after_refresh',
            resource: 'core.runtime.manifest.get',
          },
        });
      return invoke(
        'core.chat.queue.entry.force',
        params,
        {
          type: 'chat.force_queued_message',
          chatId: params.chatId,
          queuedMessageId: params.entryId,
          ...(params.entryRevision !== undefined
            ? { queuedMessageRevision: params.entryRevision }
            : {}),
        },
        context,
      );
    },
  };
  return { instructions };
}
