import {
  CORE_CHAT_INGEST_GRANT,
  type CoreChatQuestionRespondParamsSchema,
  type CoreChatQuestionRespondResultSchema,
} from '@canopy/protocol/canopy-core';
import type { z } from 'zod';
import {
  daemonChatRouteSession,
  daemonOnly,
  resolveDaemonChatRoute,
  typedChatDaemonError,
} from './daemon-chat-session';
import {
  assertTakesAsyncAnswer,
  daemonSession,
  daemonWrite,
  questionScope,
  type ChatLiveTurnRouteOptions,
} from './live-turns-route-session';

const PLATFORMS = { darwin: true, linux: true, win32: true } as const;

export async function settledDaemonQuestion(
  scope: { readonly projectId: string; readonly worktreeId: string },
  asked:
    | { readonly chatId: string; readonly requestId: string }
    | {
        readonly type: 'chat.answer_question' | 'chat.dismiss_question';
        readonly chatId: string;
        readonly questionId: string;
      },
  options: ChatLiveTurnRouteOptions = {},
): Promise<
  { readonly revision: number; readonly dismissed: boolean } | undefined
> {
  try {
    const client = await daemonSession(options, true);
    const {
      revision,
      answeredQuestions = [],
      pendingQuestions = [],
    } = await client.query('core.chat.snapshot.get', {
      scope: { workspaceId: scope.projectId, worktreeId: scope.worktreeId },
    });
    const id = 'requestId' in asked ? asked.requestId : asked.questionId;
    const named = (each: { chatId: string; requestId: string }): boolean =>
      each.chatId === asked.chatId && each.requestId === id;
    const settled = (
      card: (typeof answeredQuestions)[number] | undefined,
    ): { revision: number; dismissed: boolean } | undefined =>
      card && { revision, dismissed: card.dismissedAt !== undefined };
    const own = answeredQuestions.find(named);
    if (own) return settled(own);
    if ('requestId' in asked || pendingQuestions.some(named)) return undefined;
    const aliased = answeredQuestions.find(
      ({ chatId, toolUseId, delivery }) =>
        chatId === asked.chatId &&
        toolUseId === id &&
        (asked.type === 'chat.dismiss_question' || delivery !== 'async'),
    );
    return settled(aliased);
  } catch (error) {
    throw typedChatDaemonError(error);
  }
}

export function respondDaemonAsyncQuestion(
  scope: { readonly projectId: string; readonly worktreeId: string },
  params: Omit<
    z.input<typeof CoreChatQuestionRespondParamsSchema>,
    'scope' | 'commandId'
  >,
  commandId: string,
  options: ChatLiveTurnRouteOptions = {},
): Promise<z.output<typeof CoreChatQuestionRespondResultSchema>> {
  if (resolveDaemonChatRoute(PLATFORMS, options)() !== 'daemon')
    throw daemonOnly('core.chat.question.respond');
  return daemonWrite(
    'core.chat.question.respond',
    options,
    (client) => {
      const named = questionScope(client, {
        workspaceId: scope.projectId,
        worktreeId: scope.worktreeId,
      });
      const sendsMessage = params.launchIntent !== undefined;
      if (sendsMessage) assertTakesAsyncAnswer(client);
      return client.instruction('core.chat.question.respond', {
        ...params,
        ...(sendsMessage && { commandId }),
        scope: named,
      });
    },
    (params.pairedSender ?? params.mainHosted) &&
      (() =>
        daemonChatRouteSession(options, 'electron-main:chat-paired', false, [
          'core.chat.write',
          CORE_CHAT_INGEST_GRANT,
        ])),
  );
}
