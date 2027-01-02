import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { PipelineOwnerChannel } from '@canopy/core-runtime/node/pipeline';
import type { ApprovalMode } from '@canopy/protocol/approval-policy';
import {
  carryBotModeOrigins,
  type BotModeOrigins,
} from '@canopy/protocol/bots/bot-mode-origins';
import { buildInjectedToolNamesForBrand } from '@canopy/protocol/brand';
import {
  BotToolCheckParamsSchema,
  type BotTurnOrigins,
  type WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { DaemonTurnStarterReader } from './agent-claude-bot-tools';
import { raiseBotOwnerRequest } from './bots-monitors-proposals';
import {
  appToolBotOrigins,
  earlierTurnOrigins,
  hasEmailOrDamagedSender,
  isHeldToItsBots,
  limitsProjectTurns,
  newestTurnMessageId,
  projectTurnOrigins,
  sessionTurnOrigins,
} from './bots-turn-origins';
import { runWorkflowScopeHostWork } from './chat-host-workflow-scopes';
import {
  type DaemonTurnStarter,
  mayUseChatTools,
  readStateWithTurnInputs,
  type TurnInputRepository,
  startsAsTyped,
  turnInputs,
} from './chat-turn-starter';
import { outsideEventToolRefusal } from './outside-event-tools';
import { sentByScopedCaller } from './scoped-caller-families';
import { isWholeTurnAgent } from './whole-turn-agents';

const CHECK_DEADLINE_MS = 20_000;

const BOTS_UNREAD = 'The Bots behind this turn are not known.';

export interface ProjectToolCall {
  readonly toolName: string;
  readonly toolInput: unknown;
  readonly toolUseId?: string;
  readonly cwd?: string;
  readonly signal?: AbortSignal;
}

export interface ProjectTurn {
  readonly scope: WorkerAgentTurnScope;
  readonly messageId: string;
  readonly approvalMode: ApprovalMode;
}

export type DaemonProjectToolCheck = (
  turn: ProjectTurn,
  call: ProjectToolCall,
) => Promise<string | null>;

export type ProjectTurnGate = (call: ProjectToolCall) => Promise<string | null>;

export function projectTurnGate(
  check: DaemonProjectToolCheck | undefined,
  starter: (() => Promise<DaemonTurnStarter>) | undefined,
  scope: WorkerAgentTurnScope,
  messageId: string,
  mode: () => ApprovalMode,
): ProjectTurnGate | undefined {
  if (!check || !starter || isBotProjectId(scope.workspaceId)) return undefined;
  return async (call) => {
    const started = await starter();
    if (mayUseChatTools(started)) return null;
    if (started === 'outside_event_held')
      return outsideEventToolRefusal(call.toolName, call.toolInput);
    return check({ scope, messageId, approvalMode: mode() }, call);
  };
}

export function sharedProjectGate(
  earlier: ProjectTurnGate | undefined,
  newest: ProjectTurnGate | undefined,
): ProjectTurnGate | undefined {
  if (!earlier || !newest) return newest;
  return async (call) => (await earlier(call)) ?? newest(call);
}

export type DelegateCallKind = 'web_or_canopy' | 'other';

export type DaemonDelegateLimit = (
  turn: ProjectTurn,
  call: ProjectToolCall,
  kind: DelegateCallKind,
) => Promise<string | null>;

export type DaemonWholeTurnLimit = (
  turn: ProjectTurn & {
    readonly harness: string;
    readonly recordedSendersOnly?: true;
  },
  signal?: AbortSignal,
) => Promise<string | null | undefined>;

export type DaemonDelegateStarterReader = (
  scope: WorkerAgentTurnScope,
  messageId: string,
  harness?: string,
) => Promise<DaemonTurnStarter>;

export type DaemonFollowUpBotsReader = (
  scope: WorkerAgentTurnScope,
  messageIds: readonly string[],
) => Promise<BotModeOrigins | undefined>;

export interface DaemonProjectTurnTools {
  readonly check: DaemonProjectToolCheck;
  readonly origins: (
    scope: WorkerAgentTurnScope,
    messageId: string,
  ) => Promise<BotTurnOrigins>;
  readonly checkedOrigins: (
    scope: WorkerAgentTurnScope,
    messageId: string,
  ) => Promise<BotTurnOrigins>;
  readonly holdsScopedInput: (
    scope: WorkerAgentTurnScope,
    messageId: string,
  ) => Promise<boolean>;
  readonly unlimitedStarter: DaemonTurnStarterReader;
  readonly delegateStarter: DaemonDelegateStarterReader;
  readonly followUpBots: DaemonFollowUpBotsReader;
  readonly delegateLimit: DaemonDelegateLimit;
  readonly heldToItsBots: (
    scope: WorkerAgentTurnScope,
    messageId: string,
  ) => Promise<boolean>;
  readonly canCheckTools: () => boolean;
  readonly canLimitWholeTurn: () => boolean;
  readonly wholeTurnLimit: DaemonWholeTurnLimit;
}

const REQUIRED_REVISION = {
  'owner.bots.turnToolCheck': 1,
  'owner.bots.turnHarnessCheck': 1,
} as const;

function onlyScopedCallersSent(
  { tabsFile }: Parameters<typeof projectTurnOrigins>[0],
  chatId: string,
  messageId: string,
): boolean {
  const tab = tabsFile.tabs.find(({ id }) => id === chatId);
  return (
    tab !== undefined &&
    tab.kind !== 'file' &&
    !isHeldToItsBots(tab, messageId, 'unknown') &&
    [...turnInputs(tab, messageId)].every((id) =>
      sentByScopedCaller(tab.messages, id),
    )
  );
}

export function createDaemonProjectTurnTools(ports: {
  readonly owner: () =>
    | Pick<PipelineOwnerChannel, 'broker' | 'ownerSubscribed'>
    | undefined;
  readonly getRepository: () => TurnInputRepository | undefined;
  readonly turnStarter: DaemonTurnStarterReader;
  readonly toolsNamespace: string;
}): DaemonProjectTurnTools {
  const stateOf = async (
    { workspaceId, worktreeId, chatId }: WorkerAgentTurnScope,
    messageId: string,
  ): Promise<Awaited<ReturnType<ChatStateV2Repository['getState']>>> => {
    const scope = { projectId: workspaceId, worktreeId };
    const state = await runWorkflowScopeHostWork([scope], () => {
      const repository = ports.getRepository();
      return repository
        ? readStateWithTurnInputs(repository, scope, chatId, messageId)
        : undefined;
    });
    if (!state) throw new Error('The chat store is not ready.');
    return state;
  };
  const projectOrigins: DaemonProjectTurnTools['origins'] = async (
    scope,
    messageId,
  ) =>
    projectTurnOrigins(
      await stateOf(scope, messageId),
      scope.chatId,
      messageId,
    );
  const serving = (
    action: 'owner.bots.turnToolCheck' | 'owner.bots.turnHarnessCheck',
  ): ReturnType<typeof ports.owner> => {
    const owner = ports.owner();
    return owner?.broker.servesOwner(action, REQUIRED_REVISION[action])
      ? owner
      : undefined;
  };
  const ask = async (
    { scope, approvalMode }: Omit<ProjectTurn, 'messageId'>,
    { toolName, toolInput, toolUseId, cwd, signal }: ProjectToolCall,
    turn: BotTurnOrigins,
  ): Promise<string | null> => {
    const action = 'owner.bots.turnToolCheck';
    const owner = serving(action);
    if (!owner) throw new Error('The app cannot check this tool.');
    const params = BotToolCheckParamsSchema.parse({
      chat: {
        projectId: scope.workspaceId,
        worktreeId: scope.worktreeId,
        chatId: scope.chatId,
      },
      toolName,
      toolInput,
      toolUseId: toolUseId || null,
    });
    const answer = await raiseBotOwnerRequest(
      owner,
      {
        action,
        ...params,
        turn,
        approvalMode,
        ...(cwd !== undefined && { cwd }),
      },
      CHECK_DEADLINE_MS,
      signal,
    );
    if (answer.kind !== 'bots.turnToolCheck')
      throw new Error('Unexpected answer to a tool check.');
    return answer.refusal;
  };
  const check: DaemonProjectToolCheck = async (turn, call) => {
    const { chatId } = turn.scope;
    const state = await stateOf(turn.scope, turn.messageId);
    const named = sessionTurnOrigins(state, chatId, turn.messageId);
    return named.kind === 'set' &&
      named.origins.length === 0 &&
      onlyScopedCallersSent(state, chatId, turn.messageId)
      ? null
      : ask(turn, call, named);
  };
  const delegate = buildInjectedToolNamesForBrand({
    tools: { namespace: ports.toolsNamespace },
  }).claude.delegateTask;
  const holdsScopedInput: DaemonProjectTurnTools['holdsScopedInput'] = async (
    scope,
    messageId,
  ) => {
    const { tabsFile } = await stateOf(scope, messageId);
    const tab = tabsFile.tabs.find(({ id }) => id === scope.chatId);
    return (
      !tab ||
      tab.kind === 'file' ||
      [...turnInputs(tab, messageId)].some((id) =>
        sentByScopedCaller(tab.messages, id),
      )
    );
  };
  const unlimitedBy =
    (read: DaemonProjectTurnTools['origins']): DaemonDelegateStarterReader =>
    async (scope, messageId, harness) => {
      const starter = await ports.turnStarter(scope, messageId);
      if (
        mayUseChatTools(starter) ||
        starter === 'outside_event_held' ||
        isBotProjectId(scope.workspaceId)
      )
        return starter;
      try {
        if (await holdsScopedInput(scope, messageId)) return starter;
        const named = await read(scope, messageId);
        if (
          named.kind !== 'set' ||
          (named.origins.length > 0 && harness !== 'claude')
        )
          return starter;
        const refusal = await ask(
          { scope, approvalMode: 'ask' },
          { toolName: delegate, toolInput: {} },
          named,
        );
        return refusal === null ? 'ordinary' : starter;
      } catch {
        return starter;
      }
    };
  const heldToItsBots: DaemonProjectTurnTools['heldToItsBots'] = async (
    scope,
    messageId,
  ) => {
    if (!limitsProjectTurns(scope.workspaceId)) return false;
    const starter = await ports.turnStarter(scope, messageId);
    if (mayUseChatTools(starter)) return false;
    const { tabsFile } = await stateOf(scope, messageId);
    const tab = tabsFile.tabs.find(({ id }) => id === scope.chatId);
    return tab !== undefined && isHeldToItsBots(tab, messageId, starter);
  };
  const unrestricted = async (
    scope: WorkerAgentTurnScope,
    messageId: string,
  ): Promise<boolean> =>
    mayUseChatTools(await ports.turnStarter(scope, messageId));
  const ownOrigins: DaemonProjectTurnTools['origins'] = async (
    scope,
    messageId,
  ) =>
    earlierTurnOrigins(
      await stateOf(scope, messageId),
      scope.chatId,
      messageId,
    );
  const unlimitedStarter: DaemonTurnStarterReader = (scope, messageId) =>
    unlimitedBy(projectOrigins)(scope, messageId);
  return {
    check,
    holdsScopedInput,
    origins: async (scope, messageId) =>
      appToolBotOrigins(
        await stateOf(scope, messageId),
        scope.chatId,
        messageId,
      ),
    checkedOrigins: async (scope, messageId) => {
      const state = await stateOf(scope, messageId);
      return hasEmailOrDamagedSender(state, scope.chatId, messageId)
        ? { kind: 'floor' }
        : projectTurnOrigins(state, scope.chatId, messageId);
    },
    unlimitedStarter,
    heldToItsBots,
    canCheckTools: () =>
      serving('owner.bots.turnToolCheck')?.ownerSubscribed() === true,
    canLimitWholeTurn: () => {
      const owner = serving('owner.bots.turnHarnessCheck');
      return owner?.ownerSubscribed() === true;
    },
    wholeTurnLimit: async (
      { scope, messageId, approvalMode, harness, recordedSendersOnly },
      signal,
    ) => {
      if (recordedSendersOnly && !(await heldToItsBots(scope, messageId)))
        return undefined;
      if (
        !isWholeTurnAgent(harness) ||
        isBotProjectId(scope.workspaceId) ||
        (await unrestricted(scope, messageId))
      )
        return null;
      const turn = await ownOrigins(scope, messageId);
      if (turn.kind === 'set' && turn.origins.length === 0) return null;
      const action = 'owner.bots.turnHarnessCheck';
      const owner = serving(action);
      if (!owner) throw new Error('The app cannot check this turn.');
      const answer = await raiseBotOwnerRequest(
        owner,
        {
          action,
          chat: {
            projectId: scope.workspaceId,
            worktreeId: scope.worktreeId,
            chatId: scope.chatId,
          },
          harness,
          turn,
          approvalMode,
        },
        CHECK_DEADLINE_MS,
        signal,
      );
      if (answer.kind !== 'bots.turnHarnessCheck')
        throw new Error('Unexpected answer to a turn check.');
      if (answer.refusal !== null || !recordedSendersOnly)
        return answer.refusal;
      const state = await stateOf(scope, messageId);
      return hasEmailOrDamagedSender(state, scope.chatId, messageId)
        ? undefined
        : null;
    },
    delegateStarter: unlimitedBy(ownOrigins),
    followUpBots: async (scope, messageIds) => {
      const bots: BotModeOrigins[number][] = [];
      const newest = messageIds[messageIds.length - 1];
      if (messageIds.length === 0) throw new Error(BOTS_UNREAD);
      for (const id of messageIds) {
        const read = id === newest ? projectOrigins : ownOrigins;
        const starter = await unlimitedBy(read)(scope, id);
        if (mayUseChatTools(starter) || startsAsTyped(starter)) continue;
        const heldForUnreadBots = starter === 'outside_event_held';
        if (heldForUnreadBots) throw new Error(BOTS_UNREAD);
        const named = await read(scope, id);
        if (named.kind !== 'set' || named.origins.length === 0)
          throw new Error(BOTS_UNREAD);
        bots.push(...named.origins);
      }
      if (bots.length === 0) return undefined;
      const carried = carryBotModeOrigins(bots, undefined);
      if (!carried.ok) throw new Error(BOTS_UNREAD);
      return carried.origins;
    },
    delegateLimit: async (turn, call, kind) => {
      const { scope, messageId } = turn;
      const { chatId } = scope;
      if (isBotProjectId(scope.workspaceId)) return null;
      const started = await unrestricted(scope, messageId);
      if (started && kind === 'other') return null;
      const state = await stateOf(scope, messageId);
      if (!started) {
        const own = earlierTurnOrigins(state, chatId, messageId);
        const refusal = await ask(turn, call, own);
        if (refusal !== null) return refusal;
      }
      const newest = newestTurnMessageId(state, chatId);
      if (
        newest === undefined ||
        newest === messageId ||
        (await unrestricted(scope, newest))
      )
        return null;
      return ask(turn, call, projectTurnOrigins(state, chatId, newest));
    },
  };
}
