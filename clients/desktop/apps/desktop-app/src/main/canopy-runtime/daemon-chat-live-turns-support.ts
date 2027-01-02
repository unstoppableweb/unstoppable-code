import {
  CanopyOperationError,
  canopyInvalidArgumentError,
} from '@canopy/core-runtime';
import type {
  ChatCommandExecutionOptions,
  ChatCommandResult,
  McpQuestionAnswer,
} from '@canopy/desktop-shared/types';
import { currentLegacyChatMessageCommand } from './core-chat-message-command-adapter';
import type { CanopyInstructionParams } from '@canopy/protocol/canopy-core';
import type { remoteQueueSendOf } from './remote-queue-actor';
import { takesMainHostedOffers } from './daemon-chat-main-hosted-offer-wire';

export type LiveTurnInstructionName =
  | 'core.chat.queue.entry.force'
  | 'core.chat.inputDelivery.action'
  | 'core.chat.question.respond';
type QuestionRespondParams =
  | {
      chatId: string;
      questionId: string;
      answers: {
        [questionKey: string]: {
          selectedOptions: McpQuestionAnswer['selectedOptions'];
          freeformText?: string;
        };
      };
    }
  | { chatId: string; questionId: string; dismissed: boolean };

export function remoteUnbound(
  operation: string,
  unsupported: readonly string[],
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message:
      "Another computer's or a held message's action is not available on this core yet.",
    details: {
      reason: 'remote_authorization_unbound',
      operation,
      unsupported: [...unsupported],
    },
    retry: { kind: 'never' },
  });
}

const HOST_ONLY_FACTS = [
  'canCommitSend',
  'canCommitSettings',
  'remoteController',
  'oneWindowController',
  'remoteInput',
  'remoteSenderLabel',
  'remoteHoldOwner',
  'queueLiveRowsOnly',
  'portalSend',
  'releaseHold',
] as const satisfies readonly (keyof ChatCommandExecutionOptions)[];

export function isRunNowRelease(
  request: { readonly origin?: string; readonly command: { type: string } },
  options: ChatCommandExecutionOptions | undefined,
): boolean {
  return (
    takesMainHostedOffers &&
    options?.releaseHold === true &&
    request.origin !== 'portal' &&
    request.command.type === 'chat.force_queued_message' &&
    Object.entries(options).every(
      ([fact, value]) => fact === 'releaseHold' || value === undefined,
    )
  );
}

export function isCapturedRunNowRelease(params: {
  readonly commandId: string;
  readonly chatId: string;
  readonly entryId: string;
}): boolean {
  const legacy = currentLegacyChatMessageCommand();
  if (!legacy) return false;
  const { command, commandId } = legacy.request;
  return (
    command.type === 'chat.force_queued_message' &&
    commandId === params.commandId &&
    command.chatId === params.chatId &&
    command.queuedMessageId === params.entryId &&
    isRunNowRelease(legacy.request, legacy.executionOptions)
  );
}

const WAITS_FOR_DESKTOP_APP =
  'This message waits for the desktop app to run it.';

export function waitsForDesktopApp(
  result: Pick<ChatCommandResult, 'outcome' | 'reason'>,
): boolean {
  return (
    result.outcome === 'rejected' && result.reason === WAITS_FOR_DESKTOP_APP
  );
}

export function assertDaemonRoutableCaller(
  operation: LiveTurnInstructionName,
): void {
  const legacy = currentLegacyChatMessageCommand();
  if (!legacy) return;
  const options = legacy.executionOptions;
  if (
    operation === 'core.chat.queue.entry.force' &&
    isRunNowRelease(legacy.request, options)
  )
    return;
  const facts = HOST_ONLY_FACTS.filter((fact) => options?.[fact] !== undefined);
  if (legacy.request.origin === 'portal') facts.push('origin' as never);
  if (facts.length > 0) throw remoteUnbound(operation, facts);
}

export function daemonQuestionRespondParams(
  chatId: string,
  questionId: string,
  questions: unknown[],
  answers: readonly McpQuestionAnswer[] | undefined,
): QuestionRespondParams {
  return answers
    ? {
        chatId,
        questionId,
        answers: Object.fromEntries(
          answers.map(({ selectedOptions, freeformText }, index) => [
            (questions[index] as { id?: string } | undefined)?.id ??
              String(index),
            {
              selectedOptions,
              ...(freeformText !== undefined && { freeformText }),
            },
          ]),
        ),
      }
    : { chatId, questionId, dismissed: true };
}

export function assertNamesNoAgent(
  name: LiveTurnInstructionName,
  params: object,
): void {
  if (
    name === 'core.chat.question.respond' &&
    Reflect.get(params, 'agentAnswer') !== undefined
  )
    throw remoteUnbound(name, ['agentAnswer']);
}

export function assertNamesNoActor(
  name: LiveTurnInstructionName,
  params: object,
): void {
  if (
    name === 'core.chat.queue.entry.force' &&
    ('remoteActor' in params || 'releaseHold' in params)
  )
    throw canopyInvalidArgumentError(
      "A caller can't say who acts on a queued message.",
    );
}

export function runNowFacts(
  force: CanopyInstructionParams<'core.chat.queue.entry.force'>,
  remote: Awaited<ReturnType<typeof remoteQueueSendOf>>,
): Pick<
  CanopyInstructionParams<'core.chat.queue.entry.force'>,
  'remoteActor' | 'releaseHold'
> {
  if (remote) return { remoteActor: remote.remoteActor };
  return isCapturedRunNowRelease(force) ? { releaseHold: true } : {};
}
