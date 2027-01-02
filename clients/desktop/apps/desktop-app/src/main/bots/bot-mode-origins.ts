import type { AppAdvisorAction } from '@canopy/desktop-shared/types';
import type {
  ChatSendMessageRequest,
  PersistedChatTab,
} from '@canopy/agent-transcript/chat-state/types';
import {
  BOT_MODE_ORIGINS_FLOOR,
  carryBotModeOrigins,
  parseBotModeOrigins,
  type BotModeOrigins,
  type RoutedBotModeOrigins,
  type StoredBotModeOrigins,
} from '@canopy/protocol/bots/bot-mode-origins';
import type { BotTurnOrigins } from '@canopy/protocol/canopy-core';
import { botIdForProjectId, type BotId } from '@canopy/protocol/chat-targets';
import { requestHoldsEgress } from '@canopy/agent-transcript/chat-state/input-egress';
import {
  isUnrecordedRequest,
  messageOrigins,
  requestOrigins,
  storedOrigins,
  UNPLACEABLE,
} from '@canopy/core-runtime/node/chat/state/services/chat-input-delivery-state';
import {
  asTurnOrigins,
  tabHoldsEgress,
  TURN_BOT_MODE_EGRESS_HELD,
  TURN_BOT_MODE_FLOOR,
  turnBotModeOrigins,
  type PlacedOrigins,
  type TurnBotModeOrigins,
  type TurnOriginsRuntime,
} from '@canopy/core-runtime/node/chat/state/services/turn-bot-origins';
import { watcherHoldsEgress } from '@canopy/protocol/bots/bot-triggers';
import { isSlackAmbientMessageId } from '@canopy/protocol/remote-control/channels';
import {
  daemonStatedOrigins,
  daemonStatesNoBots,
  daemonStatesPersonsTurn,
} from '../approvals/stated-daemon-turns';
import {
  asOneSend,
  readRepeatingWhileBusy,
} from '../canopy-runtime/service-overload-repeat';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { isBotModesEnabled } from './bot-modes-rollout';

export { requestHoldsEgress };
export {
  TURN_BOT_MODE_EGRESS_HELD,
  TURN_BOT_MODE_FLOOR,
  turnBotModeOrigins,
  type TurnBotModeOrigins,
  type TurnOriginsRuntime,
};

export interface TurnOriginsChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface BotModeCaller {
  readonly projectId: string;
  readonly chatTurn: boolean;
}

export function turnDecides(caller: BotModeCaller): 'bot' | 'turn' | 'none' {
  if (botIdForProjectId(caller.projectId) !== null) return 'bot';
  return caller.chatTurn ? 'turn' : 'none';
}

export function requestTurnBotModeOrigins(
  request: ChatSendMessageRequest,
): TurnBotModeOrigins {
  const origins = requestOrigins(request);
  return asTurnOrigins(
    origins === UNPLACEABLE ? null : origins,
    isUnrecordedRequest(request),
  );
}

export function stampedBotModeOrigins(value: unknown): TurnBotModeOrigins {
  return asTurnOrigins(storedOrigins(value));
}

export function botModeOriginsStamp(
  turn: TurnBotModeOrigins,
  actingBot: BotId | null,
): StoredBotModeOrigins {
  if (turn.kind === 'floor') return BOT_MODE_ORIGINS_FLOOR;
  const carried = carryBotModeOrigins(turn.origins, actingBot ?? undefined);
  return carried.ok ? carried.origins : BOT_MODE_ORIGINS_FLOOR;
}

export async function readBotModeOriginsStamp(
  chat: TurnOriginsChat & BotModeCaller,
): Promise<StoredBotModeOrigins | undefined> {
  if (turnDecides(chat) === 'none') return undefined;
  const actingBot = botIdForProjectId(chat.projectId);
  if (actingBot === null && !isBotModesEnabled()) return undefined;
  const turn = await readTurnBotModeOrigins({
    projectId: chat.projectId,
    worktreeId: chat.worktreeId,
    chatId: chat.chatId,
  });
  if (actingBot === null && turn.kind === 'set' && turn.origins.length === 0)
    return undefined;
  return botModeOriginsStamp(turn, actingBot);
}

function placedHostedOrigins(
  requests: readonly ChatSendMessageRequest[],
): (PlacedOrigins & { readonly placed: boolean }) | null {
  if (requests.length === 0) return null;
  let placed = true;
  const union: BotId[] = [];
  for (const request of requests) {
    if (
      request.resumesInterruptedTurn === true ||
      request.autoResume !== undefined
    )
      return null;
    const origins = requestOrigins(request);
    if (origins === null) return null;
    if (origins === UNPLACEABLE) placed = false;
    else union.push(...origins);
  }
  return {
    origins: union,
    unrecorded: requests.some(isUnrecordedRequest),
    placed,
  };
}

function hostedWithoutActingBot(
  { projectId }: TurnOriginsChat,
  deps: TurnOriginsReadDeps,
): boolean {
  return botIdForProjectId(projectId.toLowerCase()) === null && deps.enabled();
}

async function hostedTurnBotModeOrigins(
  chat: TurnOriginsChat,
  requests: readonly ChatSendMessageRequest[],
  deps: TurnOriginsReadDeps,
): Promise<TurnBotModeOrigins> {
  const own = placedHostedOrigins(requests);
  if (own === null) return TURN_BOT_MODE_FLOOR;
  if (own.placed) return asTurnOrigins(own.origins, own.unrecorded);
  if (!deps.hostedChatOrigins || !hostedWithoutActingBot(chat, deps))
    return TURN_BOT_MODE_FLOOR;
  const stamped = await deps.hostedChatOrigins(chat);
  return asTurnOrigins(stamped && [...own.origins, ...stamped], true);
}

export interface TurnOriginsReadDeps {
  readonly enabled: () => boolean;
  readonly floorHoldsEgress?: (chat: TurnOriginsChat) => Promise<boolean>;
  readonly load: (chat: TurnOriginsChat) => Promise<{
    readonly runtime: TurnOriginsRuntime | undefined;
    readonly tab: PersistedChatTab | undefined;
  }>;
  readonly hosted?: (
    chat: TurnOriginsChat,
  ) => Promise<readonly ChatSendMessageRequest[] | undefined | null>;
  readonly hostedChatOrigins?: (
    chat: TurnOriginsChat,
  ) => Promise<readonly BotId[] | null>;
}

const TURN_ORIGINS_READ_DEPS: TurnOriginsReadDeps = {
  enabled: () => isBotModesEnabled(),
  hosted: async (chat) => {
    const { isChatStateConstructionAdmitted } =
      await import('../services/chat-state-construction-gate');
    if (isChatStateConstructionAdmitted()) return null;
    const { mainHostedTurnInputs } =
      await import('../canopy-runtime/daemon-chat-provider-event-route');
    return mainHostedTurnInputs(chat);
  },
  hostedChatOrigins: (chat) => asOneSend(() => daemonChatOrigins(chat)),
  load: async (chat) => {
    const { getChatStateService } =
      await import('../services/chat-state-service');
    const service = getChatStateService();
    const live = service.getTurnState(chat);
    const { tab, runtime } = await service.getChatTabAndRuntime(chat);
    return {
      runtime: { activeTurn: runtime?.activeTurn, turn: live ?? runtime?.turn },
      tab,
    };
  },
  floorHoldsEgress: async (chat) => {
    try {
      return !(await mainOwnsChats()) && (await readTabHoldsEgress(chat));
    } catch {
      return true;
    }
  },
};

async function mainOwnsChats(): Promise<boolean> {
  const { isChatStateConstructionAdmitted } =
    await import('../services/chat-state-construction-gate');
  return isChatStateConstructionAdmitted();
}

export async function readTurnBotModeOrigins(
  chat: TurnOriginsChat,
  deps: TurnOriginsReadDeps = TURN_ORIGINS_READ_DEPS,
): Promise<TurnBotModeOrigins> {
  const turn = await readPlacedTurn(chat, deps);
  return turn.kind === 'floor' &&
    turn.egress === undefined &&
    (await deps.floorHoldsEgress?.(chat)) === true
    ? TURN_BOT_MODE_EGRESS_HELD
    : turn;
}

async function readPlacedTurn(
  chat: TurnOriginsChat,
  deps: TurnOriginsReadDeps,
): Promise<TurnBotModeOrigins> {
  try {
    const stated = daemonStatedOrigins(chat);
    if (stated)
      return stated.kind === 'set'
        ? asTurnOrigins(stated.origins, true)
        : stated;
    const hosted = await deps.hosted?.(chat);
    if (hosted !== null && deps.hosted)
      return hosted
        ? await hostedTurnBotModeOrigins(chat, hosted, deps)
        : daemonStatesNoBots(chat)
          ? asTurnOrigins([])
          : TURN_BOT_MODE_FLOOR;
    const { runtime, tab } = await deps.load(chat);
    const withoutActingBot =
      botIdForProjectId(chat.projectId) === null && deps.enabled();
    return turnBotModeOrigins(runtime, tab, { withoutActingBot });
  } catch {
    return TURN_BOT_MODE_FLOOR;
  }
}

async function mainTabHoldsEgress(chat: TurnOriginsChat): Promise<boolean> {
  const { getChatStateService } =
    await import('../services/chat-state-service');
  const { tab } = await getChatStateService().getChatTabAndRuntime(chat);
  return tab !== undefined && tabHoldsEgress(tab);
}

const EGRESS_SCAN_MAX_PAGES = 40;
const EGRESS_SCAN_OVERLAP = 50;

type EgressMemory = 'held' | { readonly from: number; readonly to: number };
const egressMemory = new Map<string, EgressMemory>();
const EGRESS_MEMORY_MAX_CHATS = 256;

function rememberEgress(key: string, found: EgressMemory): void {
  const kept = egressMemory.get(key) === 'held' ? 'held' : found;
  egressMemory.delete(key);
  egressMemory.set(key, kept);
  const [oldest] = egressMemory.keys();
  if (egressMemory.size > EGRESS_MEMORY_MAX_CHATS && oldest !== undefined)
    egressMemory.delete(oldest);
}

export function resetTabEgressMemoryForTests(): void {
  egressMemory.clear();
}

interface EgressReadOptions {
  readonly askOnce?: true;
}

async function daemonTabHoldsEgress(
  chat: TurnOriginsChat,
  { askOnce }: EgressReadOptions,
): Promise<boolean> {
  const ask = <T>(query: () => Promise<T>): Promise<T> =>
    askOnce ? query() : readRepeatingWhileBusy(query);
  const [{ getDesktopCanopyRuntime }, { desktopChatReader }] =
    await Promise.all([
      import('../canopy-runtime/desktop-runtime-access'),
      import('../canopy-runtime/desktop-runtime-identity'),
    ]);
  const runtime = getDesktopCanopyRuntime();
  const caller = desktopChatReader('bot-tab-egress');
  const { chatId } = chat;
  const scope = { workspaceId: chat.projectId, worktreeId: chat.worktreeId };
  const { tabs, archives } = await ask(() =>
    runtime.query('core.chat.snapshot.get', { scope, chatId }, { caller }),
  );
  const tab = tabs.items.find((item) => item.chatId === chatId);
  if (tab === undefined) {
    if (archives.some((archive) => archive.chatId === chatId))
      throw new Error('An archived chat does not say what reached it.');
    return false;
  }
  if (tab.facts?.inputsHoldEgress === undefined)
    throw new Error("The host doesn't say what reached this chat.");
  if (tab.facts.inputsHoldEgress) return true;
  const key = JSON.stringify([
    chat.projectId,
    chat.worktreeId,
    chatId,
    tab.createdAt,
  ]);
  let known = egressMemory.get(key);
  if (known === 'held') return true;
  let before: number | undefined;
  let to: number | undefined;
  for (let read = 0; read < EGRESS_SCAN_MAX_PAGES; read += 1) {
    const page = await ask(() =>
      runtime.query(
        'core.chat.transcript.page',
        {
          scope: { ...scope, chatId },
          ...(before === undefined ? {} : { before }),
        },
        { caller },
      ),
    );
    if (page.messages.some((each) => watcherHoldsEgress(each.watcherFired))) {
      rememberEgress(key, 'held');
      return true;
    }
    to ??= page.totalMessages;
    if (known && known.to > to) known = undefined;
    let from = page.before ?? 0;
    if (before !== undefined && from >= before)
      throw new Error("The chat's transcript pages do not go back.");
    if (known && from <= known.to - EGRESS_SCAN_OVERLAP)
      from = Math.min(from, known.from);
    before = from;
    if (from === 0) break;
  }
  if (before === undefined || to === undefined)
    throw new Error("The chat's transcript was not read.");
  rememberEgress(key, { from: before, to });
  if (before > 0)
    throw new Error("The chat's transcript was not read to its start yet.");
  return false;
}

export async function daemonChatTurnOrigins(
  chat: TurnOriginsChat,
): Promise<BotTurnOrigins> {
  const origins = await asOneSend(() => daemonChatOrigins(chat)).catch(
    () => null,
  );
  return origins === null
    ? { kind: 'floor' }
    : { kind: 'set', origins: [...origins] };
}

async function daemonChatOrigins(
  chat: TurnOriginsChat,
): Promise<readonly BotId[] | null> {
  const [
    { getDesktopCanopyRuntime },
    { mainInputBotOriginsReader, pageInputBotOrigins },
  ] = await Promise.all([
    import('../canopy-runtime/desktop-runtime-access'),
    import('../canopy-runtime/daemon-input-bot-origins'),
  ]);
  const runtime = getDesktopCanopyRuntime();
  const caller = mainInputBotOriginsReader();
  const { chatId } = chat;
  const scope = { workspaceId: chat.projectId, worktreeId: chat.worktreeId };
  const { tabs, runtimeByChatId } = await readRepeatingWhileBusy(() =>
    runtime.query('core.chat.snapshot.get', { scope, chatId }, { caller }),
  );
  const facts = tabs.items.find((item) => item.chatId === chatId)?.facts;
  if (facts?.inputsHoldEgress === undefined)
    throw new Error("The host doesn't say what reached this chat.");
  const unaccounted =
    facts.watcherInputs === undefined ||
    facts.watcherInputs.truncated ||
    facts.watcherInputs.rows.length > 0 ||
    (runtimeByChatId[chatId]?.queuedMessageIds.length ?? 0) > 0;
  const union: BotId[] = [];
  let told: boolean | undefined;
  let before: number | undefined;
  let total: number | undefined;
  let seen = 0;
  for (let read = 0; read < EGRESS_SCAN_MAX_PAGES; read += 1) {
    const page = await readRepeatingWhileBusy(() =>
      runtime.query(
        'core.chat.transcript.page',
        {
          scope: { ...scope, chatId },
          ...(before === undefined ? {} : { before }),
        },
        { caller },
      ),
    );
    const stated = pageInputBotOrigins(page);
    told ??= stated !== 'absent';
    if (told !== (stated !== 'absent'))
      throw new Error("The chat's pages differ on who sent its inputs.");
    if (stated === null) return null;
    if (stated !== 'absent') union.push(...stated);
    else if (unaccounted)
      throw new Error("The host doesn't say who sent this chat's inputs.");
    for (const message of page.messages) {
      if (watcherHoldsEgress(message.watcherFired)) return null;
      if (told) continue;
      const origins = messageOrigins(message);
      if (origins === null) return null;
      union.push(...origins);
    }
    seen +=
      told && page.messageOrdinals !== undefined
        ? Object.keys(page.messageOrdinals).length
        : page.messages.length;
    total ??= page.totalMessages;
    const from = page.before ?? 0;
    if (before !== undefined && from >= before)
      throw new Error("The chat's transcript pages do not go back.");
    before = from;
    if (from === 0) break;
  }
  if (before !== 0 || seen !== total)
    throw new Error("The chat's transcript was not read whole.");
  return union;
}

export type TabEgress = 'held' | 'none' | 'unreadable';

export async function readTabEgress(
  chat: TurnOriginsChat,
  options: EgressReadOptions = {},
): Promise<TabEgress> {
  try {
    const held = (await mainOwnsChats())
      ? await mainTabHoldsEgress(chat)
      : await asOneSend(() => daemonTabHoldsEgress(chat, options));
    return held ? 'held' : 'none';
  } catch (error) {
    logMainProcessWarn(
      '[bots] Could not read whether an email reached a chat; it is restricted',
      error,
    );
    return 'unreadable';
  }
}

export async function readTabHoldsEgress(
  chat: TurnOriginsChat,
  options?: EgressReadOptions,
): Promise<boolean> {
  return (await readTabEgress(chat, options)) !== 'none';
}

export async function routedBotModeOrigins(
  chat: TurnOriginsChat,
  read: typeof readTurnBotModeOrigins = readTurnBotModeOrigins,
): Promise<RoutedBotModeOrigins> {
  const turn = await read(chat);
  if (turn.kind === 'floor') return TURN_BOT_MODE_FLOOR;
  const carried = carryBotModeOrigins(
    turn.origins,
    botIdForProjectId(chat.projectId) ?? undefined,
  );
  return carried.ok
    ? { kind: 'set', origins: carried.origins }
    : TURN_BOT_MODE_FLOOR;
}

export function keptRoutedBotModeOrigins(
  request: Pick<
    ChatSendMessageRequest,
    'initiationSource' | 'routedBotModeOrigins'
  >,
  fromThisComputer: boolean,
): BotModeOrigins | undefined {
  if (!fromThisComputer || request.initiationSource !== 'app_advisor')
    return undefined;
  const parsed = parseBotModeOrigins(request.routedBotModeOrigins);
  return parsed.kind === 'set' ? parsed.origins : undefined;
}

export function isRoutedSendAction(action: AppAdvisorAction): boolean {
  switch (action.type) {
    case 'pipeline-assistant-chat.send_message':
      return true;
    case 'pipeline-assistant-chat.create_tab':
      return action.initialMessage !== undefined;
    case 'worktree-chat.run_chat_action':
      return action.action === 'hand_off';
    default:
      return false;
  }
}

export async function routedSendBotModeOrigins(
  action: AppAdvisorAction,
  chat: TurnOriginsChat,
  deps: {
    readonly enabled: () => boolean;
    readonly read: typeof readTurnBotModeOrigins;
  } = { enabled: isBotModesEnabled, read: readTurnBotModeOrigins },
): Promise<RoutedBotModeOrigins | undefined> {
  if (!isRoutedSendAction(action) || !deps.enabled()) return undefined;
  return routedBotModeOrigins(chat, deps.read);
}

const GENERATED_INPUT_FIELDS = [
  'agentSent',
  'watcherFired',
  'watcherDeliveryId',
  'watcherPartSnapshots',
  'managedDelegationDeliveryId',
  'delegationNoticeBatchId',
  'internalRow',
  'nativeAutomationRunInputId',
  'nativeAutomationScheduleId',
] as const satisfies readonly (keyof ChatSendMessageRequest)[];

function recordsItsStarter(request: ChatSendMessageRequest): boolean {
  if (
    requestHoldsEgress(request) ||
    isSlackAmbientMessageId(request.userMessageId) ||
    request.autoResume !== undefined ||
    request.resumesInterruptedTurn === true ||
    request.botModeOriginsUnrecorded !== undefined ||
    request.agentSenderProvenance !== undefined ||
    request.nativeAutomationScheduleId !== undefined ||
    request.nativeAutomationRunInputId !== undefined
  )
    return false;
  const record = parseBotModeOrigins(request.botModeOrigins);
  if (record.kind !== 'none') return record.kind === 'set';
  return (
    (request.initiationSource ?? 'user') === 'user' &&
    GENERATED_INPUT_FIELDS.every((name) => request[name] === undefined)
  );
}

type HostedInputs = Awaited<
  ReturnType<NonNullable<TurnOriginsReadDeps['hosted']>>
>;

export interface StartedWorkRecord {
  readonly botModeOrigins: StoredBotModeOrigins;
  readonly starterRecorded?: true;
}

export async function startedWorkRecord(
  chat: TurnOriginsChat,
  deps: TurnOriginsReadDeps = TURN_ORIGINS_READ_DEPS,
): Promise<StartedWorkRecord> {
  const { hosted } = deps;
  const seen: { inputs: HostedInputs } = { inputs: null };
  const botModeOrigins = await startedWorkBotModeOrigins(chat, (each) =>
    readTurnBotModeOrigins(each, {
      ...deps,
      ...(hosted && {
        hosted: async (asked: TurnOriginsChat): Promise<HostedInputs> => {
          seen.inputs = await hosted(asked);
          return seen.inputs;
        },
      }),
    }),
  );
  const { inputs } = seen;
  const recorded =
    botModeOrigins !== BOT_MODE_ORIGINS_FLOOR &&
    (inputs === undefined
      ? daemonStatesPersonsTurn(chat)
      : inputs !== null &&
        inputs.length > 0 &&
        inputs.every(recordsItsStarter));
  return { botModeOrigins, ...(recorded && { starterRecorded: true }) };
}

export async function startedWorkBotModeOrigins(
  chat: TurnOriginsChat,
  read: typeof readTurnBotModeOrigins = readTurnBotModeOrigins,
): Promise<StoredBotModeOrigins> {
  const turn = await read(chat);
  if (turn.kind === 'floor') return BOT_MODE_ORIGINS_FLOOR;
  const carried = carryBotModeOrigins(
    turn.origins,
    botIdForProjectId(chat.projectId) ?? undefined,
  );
  return carried.ok ? carried.origins : BOT_MODE_ORIGINS_FLOOR;
}
