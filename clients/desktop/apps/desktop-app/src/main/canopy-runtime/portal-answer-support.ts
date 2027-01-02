import { CanopyOperationError } from '@canopy/core-runtime';
import type {
  ChatCommandResult,
  McpQuestionAnswer,
} from '@canopy/desktop-shared/types';
import type { ChatQuestionRespondOutcome } from '../chat-questions/respond';

export const AGENT_ANSWER_UNSERVED_REFUSAL =
  "This computer's background service can't take an agent's answer yet. Nothing was sent.";

export function isSecretItem(item: unknown): boolean {
  if (typeof item !== 'object' || item === null) return true;
  const secret: unknown = Reflect.get(item, 'secret');
  return (
    (secret !== undefined && secret !== false) ||
    Object.prototype.hasOwnProperty.call(item, 'secretRequest')
  );
}

export function questionRespondRevision(client: unknown): number {
  const manifest: unknown = Reflect.get(Object(client), 'manifest');
  const revisions: unknown = Reflect.get(Object(manifest), 'schemaRevisions');
  const listed: unknown =
    revisions instanceof Map
      ? revisions.get('core.chat.question.respond')
      : undefined;
  return typeof listed === 'number' ? listed : 1;
}

export function agentAnswerOutcome(error: unknown): ChatQuestionRespondOutcome {
  if (!(error instanceof CanopyOperationError))
    return { status: 'unavailable' };
  const { kind, code, message } = error.payload;
  const reason: unknown = Reflect.get(Object(error.payload.details), 'reason');
  if (kind === 'not_found') return { status: 'not_found' };
  if (kind === 'conflict') return { status: 'conflict' };
  if (
    code === 'core.chat.question.invalidState' &&
    reason === 'question_not_open'
  )
    return { status: 'cancelled' };
  if (
    kind === 'invalid_argument' ||
    kind === 'permission_denied' ||
    kind === 'capability_unavailable'
  )
    return { status: 'invalid', message };
  return { status: 'unavailable' };
}

export type KeyedAnswers = Record<
  string,
  {
    selectedOptions: McpQuestionAnswer['selectedOptions'];
    freeformText?: string;
  }
>;

export function agentAnswerKeys(
  requestId: string,
  questions: readonly unknown[] | undefined,
  answers: readonly McpQuestionAnswer[],
): KeyedAnswers | null {
  const keyed: KeyedAnswers = {};
  for (const [index, answer] of answers.entries()) {
    const stored: unknown =
      questions === undefined
        ? undefined
        : Reflect.get(Object(questions[index]), 'id');
    const lonePartWithoutId =
      questions?.length === 1 && typeof stored !== 'string';
    if (
      questions !== undefined &&
      answer.questionId !== undefined &&
      answer.questionId !== stored &&
      !(lonePartWithoutId && answer.questionId === requestId)
    )
      return null;
    const key =
      questions !== undefined
        ? typeof stored === 'string'
          ? stored
          : String(index)
        : (answer.questionId ?? String(index));
    if (Object.prototype.hasOwnProperty.call(keyed, key)) return null;
    keyed[key] = {
      selectedOptions: answer.selectedOptions,
      ...(answer.freeformText !== undefined && {
        freeformText: answer.freeformText,
      }),
    };
  }
  return keyed;
}

export function sentAnswerOutcome(
  result: ChatCommandResult,
  commandId: string,
  questionId: string,
): ChatQuestionRespondOutcome {
  const settled = { ...result, commandId, entityId: questionId };
  switch (result.outcome) {
    case 'applied':
      return { status: 'applied', result: settled };
    case 'already_applied':
      return { status: 'already_settled', result: settled };
    case 'not_found':
      return { status: 'not_found' };
    case 'conflict':
      return { status: 'conflict' };
    case 'rejected':
      return {
        status: 'invalid',
        message: result.reason ?? AGENT_ANSWER_UNSERVED_REFUSAL,
      };
  }
}
