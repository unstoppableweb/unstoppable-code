import {
  chatInputOrigins,
  messageOrigins,
  requestOrigins,
} from '@canopy/core-runtime/node/chat/state/services/chat-input-delivery-state';
import {
  asTurnOrigins,
  lastTurnForOrigins,
  tabHoldsEgress,
  TURN_BOT_MODE_EGRESS_HELD,
  TURN_BOT_MODE_FLOOR,
  turnBotModeOrigins,
  type TurnBotModeOrigins,
  type TurnOriginsRuntime,
} from '@canopy/core-runtime/node/chat/state/services/turn-bot-origins';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type {
  BotTurnOrigins,
  WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import { watcherHoldsEgress } from '@canopy/protocol/bots/bot-triggers';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isSlackAmbientMessageId } from '@canopy/protocol/remote-control/channels';
import { readAutoResumeMetadata } from '@canopy/protocol/remote-control/shell';
import { parseToolMessageSender } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import { ChatTurnLaunchAttemptsView } from './chat-host-ports';
import { isWorkflowAssistantProject } from './chat-host-workflow-scopes';
import {
  chatTurnStarter,
  type DaemonTurnStarter,
  isResume,
  isScheduledMessage,
  readStateWithTurnInputs,
  type TurnInputRepository,
  requestStarter,
  turnInputs,
} from './chat-turn-starter';

export interface DaemonBotTurn {
  readonly origins: BotTurnOrigins;
  readonly ambient: boolean;
  readonly personInputs: readonly string[] | null;
  readonly unknown?: true;
}

export type DaemonBotTurnReader = (
  scope: WorkerAgentTurnScope,
  messageId: string,
) => Promise<DaemonBotTurn>;

type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;

const UNKNOWN_TURN = Object.freeze<DaemonBotTurn>({
  origins: { kind: 'floor', egress: 'held' },
  ambient: true,
  personInputs: null,
  unknown: true,
});

type ChatTab = ChatState['tabsFile']['tabs'][number];

const PERSON_INPUTS_MAX = 1_024;

function isPersonsRow(tab: ChatTab, id: string): boolean {
  const row = tab.inputDelivery?.rows.find((each) => each.id === id);
  const sent = row?.payload;
  return (
    row !== undefined &&
    sent !== undefined &&
    (row.origin === undefined || row.origin === 'desktop') &&
    (sent.initiationSource === undefined || sent.initiationSource === 'user') &&
    [
      sent.agentSent,
      sent.agentSenderProvenance,
      sent.watcherFired,
      sent.watcherDeliveryId,
      sent.managedDelegationDeliveryId,
      sent.autoResume,
      sent.remoteInput,
      sent.hiddenContext,
    ].every((fact) => fact === undefined)
  );
}

function personInputsOf(
  tab: ChatTab,
  inputs: ReadonlySet<string>,
): readonly string[] | null {
  const ids = [...inputs];
  return ids.length <= PERSON_INPUTS_MAX &&
    ids.every((id) => {
      const message = tab.messages.find((each) => each.id === id);
      if (!message) return isPersonsRow(tab, id);
      return (
        message.role === 'user' &&
        message.userMessageSource === 'human' &&
        message.agentSent === undefined &&
        message.remoteInput === undefined &&
        message.watcherFired === undefined &&
        message.autoResume === undefined
      );
    })
    ? ids
    : null;
}

const holdsTurnOf = (
  runtime: TurnOriginsRuntime | undefined,
  messageId: string,
): boolean =>
  [
    runtime?.activeTurn?.userMessageId,
    ...[runtime?.turn?.current, lastTurnForOrigins(runtime)].flatMap(
      (record) => [record?.userMessageId, ...(record?.inputIds ?? [])],
    ),
  ].includes(messageId);

const stated = (origins: TurnBotModeOrigins): BotTurnOrigins =>
  origins.kind === 'set'
    ? { kind: 'set', origins: [...origins.origins] }
    : origins;

const namesNobody = (tab: ChatTab, id: string): boolean => {
  const message = tab.messages.find((each) => each.id === id);
  return (
    isScheduledMessage(tab, id) &&
    message?.botModeOrigins === undefined &&
    message?.botModeOriginsUnrecorded === undefined
  );
};

type StoredTurns = Pick<ChatState, 'tabsFile' | 'runtimeByChatId'>;

export const limitsProjectTurns = (projectId: string): boolean =>
  !isBotProjectId(projectId) && !isWorkflowAssistantProject(projectId);

const SAVED_SENDER_FIELDS = [
  'agentSenderProvenance',
  'botModeOrigins',
  'botModeOriginsUnrecorded',
  'watcherFired',
] as const;

function namesItsSender(sent: object): boolean {
  const agentSent: unknown = Reflect.get(sent, 'agentSent');
  const byAnotherChat =
    agentSent !== undefined && parseToolMessageSender(agentSent) === null;
  return (
    byAnotherChat ||
    SAVED_SENDER_FIELDS.some((key) => Reflect.get(sent, key) !== undefined)
  );
}

function savedSends(
  tab: ChatTab,
  id: string,
): NonNullable<ChatTab['inputDelivery']>['rows'][number]['payload'][] {
  const row = tab.inputDelivery?.rows.find((each) => each.id === id);
  return [
    row?.payload,
    ...(row?.attempts.map((each) => each.payloadSnapshot) ?? []),
  ].filter((sent) => sent !== undefined);
}

function recordsItsSender(tab: ChatTab, messageId: string): boolean {
  return [...turnInputs(tab, messageId)].some((id) => {
    const message = tab.messages.find((each) => each.id === id);
    const scheduled = isScheduledMessage(tab, id);
    return [...(message ? [message] : []), ...savedSends(tab, id)].some(
      (sent) =>
        namesItsSender(scheduled ? { ...sent, agentSent: undefined } : sent),
    );
  });
}

export function isHeldToItsBots(
  tab: ChatTab,
  messageId: string,
  starter: DaemonTurnStarter,
): boolean {
  return (
    starter === 'bot' ||
    (starter === 'unknown' && recordsItsSender(tab, messageId))
  );
}

const NOT_RECORDED = { botModeOriginsUnrecorded: true } as const;

export function hasEmailOrDamagedSender(
  { tabsFile }: Pick<StoredTurns, 'tabsFile'>,
  chatId: string,
  messageId: string,
): boolean {
  const tab = tabsFile.tabs.find(({ id }) => id === chatId);
  if (!tab || tab.kind === 'file') return true;
  return [...turnInputs(tab, messageId)].some((id) => {
    const message = tab.messages.find((each) => each.id === id);
    const row = tab.inputDelivery?.rows.find((each) => each.id === id);
    if (!message && !row) return true;
    const sends = savedSends(tab, id);
    return (
      [message, ...sends].some((sent) =>
        watcherHoldsEgress(sent?.watcherFired),
      ) ||
      (message !== undefined &&
        messageOrigins({ ...message, ...NOT_RECORDED }) === null) ||
      sends.some(
        (sent) => requestOrigins({ ...sent, ...NOT_RECORDED }) === null,
      )
    );
  });
}

export const isSendHeldToItsBots = (
  sent: object,
  starter: DaemonTurnStarter,
): boolean =>
  starter === 'bot' || (starter === 'unknown' && namesItsSender(sent));

export function resumesHeldTurn(
  tab: ChatTab,
  request: object,
  delegateSent: (messageId: string) => boolean,
): boolean {
  const resumed = readAutoResumeMetadata(
    Reflect.get(request, 'autoResume'),
  )?.resumesUserMessageId;
  return (
    resumed !== undefined &&
    isHeldToItsBots(tab, resumed, chatTurnStarter(tab, resumed, delegateSent))
  );
}

export const isRequestHeldToItsBots = (
  projectId: string,
  tab: ChatTab,
  request: object,
  delegateSent: (messageId: string) => boolean,
): boolean =>
  limitsProjectTurns(projectId) &&
  (resumesHeldTurn(tab, request, delegateSent) ||
    isSendHeldToItsBots(request, requestStarter(request)));

export function newestTurnMessageId(
  { runtimeByChatId }: StoredTurns,
  chatId: string,
): string | undefined {
  const { activeTurn, turn } = runtimeByChatId[chatId] ?? {};
  const ran = turn?.current ?? turn?.lastEnded;
  return activeTurn?.userMessageId ?? ran?.userMessageId ?? ran?.inputIds?.[0];
}

export const projectTurnOrigins = (
  state: StoredTurns,
  chatId: string,
  messageId: string,
): BotTurnOrigins =>
  originsIn(state, chatId, messageId, state.runtimeByChatId[chatId]);

export function appToolBotOrigins(
  state: StoredTurns,
  chatId: string,
  messageId: string,
): BotTurnOrigins {
  const runtime = state.runtimeByChatId[chatId];
  const active =
    runtime?.activeTurn?.userMessageId ?? runtime?.turn?.current?.userMessageId;
  const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
  if (active !== messageId || !tab || chatTurnStarter(tab, messageId) !== 'bot')
    return UNKNOWN_TURN.origins;
  const turn = turnBotModeOrigins(runtime, tab);
  if (turn.kind !== 'set' || turn.unrecorded || turn.origins.length === 0)
    return UNKNOWN_TURN.origins;
  for (const id of turnInputs(tab, messageId)) {
    const message = tab.messages.find((each) => each.id === id);
    if (!message && id !== messageId) continue;
    if (message?.role !== 'user' || isResume(tab, id) || namesNobody(tab, id))
      return UNKNOWN_TURN.origins;
    const named = messageOrigins(message);
    if (!named || !named.every((bot) => turn.origins.includes(bot)))
      return UNKNOWN_TURN.origins;
  }
  return stated(turn);
}

export const earlierTurnOrigins = (
  state: StoredTurns,
  chatId: string,
  messageId: string,
): BotTurnOrigins =>
  originsIn(state, chatId, messageId, {
    activeTurn: { userMessageId: messageId, startedAt: 0 },
  });

export const sessionTurnOrigins = (
  state: StoredTurns,
  chatId: string,
  messageId: string,
): BotTurnOrigins =>
  holdsTurnOf(state.runtimeByChatId[chatId], messageId)
    ? projectTurnOrigins(state, chatId, messageId)
    : earlierTurnOrigins(state, chatId, messageId);

function originsIn(
  { tabsFile }: StoredTurns,
  chatId: string,
  messageId: string,
  runtime: TurnOriginsRuntime | undefined,
): BotTurnOrigins {
  const tab = tabsFile.tabs.find(({ id }) => id === chatId);
  if (!tab || tab.kind === 'file' || !holdsTurnOf(runtime, messageId))
    return stated(TURN_BOT_MODE_EGRESS_HELD);
  const floor = tabHoldsEgress(tab)
    ? TURN_BOT_MODE_EGRESS_HELD
    : TURN_BOT_MODE_FLOOR;
  const inputs = [...turnInputs(tab, messageId)];
  const byEmail = inputs.some((id) =>
    watcherHoldsEgress(
      tab.messages.find((each) => each.id === id)?.watcherFired,
    ),
  );
  if (byEmail) return stated(TURN_BOT_MODE_EGRESS_HELD);
  const appReadsNoBots = inputs.some((id) => isResume(tab, id));
  if (appReadsNoBots) return stated(floor);
  const turn = turnBotModeOrigins(runtime, tab, {
    withoutActingBot: true,
    everyInputRead: true,
  });
  if (turn.kind === 'floor') return stated(turn);
  if (!inputs.some((id) => namesNobody(tab, id))) return stated(turn);
  const chat = chatInputOrigins({
    rows: tab.inputDelivery?.rows ?? [],
    queued: [],
    messages: tab.messages,
  });
  const whole = asTurnOrigins(chat && [...turn.origins, ...chat]);
  return stated(whole.kind === 'floor' ? floor : whole);
}

function asRunning(
  runtime: TurnOriginsRuntime | undefined,
  messageId: string,
): TurnOriginsRuntime {
  const startedAt = Date.now();
  return {
    activeTurn: { userMessageId: messageId, startedAt },
    ...(runtime?.turn && {
      turn: {
        ...runtime.turn,
        current: {
          id: `starting:${messageId}`,
          origin: 'user',
          userMessageId: messageId,
          startedAtMs: startedAt,
          pauses: [],
        },
      },
    }),
  };
}

export function daemonBotTurn(
  state: Pick<ChatState, 'tabsFile' | 'runtimeByChatId'>,
  chatId: string,
  messageId: string,
  launching = false,
): DaemonBotTurn {
  const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
  if (!tab || tab.kind === 'file') return UNKNOWN_TURN;
  const runtime = state.runtimeByChatId[chatId];
  const inputs = turnInputs(tab, messageId);
  const running = holdsTurnOf(runtime, messageId);
  const starts =
    !running &&
    launching &&
    [...tab.messages, ...(tab.inputDelivery?.rows ?? [])].some(
      ({ id }) => id === messageId,
    );
  const placed = running || starts;
  const origins = placed
    ? turnBotModeOrigins(starts ? asRunning(runtime, messageId) : runtime, tab)
    : TURN_BOT_MODE_EGRESS_HELD;
  return {
    origins: stated(origins),
    personInputs: placed ? personInputsOf(tab, inputs) : null,
    ambient: [...inputs].some((id) => isSlackAmbientMessageId(id)),
    ...(!placed && { unknown: true as const }),
  };
}

const LAUNCHED_STATES: ReadonlySet<unknown> = new Set(['claimed', 'accepted']);

export function createDaemonBotTurnReader(
  getRepository: () =>
    | (TurnInputRepository &
        Pick<ChatStateV2Repository, 'getTurnLaunchAttempts'>)
    | undefined,
): DaemonBotTurnReader {
  return async ({ workspaceId, worktreeId, chatId }, messageId) => {
    const repository = getRepository();
    const scope = { projectId: workspaceId, worktreeId };
    if (!repository) return UNKNOWN_TURN;
    const state = await readStateWithTurnInputs(
      repository,
      scope,
      chatId,
      messageId,
    ).catch(() => undefined);
    if (!state) return UNKNOWN_TURN;
    const turn = daemonBotTurn(state, chatId, messageId);
    if (turn.unknown !== true) return turn;
    const launching = await repository
      .getTurnLaunchAttempts(scope)
      .then((stored) => {
        const view = new ChatTurnLaunchAttemptsView(stored, 0);
        const record = view.forMessage(chatId, messageId);
        return (
          record?.claim !== undefined &&
          record.claim.host === undefined &&
          LAUNCHED_STATES.has(record.state)
        );
      })
      .catch(() => false);
    return launching ? daemonBotTurn(state, chatId, messageId, true) : turn;
  };
}
