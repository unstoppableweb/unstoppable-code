import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import {
  CoreChatTurnComposerBillingSchema,
  type CanopyInstructionParams,
} from '@canopy/protocol/canopy-core';
import type { ChatCommandExecutionOptions } from '@canopy/desktop-shared/types';
import { assertChatPairingAuthorized } from '../services/chat-dispatch-authorization';
import { currentLegacyChatMessageCommand } from './core-chat-message-command-adapter';
import { remoteQueueSendOf, type RemoteQueueSend } from './remote-queue-actor';
import { assertDaemonChatWriter } from './daemon-chat-session';

export type ChatQueueInstructionName =
  | 'core.chat.queue.entry.cancel'
  | 'core.chat.queue.entry.update';

export function assertMatchingIdempotencyKey(
  commandId: string,
  wireKey: string,
  contextKey: string | undefined,
): void {
  if (wireKey !== commandId || contextKey !== commandId) {
    throw canopyInvalidArgumentError(
      'Chat command id must match the idempotency key.',
    );
  }
}

const REMOTE_CONTROLLER_FACTS = [
  'canCommitSend',
  'canCommitSettings',
  'remoteController',
  'oneWindowController',
  'remoteInput',
  'remoteSenderLabel',
  'remoteHoldOwner',
  'queueLiveRowsOnly',
  'portalSend',
] as const satisfies readonly (keyof ChatCommandExecutionOptions)[];

function assertDaemonRoutableCaller(operation: ChatQueueInstructionName): void {
  const legacy = currentLegacyChatMessageCommand();
  if (!legacy) return;
  const options = legacy.executionOptions;
  assertChatPairingAuthorized(options?.canCommitSend);
  const facts = options
    ? REMOTE_CONTROLLER_FACTS.filter((fact) => options[fact] !== undefined)
    : [];
  const portal = legacy.request.origin === 'portal';
  if (facts.length === 0 && !portal) return;
  throw new CanopyOperationError({
    kind: 'capability_unavailable',
    message:
      "Another computer's queue changes are not available on this core yet.",
    details: {
      reason: 'remote_authorization_unbound',
      operation,
      unsupported: portal ? [...facts, 'origin'] : [...facts],
    },
    retry: { kind: 'never' },
  });
}

export type ChatQueueUpdateParams =
  CanopyInstructionParams<'core.chat.queue.entry.update'>;

export function withCapturedEditAttachments(
  params: ChatQueueUpdateParams,
  remote: boolean,
): ChatQueueUpdateParams {
  const { mutation } = params;
  if (mutation.kind !== 'edit') return params;
  if (mutation.attachments !== undefined) {
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'Queued edit attachments are not available on this core.',
      details: {
        reason: 'unserved',
        unsupported: ['mutation.attachments'],
      },
      retry: { kind: 'never' },
    });
  }
  const legacy = currentLegacyChatMessageCommand();
  if (!legacy) return params;
  const { request } = legacy;
  const command = request.command;
  if (
    command.type !== 'chat.edit_queued_message' ||
    request.commandId !== params.commandId ||
    command.chatId !== params.chatId ||
    command.queuedMessageId !== params.entryId
  ) {
    throw canopyInvalidArgumentError(
      'core.chat.queue.entry.update requires a matching chat command.',
    );
  }
  const { fileReferences, attachmentPaths, attachmentPromptContexts } = command;
  const none =
    fileReferences === undefined &&
    attachmentPaths === undefined &&
    attachmentPromptContexts === undefined;
  if (remote && none) return params;
  const attachments = none
    ? { mode: 'clear' as const }
    : {
        mode: 'replace' as const,
        ...(fileReferences && { fileReferences }),
        ...(attachmentPaths && { attachmentPaths }),
        ...(attachmentPromptContexts && { attachmentPromptContexts }),
      };
  return { ...params, mutation: { ...mutation, attachments } };
}

export function isWindowEdit(
  request: { readonly origin?: string; readonly command: { type: string } },
  options: ChatCommandExecutionOptions | undefined,
): boolean {
  return (
    options?.editBilling !== undefined &&
    request.origin !== 'portal' &&
    request.command.type === 'chat.edit_queued_message' &&
    Object.entries(options).every(
      ([fact, value]) => fact === 'editBilling' || value === undefined,
    )
  );
}

export function withCapturedEditBilling(
  params: ChatQueueUpdateParams,
): ChatQueueUpdateParams {
  const { mutation } = params;
  if (mutation.kind !== 'edit') return params;
  if (mutation.billing !== undefined)
    throw canopyInvalidArgumentError(
      "A caller can't state what this computer's composer showed.",
    );
  const legacy = currentLegacyChatMessageCommand();
  if (!legacy || !isWindowEdit(legacy.request, legacy.executionOptions))
    return params;
  const billing = CoreChatTurnComposerBillingSchema.safeParse(
    legacy.executionOptions?.editBilling,
  );
  if (!billing.success)
    throw canopyInvalidArgumentError('The billing of this edit is not valid.');
  return { ...params, mutation: { ...mutation, billing: billing.data } };
}

export async function withNamedWorkflowFiles(
  params: ChatQueueUpdateParams,
): Promise<ChatQueueUpdateParams> {
  const { mutation, scope } = params;
  if (
    scope.workspaceId !== PIPELINE_EDITOR_PROJECT_ID ||
    mutation.kind !== 'edit' ||
    mutation.attachments?.mode !== 'replace'
  )
    return params;
  const { namedWorkflowFiles } =
    await import('../pipeline-editor/workflow-chat-sends');
  const attachments = await namedWorkflowFiles(
    scope.worktreeId,
    mutation.attachments,
  );
  return { ...params, mutation: { ...mutation, attachments } };
}

function refuseCallersRemoteActor(params: {
  readonly remoteActor?: unknown;
}): void {
  if (params.remoteActor !== undefined)
    throw canopyInvalidArgumentError(
      "A caller can't name another computer for a queue change.",
    );
}

export async function admitQueueWrite(
  operation: ChatQueueInstructionName,
  params: Parameters<typeof remoteQueueSendOf>[0] & {
    readonly remoteActor?: unknown;
  },
  caller: CanopyHandlerContext['caller'],
): Promise<RemoteQueueSend | undefined> {
  refuseCallersRemoteActor(params);
  const remote = await remoteQueueSendOf(params, caller);
  if (remote) return remote;
  assertDaemonChatWriter(caller, operation);
  assertDaemonRoutableCaller(operation);
  return undefined;
}
