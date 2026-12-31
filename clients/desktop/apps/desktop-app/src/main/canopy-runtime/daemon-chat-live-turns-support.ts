import { CanopyOperationError } from '@canopy/core-runtime';
import type {
  ChatCommandExecutionOptions,
  McpQuestionAnswer,
} from '@canopy/desktop-shared/types';
import { currentLegacyChatMessageCommand } from './core-chat-message-command-adapter';

/**
 * Pure helpers of the daemon live-turn route (daemon-chat-live-turns-route.ts):
 * the refusal of remote facts no trusted daemon binding carries, and a
 * question answer's daemon params. The route keeps every daemon call.
 */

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

/** Host-only facts no trusted daemon binding carries yet. */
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

export function assertDaemonRoutableCaller(
  operation: LiveTurnInstructionName,
): void {
  const legacy = currentLegacyChatMessageCommand();
  if (!legacy) return;
  const options = legacy.executionOptions;
  const facts = HOST_ONLY_FACTS.filter((fact) => options?.[fact] !== undefined);
  if (legacy.request.origin === 'portal') facts.push('origin' as never);
  if (facts.length > 0) throw remoteUnbound(operation, facts);
}

/**
 * `core.chat.question.respond` params for a found question: answers are keyed
 * by the stored question's id, else its index; no answers is a dismissal.
 */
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
