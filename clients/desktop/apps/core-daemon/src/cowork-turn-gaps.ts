import {
  isUnrecordedSender,
  messageOrigins,
  requestOrigins,
  UNPLACEABLE,
} from '@canopy/core-runtime/node/chat/state/services/chat-input-bot-origins';
import {
  BOT_MODE_ORIGINS_FLOOR,
  parseBotModeOrigins,
} from '@canopy/protocol/bots/bot-mode-origins';
import { watcherHoldsEgress } from '@canopy/protocol/bots/bot-triggers';
import type {
  CoreChatCoworkStarter,
  CoreChatCoworkTurnHost,
  WorkerAgentHarness,
} from '@canopy/protocol/canopy-core';
import { readAutoResumeMetadata } from '@canopy/protocol/remote-control/shell';
import type { ChatTab } from './chat-turn-dispatch-match';
import type { DaemonTurnToolKey } from './chat-turn-instructions';
import { knownNotByPerson } from './chat-turn-source';
import {
  chatTurnStarter,
  isSchedulesSend,
  mayUseChatTools,
  requestStarter,
  resumedBy,
  type DaemonTurnStarter,
} from './chat-turn-starter';
import { isWholeTurnAgent } from './whole-turn-agents';

interface AgentGaps {
  readonly tools: readonly DaemonTurnToolKey[];
  readonly rest: readonly string[];
}

interface CoworkTurnGaps {
  readonly agents: Readonly<Record<WorkerAgentHarness, AgentGaps>>;
  readonly otherStarters: Readonly<
    Record<WorkerAgentHarness, readonly string[]>
  >;
}

export const COWORK_TURN_GAPS: CoworkTurnGaps = {
  agents: {
    claude: {
      tools: [],
      rest: [],
    },
    codex: {
      tools: [],
      rest: [],
    },
    cursor: {
      tools: [],
      rest: [],
    },
    copilot: {
      tools: [],
      rest: [],
    },
    opencode: {
      tools: [],
      rest: [],
    },
    antigravity: {
      tools: [],
      rest: [],
    },
  },
  otherStarters: {
    claude: [],
    codex: [],
    cursor: [],
    copilot: [],
    opencode: [],
    antigravity: [],
  },
};

export function coworkTurnHost(turn: {
  readonly agent: WorkerAgentHarness | null;
  readonly starter: DaemonTurnStarter;
  readonly canBeLimited?: boolean;
}): CoreChatCoworkTurnHost {
  if (turn.agent === null) return 'main';
  const { tools, rest } = COWORK_TURN_GAPS.agents[turn.agent];
  if (tools.length > 0 || rest.length > 0) return 'main';
  if (turn.starter === 'ordinary') return 'worker';
  return COWORK_TURN_GAPS.otherStarters[turn.agent].length === 0 &&
    turn.canBeLimited === true
    ? 'worker'
    : 'main';
}

export function namedCoworkStarter(
  startedBy: CoreChatCoworkStarter | undefined,
): Pick<Parameters<typeof coworkTurnHost>[0], 'starter' | 'canBeLimited'> {
  if (!startedBy) return { starter: 'ordinary' };
  if (startedBy.kind === 'watcher')
    return { starter: 'unknown', canBeLimited: true };
  const named = parseBotModeOrigins(startedBy.botModeOrigins);
  return {
    starter: 'bot',
    canBeLimited: named.kind === 'set' && named.origins.length > 0,
  };
}

type WholeTurnLimitCheck = (() => boolean) | undefined;

const cannotLimitBots = (
  agent: WorkerAgentHarness | null,
  canLimitWholeTurn: WholeTurnLimitCheck,
): boolean =>
  agent === null ||
  COWORK_TURN_GAPS.otherStarters[agent].length > 0 ||
  (isWholeTurnAgent(agent) && canLimitWholeTurn?.() !== true);

export function coworkStartRefused(
  tab: ChatTab,
  messageId: string,
  agent: WorkerAgentHarness | null,
  canLimitWholeTurn?: WholeTurnLimitCheck,
): boolean {
  const starter = chatTurnStarter(tab, messageId);
  if (mayUseChatTools(starter)) return false;
  const message = tab.messages.find(({ id }) => id === messageId);
  return (
    !message ||
    ((starter === 'bot' || messageOrigins(message) === null) &&
      cannotLimitBots(agent, canLimitWholeTurn))
  );
}

interface CoworkRow {
  readonly starter?: DaemonTurnStarter;
  readonly scoped?: true;
  readonly request?: object;
  readonly remoteBridge?: unknown;
  readonly pairedSender?: unknown;
}

const SENT_FIELDS = [
  'projectId',
  'worktreeId',
  'chatId',
  'userMessageId',
  'text',
] as const;

type SavedSend = NonNullable<Parameters<typeof requestOrigins>[0]>;

const isSavedSend = (request: object): request is SavedSend =>
  SENT_FIELDS.every((key) => typeof Reflect.get(request, key) === 'string');

const names = (request: object, key: string): boolean =>
  Reflect.get(request, key) !== undefined;

const isResumeSend = (request: object): boolean =>
  names(request, 'autoResume') || names(request, 'resumesInterruptedTurn');

const SENT_BY_SOMEONE_ELSE = [
  'agentSent',
  'agentSenderProvenance',
  'botModeOrigins',
  'botModeOriginsUnrecorded',
  'delegationNoticeBatchId',
  'managedDelegationDeliveryId',
  'watcherDeliveryId',
  'watcherFired',
  'watcherPartSnapshots',
] as const;

const resumedMessage = (request: object): string | undefined =>
  readAutoResumeMetadata(Reflect.get(request, 'autoResume'))
    ?.resumesUserMessageId;

const namesItsStart = (request: object): boolean =>
  resumedMessage(request) !== undefined &&
  !SENT_BY_SOMEONE_ELSE.some((key) => names(request, key));

function withItsEmail({
  watcherFired,
  watcherPartSnapshots = [],
}: SavedSend): MessageRecord['watcherFired'] {
  const emails = watcherPartSnapshots
    .filter(watcherHoldsEgress)
    .map(({ kind, text }) => ({ kind, text }));
  const [first] = emails;
  return (
    first && {
      kind: watcherFired?.kind ?? first.kind,
      combinedWatchers: [...(watcherFired?.combinedWatchers ?? []), ...emails],
    }
  );
}

export function coworkRowStarter(
  tab: ChatTab,
  { starter = 'unknown', request }: CoworkRow,
): DaemonTurnStarter {
  if (
    starter !== 'unknown' ||
    !request ||
    !isResumeSend(request) ||
    SENT_BY_SOMEONE_ELSE.some((key) => names(request, key))
  )
    return starter;
  const resumed = resumedMessage(request);
  return resumed !== undefined && chatTurnStarter(tab, resumed) === 'ordinary'
    ? 'ordinary'
    : 'unknown';
}

export function coworkMessageGetsSecrets(
  tab: ChatTab,
  messageId: string,
): boolean {
  const goesOnWith = new Set([messageId]);
  for (const id of goesOnWith)
    for (const resumed of resumedBy(tab, id)) goesOnWith.add(resumed);
  return (
    chatTurnStarter(tab, messageId) === 'ordinary' &&
    ![...goesOnWith].some((sent) =>
      knownNotByPerson(tab.messages.find(({ id }) => id === sent)),
    )
  );
}

export function coworkRowGetsSecrets(
  tab: ChatTab,
  row: CoworkRow & {
    readonly automationRun?: boolean;
    readonly manualResume?: boolean;
  },
): boolean {
  if (
    coworkRowStarter(tab, row) !== 'ordinary' ||
    (row.automationRun === true && row.manualResume !== true)
  )
    return false;
  const { request } = row;
  if (!request) return true;
  const resumed = resumedMessage(request);
  return (
    !SENT_BY_SOMEONE_ELSE.some(
      (key) => key !== 'botModeOrigins' && names(request, key),
    ) &&
    (resumed === undefined || coworkMessageGetsSecrets(tab, resumed))
  );
}

export function rowGetsServerValues(
  tab: ChatTab,
  row: Parameters<typeof coworkRowGetsSecrets>[1] & {
    readonly agentSend?: unknown;
  },
): boolean {
  const { automationRun, agentSend, starter } = row;
  if (automationRun !== true) return coworkRowGetsSecrets(tab, row);
  return (
    starter === 'ordinary' &&
    (agentSend === undefined || isSchedulesSend(agentSend))
  );
}

export function queuedCoworkTurnHost(
  tab: ChatTab,
  agent: WorkerAgentHarness | null,
  row: CoworkRow,
): CoreChatCoworkTurnHost {
  const { request, scoped } = row;
  if (
    request &&
    Reflect.get(request, 'remoteInput') === true &&
    row.pairedSender === undefined &&
    row.remoteBridge === undefined
  )
    return 'main';
  return coworkTurnHost({
    agent,
    starter: coworkRowStarter(tab, row),
    canBeLimited:
      scoped !== true && request !== undefined && isSavedSend(request),
  });
}

type MessageRecord = Pick<
  ChatTab['messages'][number],
  'botModeOrigins' | 'botModeOriginsUnrecorded' | 'watcherFired'
>;

function isUnreadAgents({
  userMessageId: id,
  agentSent,
  agentSenderProvenance,
}: SavedSend): boolean {
  return (
    messageOrigins({ id, agentSent }) === null &&
    !isUnrecordedSender(agentSenderProvenance)
  );
}

export function coworkMessageRecord(
  tab: ChatTab,
  request: object,
): MessageRecord | undefined {
  const starter = requestStarter(request);
  if (coworkRowStarter(tab, { starter, request }) === 'ordinary')
    return undefined;
  const floor = { botModeOrigins: BOT_MODE_ORIGINS_FLOOR } as const;
  if (isResumeSend(request) && !names(request, 'botModeOrigins'))
    return namesItsStart(request) ? undefined : floor;
  if (
    !isSavedSend(request) ||
    watcherHoldsEgress(Reflect.get(request, 'watcherFired'))
  )
    return floor;
  const watcherFired = withItsEmail(request);
  if (watcherFired) return { ...floor, watcherFired };
  const origins = requestOrigins(request);
  if (origins === null || origins === UNPLACEABLE) return floor;
  if (origins.length > 0) return undefined;
  return isUnreadAgents(request) ? floor : { botModeOriginsUnrecorded: true };
}

export function coworkResumeStaysInApp(
  tab: ChatTab,
  agent: WorkerAgentHarness | null,
  request: object,
  canLimitWholeTurn?: WholeTurnLimitCheck,
): boolean {
  return (
    isResumeSend(request) &&
    cannotLimitBots(agent, canLimitWholeTurn) &&
    coworkRowStarter(tab, { request }) !== 'ordinary'
  );
}
