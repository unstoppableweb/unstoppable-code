import {
  admitsBotMessageWithoutToolChecks,
  heldTurnOrigins,
  type BotToolSources,
} from '@canopy/core-runtime/node/bots/tool-check';
import type { CoreEventRecord, EventJournal } from '@canopy/core-runtime';
import type { CoreBotsModuleResult } from '@canopy/core-runtime/node/bots/module';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { joiningMessageOrigins } from '@canopy/core-runtime/node/chat/state/services/turn-bot-origins';
import type { ChatQueueServiceDependencies } from '@canopy/core-runtime/node/chat/queue/chat-queue-service';
import { botIdForProjectId } from '@canopy/protocol/chat-targets';
import {
  CORE_CONFIG_COMMITTED_EVENT,
  CORE_CONFIG_INVALIDATED_EVENT,
  type BotToolFacts,
  type BotTurnOrigins,
  type WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import type { DaemonBotTurnReader } from './bots-turn-origins';
import { ChatTurnLaunchAttemptsView } from './chat-host-ports';
import { joinsBotTurnAsPerson } from './chat-turn-starter';
import { isSlackAmbientMessageId } from '@canopy/protocol/remote-control/channels';

type SteeredRequest = Parameters<
  NonNullable<ChatQueueServiceDependencies['steerQueued']>
>[0];

const BOT_MODE_PREFERENCES: ReadonlySet<unknown> = new Set([
  'appAdvisorBotMode',
  'defaultBotMode',
]);

export function createDaemonBotModeNotices(options: {
  readonly bots: Pick<CoreBotsModuleResult, 'onBotModeSaved'>;
  readonly preferences: () =>
    | Pick<EventJournal<CoreEventRecord>, 'head' | 'subscribe'>
    | undefined;
}): (listener: () => void) => () => void {
  return (listener) => {
    const offBots = options.bots.onBotModeSaved(() => listener());
    const journal = options.preferences();
    const saved = journal?.subscribe(journal.head(), ({ event }) => {
      const keys: unknown = Reflect.get(Object(event.payload), 'keys');
      if (
        event.name === CORE_CONFIG_INVALIDATED_EVENT ||
        (event.name === CORE_CONFIG_COMMITTED_EVENT &&
          Array.isArray(keys) &&
          keys.some((key) => BOT_MODE_PREFERENCES.has(key)))
      )
        listener();
    });
    return () => {
      offBots();
      if (saved?.kind === 'subscribed') saved.unsubscribe();
    };
  };
}

export interface DaemonBotRunningTurn {
  readonly messageId: string;
  readonly provider: string;
}

export interface DaemonBotAdmission {
  readonly joins: (
    request: SteeredRequest,
    running: DaemonBotRunningTurn,
  ) => Promise<boolean>;
  readonly loadsTools: (
    scope: WorkerAgentTurnScope,
    messageId: string,
  ) => Promise<boolean>;
  readonly goesOn: (
    scope: WorkerAgentTurnScope,
    messageId: string,
  ) => Promise<boolean>;
}

export function createDaemonBotAdmission(options: {
  readonly readFacts: () => BotToolSources['readFacts'] | undefined;
  readonly getRepository: () =>
    | (Pick<ChatStateV2Repository, 'getState'> &
        Partial<Pick<ChatStateV2Repository, 'getTurnLaunchAttempts'>>)
    | undefined;
  readonly botTurn: DaemonBotTurnReader;
  readonly unchanged: (
    scope: WorkerAgentTurnScope,
    messageId: string,
  ) => Promise<boolean>;
  readonly onError: (error: unknown, context: string) => void;
}): DaemonBotAdmission {
  const admits = async (
    chat: BotToolFacts['chat'],
    turn: BotTurnOrigins,
  ): Promise<boolean> => {
    const { projectId, worktreeId, chatId } = chat;
    const botId = botIdForProjectId(projectId);
    const readFacts = options.readFacts();
    if (!botId || !readFacts) return false;
    const facts = await readFacts(chat, turn);
    return (
      facts.chat.projectId === projectId &&
      facts.chat.worktreeId === worktreeId &&
      facts.chat.chatId === chatId &&
      admitsBotMessageWithoutToolChecks(facts, turn, botId)
    );
  };
  const failClosed = (error: unknown): false => {
    options.onError(error, 'bot-admission');
    return false;
  };
  const joins: DaemonBotAdmission['joins'] = async (request, running) => {
    const { projectId, worktreeId, chatId } = request;
    if (isSlackAmbientMessageId(request.userMessageId)) return false;
    if (
      !(await options.unchanged(
        { workspaceId: projectId, worktreeId, chatId },
        running.messageId,
      ))
    )
      return false;
    const repository = options.getRepository();
    const scope = { projectId, worktreeId };
    const state = await repository?.getState(scope, { chatIds: [chatId] });
    const tab = state?.tabsFile.tabs.find(({ id }) => id === chatId);
    if (!tab || tab.kind === 'file') return false;
    const fromPerson = joinsBotTurnAsPerson(
      tab,
      request,
      new ChatTurnLaunchAttemptsView(
        await repository?.getTurnLaunchAttempts?.(scope),
        0,
      ),
    );
    if (!fromPerson) return false;
    if (running.provider === 'claude') return true;
    const origins = joiningMessageOrigins(request, tab);
    return admits(
      { projectId, worktreeId, chatId },
      origins.kind === 'set'
        ? { kind: 'set', origins: [...origins.origins] }
        : origins,
    );
  };
  const goesOn: DaemonBotAdmission['goesOn'] = async (scope, messageId) => {
    const turn = await options.botTurn(scope, messageId);
    if (turn.unknown === true || turn.ambient) return false;
    return admits(
      {
        projectId: scope.workspaceId,
        worktreeId: scope.worktreeId,
        chatId: scope.chatId,
      },
      turn.origins,
    );
  };
  const loadsTools: DaemonBotAdmission['loadsTools'] = async (
    { workspaceId: projectId, worktreeId, chatId },
    messageId,
  ) => {
    const turn = await options.botTurn(
      { workspaceId: projectId, worktreeId, chatId },
      messageId,
    );
    const { origins } = turn;
    const botId = botIdForProjectId(projectId);
    const readFacts = options.readFacts();
    if (
      turn.unknown === true ||
      turn.ambient ||
      (origins.kind === 'floor' && origins.egress === 'held') ||
      !botId ||
      !readFacts
    )
      return false;
    const facts = await readFacts({ projectId, worktreeId, chatId }, origins);
    return (
      facts.chat.projectId === projectId &&
      facts.chat.worktreeId === worktreeId &&
      facts.chat.chatId === chatId &&
      heldTurnOrigins(facts.origins, origins, botId) !== null
    );
  };
  return {
    loadsTools: (scope, messageId) =>
      loadsTools(scope, messageId).catch(failClosed),
    joins: (request, running) => joins(request, running).catch(failClosed),
    goesOn: (scope, messageId) => goesOn(scope, messageId).catch(failClosed),
  };
}
