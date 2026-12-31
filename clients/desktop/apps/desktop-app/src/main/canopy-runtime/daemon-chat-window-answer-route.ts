import { CanopyOperationError } from '@canopy/core-runtime';
import {
  daemonQuestionRespondParams,
  remoteUnbound,
} from './daemon-chat-live-turns-support';
import {
  isChatScopeRefusal,
  typedChatDaemonError,
} from './daemon-chat-session';
import {
  daemonSession,
  daemonWrite,
  QUESTION_NOT_FOUND,
  questionOpenTwice,
  questionScope,
  questionScopes,
  type ChatLiveTurnRouteOptions,
  type QuestionByRequestId,
} from './live-turns-route-session';

export type DaemonWindowAnswerRequest = QuestionByRequestId;

export async function sendDaemonWindowAnswer(
  request: DaemonWindowAnswerRequest,
  options: ChatLiveTurnRouteOptions,
): Promise<true> {
  const operation = 'core.chat.question.respond';
  if (request.remote) {
    if (!request.settlePaired)
      throw remoteUnbound(operation, ['remoteController']);
    await request.settlePaired();
    return true;
  }
  const { requestId: questionId, answers } = request;
  let refused: CanopyOperationError | undefined;
  let held:
    | {
        readonly scope: ReturnType<typeof questionScope>;
        readonly chatId: string;
        readonly questions: unknown[];
      }
    | undefined;
  for (const scope of questionScopes(request.chats)) {
    let found:
      | { chatId: string; questions: unknown[]; delivery?: 'async' }
      | undefined;
    try {
      const client = await daemonSession(options, true);
      const { pendingQuestions } = await client.query(
        'core.chat.snapshot.get',
        { scope },
      );
      found = pendingQuestions?.find(
        (pending) => pending.requestId === questionId,
      );
    } catch (error) {
      const typed = typedChatDaemonError(error);
      if (!isChatScopeRefusal(typed)) throw typed;
      refused ??= typed;
      continue;
    }
    if (!found) continue;
    if (held) throw questionOpenTwice(answers === undefined);
    held = { scope, chatId: found.chatId, questions: found.questions };
    if (found.delivery !== 'async') break;
  }
  if (held) {
    const { scope, chatId, questions } = held;
    const params = daemonQuestionRespondParams(
      chatId,
      questionId,
      questions,
      answers,
    );
    await daemonWrite(operation, options, (client) =>
      client.instruction(operation, {
        ...params,
        scope: questionScope(client, scope),
      }),
    );
    return true;
  }
  if (refused !== undefined) throw refused;
  throw new CanopyOperationError({
    ...QUESTION_NOT_FOUND,
    code: 'core.chat.question.notFound',
  });
}
