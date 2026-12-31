import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { botTaskResultContextFrom } from '@canopy/core-runtime/node/bots/task-result-delivery';
import type { PipelineOwnerChannel } from '@canopy/core-runtime/node/pipeline';
import {
  botContextRevision,
  type BotTurnAgent,
  type BotTurnRefusal,
  type BotTurnToolDefinition,
  type WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import { raiseBotOwnerRequest } from './bots-monitors-proposals';
import type { DaemonBotTurnReader } from './bots-turn-origins';

export interface DaemonBotTurnPromptRequest {
  readonly scope: WorkerAgentTurnScope;
  readonly messageId: string;
  readonly harness: BotTurnAgent;
  readonly model: string;
  readonly providerSessionId: string | null;
  readonly startedByPerson: boolean;
  readonly userText: string;
}

export interface DaemonBotTurnPrompt {
  readonly systemPromptAppend: string;
  readonly globalInstructionsBlock: string | null;
  readonly opening: readonly string[];
  readonly memory: string | null;
}

export type DaemonBotTurnPromptReader = (
  request: DaemonBotTurnPromptRequest,
) => Promise<DaemonBotTurnPrompt | BotTurnRefusal | undefined>;

export interface DaemonBotTurnPrompts {
  readonly read: DaemonBotTurnPromptReader;
  readonly tools: (
    scope: WorkerAgentTurnScope,
    messageId: string,
  ) => readonly BotTurnToolDefinition[];
  readonly unchanged: (
    scope: WorkerAgentTurnScope,
    messageId: string,
  ) => Promise<boolean>;
}

const OFFERED_CHATS_MAX = 256;

const keyOf = ({
  workspaceId,
  worktreeId,
  chatId,
}: WorkerAgentTurnScope): string =>
  JSON.stringify([workspaceId, worktreeId, chatId]);

const ACTION = 'owner.bots.turnContext';
const DEADLINE_MS = 60_000;

export function createDaemonBotTurnPrompt(options: {
  readonly owner: () =>
    | Pick<PipelineOwnerChannel, 'broker' | 'ownerSubscribed'>
    | undefined;
  readonly botTurn: DaemonBotTurnReader;
  readonly getRepository: () =>
    | Pick<ChatStateV2Repository, 'getState'>
    | undefined;
  readonly brandDisplayName?: string;
  readonly onError: (error: unknown, context: string) => void;
}): DaemonBotTurnPrompts {
  const offered = new Map<
    string,
    {
      readonly messageId: string;
      readonly tools: readonly BotTurnToolDefinition[];
      readonly harness: BotTurnAgent;
      readonly joinKey: string | null;
    }
  >();
  const taskResults = async ({
    scope,
    messageId,
  }: DaemonBotTurnPromptRequest): Promise<string | null> => {
    const state = await options
      .getRepository()
      ?.getState(
        { projectId: scope.workspaceId, worktreeId: scope.worktreeId },
        { chatIds: [scope.chatId], messageAnchor: { messageId } },
      );
    const messages =
      state?.tabsFile.tabs.find(({ id }) => id === scope.chatId)?.messages ??
      [];
    const at = messages.findIndex(({ id }) => id === messageId);
    return botTaskResultContextFrom(
      at < 0 ? messages : messages.slice(0, at + 1),
      messageId,
      options.brandDisplayName,
    );
  };
  const servingOwner = (
    agent: BotTurnAgent,
  ): NonNullable<ReturnType<typeof options.owner>> => {
    const owner = options.owner();
    if (!owner?.broker.servesOwner(ACTION, botContextRevision(agent)))
      throw new Error('The app cannot give Bot instructions.');
    return owner;
  };
  const unchanged: DaemonBotTurnPrompts['unchanged'] = async (
    scope,
    messageId,
  ) => {
    const given = offered.get(keyOf(scope));
    if (given?.messageId !== messageId || given.joinKey === null) return false;
    const answer = await raiseBotOwnerRequest(
      servingOwner(given.harness),
      {
        action: ACTION,
        turn: {
          joins: true,
          chat: {
            projectId: scope.workspaceId,
            worktreeId: scope.worktreeId,
            chatId: scope.chatId,
          },
          harness: given.harness,
        },
      },
      DEADLINE_MS,
    );
    return (
      answer.kind === 'bots.turnContext' &&
      'joinKey' in answer.context &&
      answer.context.joinKey === given.joinKey
    );
  };
  const read: DaemonBotTurnPromptReader = async (request) => {
    const { scope, messageId, harness, model } = request;
    offered.delete(keyOf(scope));
    try {
      const owner = servingOwner(harness);
      const turn = await options.botTurn(scope, messageId);
      const [answer, results] = await Promise.all([
        raiseBotOwnerRequest(
          owner,
          {
            action: ACTION,
            turn: {
              chat: {
                projectId: scope.workspaceId,
                worktreeId: scope.worktreeId,
                chatId: scope.chatId,
              },
              messageId,
              harness,
              model,
              providerSessionId: request.providerSessionId,
              startedByPerson: request.startedByPerson,
              ambient: turn.ambient,
              origins: turn.origins,
              userText: request.userText,
            },
          },
          DEADLINE_MS,
        ),
        taskResults(request).catch((error: unknown) => {
          options.onError(error, 'bot-turn-prompt:task-results');
          return null;
        }),
      ]);
      if (answer.kind !== 'bots.turnContext')
        throw new Error('Unexpected Bot instructions.');
      const { context } = answer;
      if ('refusal' in context) return context;
      if (!('tools' in context))
        throw new Error('Unexpected Bot instructions.');
      offered.set(keyOf(scope), {
        messageId,
        tools: context.tools,
        harness,
        joinKey: context.joinKey,
      });
      const [oldest] = offered.keys();
      if (offered.size > OFFERED_CHATS_MAX && oldest !== undefined)
        offered.delete(oldest);
      return {
        systemPromptAppend: context.systemPromptAppend,
        globalInstructionsBlock: context.globalInstructionsBlock,
        opening: [context.turnBlock, context.guidance, results].flatMap(
          (text) => (text ? [text] : []),
        ),
        memory: context.memory,
      };
    } catch (error) {
      options.onError(error, 'bot-turn-prompt');
      return undefined;
    }
  };
  return {
    read,
    unchanged,
    tools: (scope, messageId) => {
      const given = offered.get(keyOf(scope));
      return given?.messageId === messageId ? given.tools : [];
    },
  };
}
