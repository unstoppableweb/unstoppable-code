/**
 * Bot mode origins of a chat turn (CAN-10162 R2): the Bots that started the
 * turn a call runs in, read from the chat's durable state at each call, never
 * from a runtime closure a warm session keeps.
 *
 * The turn is the chat's current turn and the host's active one; the turn
 * before also counts while the current one isn't recorded yet or background
 * work the turn before started still runs, and decides a wake-up only when
 * the turn reducer names it as the wake-up's starter. Its inputs are the turns'
 * input ids, every steer whose attempt was claimed into it
 * (`rootUserMessageId`, written with the steer's row before any provider
 * I/O), and the inputs of every interrupted turn it resumed. Each input's set
 * comes from its input-delivery row, where an agent send keeps its whole
 * request. An input without a row is read from the chat's page: a person's or
 * the host's own input carries none, and an agent's (a scheduled send fired
 * natively) carries the set its message kept, or is the floor without one. A
 * managed delegate's message to its root chat reads as its row would: its
 * set, or none (CAN-10749).
 * Each turn's limit is its own starter's (CAN-10434): the owner's own
 * Slack, Telegram or Discord message carries none, and a teammate's ambient
 * Slack message is always the floor and never the context of a later turn.
 * Work a turn armed (a watcher delivery, a fork's first message) adds the
 * set it carries, on its row or its message (C3).
 *
 * Read-only floor: a set that can't be read (garbled, a non-person row with
 * no provenance, more than the maximum, no turn, no tab, an input not on the
 * page; in a Bot chat, also a turn it can't place) is the lowest mode, since "not set" would mean "no cap". Pure but for
 * `readTurnBotModeOrigins`.
 *
 * A chat with no acting Bot (CAN-10222), while Bot modes are on: a turn the
 * reader can't place (work or a wake-up a named earlier turn started, a full
 * input list, a hook or automation row with no sender) reads as every Bot
 * set stamped in the chat's retained inputs, and as a person's own turn when
 * none is. A start whose cause is recorded nowhere stays the floor, and so
 * does anything that reads as the floor on its own.
 */
import type { AppAdvisorAction } from '@canopy/desktop-shared/types';
import type {
  ChatRuntimeState,
  ChatSendMessageRequest,
  PersistedChatMessage,
  PersistedChatTab,
} from '@canopy/agent-transcript/chat-state/types';
import {
  BOT_MODE_ORIGINS_FLOOR,
  carryBotModeOrigins,
  NO_BOT_MODE_ORIGINS,
  parseBotModeOrigins,
  type BotModeOrigins,
  type RoutedBotModeOrigins,
  type StoredBotModeOrigins,
} from '@canopy/protocol/bots/bot-mode-origins';
import {
  botIdForProjectId,
  isBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { isEgressHeldTriggerKind } from '@canopy/protocol/bots/bot-triggers';
import { isSlackAmbientMessageId } from '@canopy/protocol/remote-control/channels';
import {
  parseExternalAgentSender,
  parseToolMessageSender,
} from '@canopy/protocol/remote-control/shell/external-agent-sender';
import { FIRST_PARTY_CLIENT_NAMES } from '../remote-control/host/controller-profile';
import { CHAT_TURN_MAX_INPUT_IDS } from '@canopy/agent-transcript/turn';
import { isBotModesEnabled } from './bot-modes-rollout';

/**
 * A turn's origins as read: a set, or the Read-only floor. A floor with
 * `egress: 'held'` is a turn in a tab a Gmail event reached (CAN-10502): it
 * may read only what the mail-turn allow-list names.
 */
export type TurnBotModeOrigins =
  | { readonly kind: 'set'; readonly origins: BotModeOrigins }
  | { readonly kind: 'floor'; readonly egress?: 'held' };

export const TURN_BOT_MODE_FLOOR: TurnBotModeOrigins = Object.freeze({
  kind: 'floor',
});

export const TURN_BOT_MODE_EGRESS_HELD: TurnBotModeOrigins = Object.freeze({
  kind: 'floor',
  egress: 'held',
});

/**
 * Whether a stored request is a trigger event whose source holds egress
 * (CAN-10502), alone or as a merged part. Read before anything else about
 * the input, so such an input always reads as the floor.
 */
export function requestHoldsEgress(request: ChatSendMessageRequest): boolean {
  return (
    isEgressHeldTriggerKind(request.watcherFired?.kind) ||
    (request.watcherPartSnapshots ?? []).some((part) =>
      isEgressHeldTriggerKind(part.kind),
    )
  );
}

/**
 * Whether the tab keeps any input that holds egress (CAN-10502): a row's
 * request or attempt, or a message on the page. Rows are never pruned.
 */
function tabHoldsEgress(tab: PersistedChatTab): boolean {
  return (
    (tab.inputDelivery?.rows ?? []).some((row) =>
      [row.payload, ...row.attempts.map((a) => a.payloadSnapshot)].some(
        (request) => request !== undefined && requestHoldsEgress(request),
      ),
    ) ||
    tab.messages.some((message) =>
      isEgressHeldTriggerKind(message.watcherFired?.kind),
    )
  );
}

export interface TurnOriginsChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

/**
 * A caller of the Bot mode gate as its creator declared it (CAN-10162 C4):
 * `chatTurn` is true only for work that runs a real chat tab's turn. Every
 * session and route creator states it; delegates, watcher rows, forks and
 * Canopy tool runtimes take their creator's value and never work it out
 * from a chat id or a missing tab.
 */
export interface BotModeCaller {
  readonly projectId: string;
  readonly chatTurn: boolean;
}

/**
 * What decides a caller (CAN-10162 C4), the one place this is answered:
 * `'bot'` in a Bot's project (its Bot and the Bots that started its turn),
 * `'turn'` for a declared chat turn elsewhere (only the Bots that started
 * the turn; one whose tab can't be read is the floor), and `'none'` for
 * anything else, which the gate leaves alone and nothing stamps.
 */
export function turnDecides(caller: BotModeCaller): 'bot' | 'turn' | 'none' {
  if (botIdForProjectId(caller.projectId) !== null) return 'bot';
  return caller.chatTurn ? 'turn' : 'none';
}

/**
 * Inputs a turn record keeps, the turn reducer's own bound. A full list may
 * have dropped later inputs, so the turn can't be placed.
 */
const TURN_INPUT_IDS_MAX = CHAT_TURN_MAX_INPUT_IDS;

/** Initiation sources of a person's own input. */
const PERSON_SOURCES: ReadonlySet<string> = new Set(['user', 'portal']);

/**
 * Initiation sources of an input that names no sender (CAN-10222): a hook
 * chat's, a retry's or an automation's. Without a set it can't be placed.
 * `app_advisor` is not here: without a set it carries a floored Bot turn.
 */
const UNNAMED_SOURCES: ReadonlySet<string> = new Set([
  'hook',
  'automation',
  'unknown',
]);

/**
 * The verified first-party chat apps whose messages are the owner's own
 * (CAN-10434): a non-ambient Slack, Telegram or Discord message comes from
 * the owner's linked account. A webhook, Linear or Bot trigger names no
 * person, and an unverified agent may take any name, so those stay the
 * floor. Only these exact names, and only when the sender is verified.
 */
const OWNER_CHAT_APP_SENDERS: ReadonlySet<string> = new Set([
  FIRST_PARTY_CLIENT_NAMES.slack,
  FIRST_PARTY_CLIENT_NAMES.telegram,
  FIRST_PARTY_CLIENT_NAMES.discord,
]);

/** Whether a stored `agentSent` is the owner's own chat-app message. */
function isOwnerChatAppMessage(agentSent: unknown): boolean {
  const sender = parseExternalAgentSender(agentSent);
  return (
    sender !== null &&
    sender.verified &&
    OWNER_CHAT_APP_SENDERS.has(sender.clientName)
  );
}

/**
 * Whether a stored `agentSent` is a managed delegate's message to its root
 * chat (CAN-10749). Only the delegation service writes this sender: ingress
 * refuses `agentSent`, and the queue refuses it without the delivery id that
 * its row reads as no set.
 */
function isManagedDelegateMessage(agentSent: unknown): boolean {
  return parseToolMessageSender(agentSent)?.kind === 'managed_delegate';
}

/** A turn, or one input, the reader can't place (CAN-10222). */
const UNPLACEABLE = 'unplaceable';

/** Origins as read: a set, the floor (null), or can't be placed. */
type ReadOrigins = BotModeOrigins | null | typeof UNPLACEABLE;

function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null
    ? Reflect.get(value, key)
    : undefined;
}

/** The Bot a stored sender names, before the set existed (C1a's stamp). */
function legacySenderBot(provenance: unknown): BotId | null {
  const sender = field(provenance, 'sender');
  const kind = field(sender, 'kind');
  if (kind === 'bot') {
    const botId = field(sender, 'botId');
    return typeof botId === 'string' && isBotId(botId) ? botId : null;
  }
  if (kind !== 'pipeline') return null;
  const projectId = field(field(provenance, 'agentOrigin'), 'projectId');
  return typeof projectId === 'string' ? botIdForProjectId(projectId) : null;
}

/** A stored set as read: absent is none, anything but a set the floor. */
function storedOrigins(value: unknown): BotModeOrigins | null {
  const parsed = parseBotModeOrigins(value);
  if (parsed.kind === 'garbled') return null;
  return parsed.kind === 'set' ? parsed.origins : NO_BOT_MODE_ORIGINS;
}

/** The origins one stored request carries; null is the floor. */
function requestOrigins(
  request: ChatSendMessageRequest | undefined,
): ReadOrigins {
  if (request === undefined) return NO_BOT_MODE_ORIGINS;
  // A Gmail event: anyone can send email (CAN-10502).
  if (requestHoldsEgress(request)) return null;
  // A teammate's Slack message (CAN-9801) is always Read-only, whatever its
  // request says of itself (CAN-10434).
  if (isSlackAmbientMessageId(request.userMessageId)) return null;
  // The set main gives an automation run's native send (CAN-10162 C2a), or
  // the set of what armed the work: a watcher's turn, a fork's source turn
  // (C3). It adds to whatever the request says of itself.
  const kept = parseBotModeOrigins(request.botModeOrigins);
  if (kept.kind === 'garbled') return null;
  const own = kept.kind === 'set' ? kept.origins : NO_BOT_MODE_ORIGINS;
  const provenance: unknown = request.agentSenderProvenance;
  if (provenance !== undefined) {
    if (typeof provenance !== 'object' || provenance === null) return null;
    const set = storedOrigins(field(provenance, 'botModeOrigins'));
    if (set === null) return null;
    const legacy = legacySenderBot(provenance);
    return [...own, ...set, ...(legacy === null ? [] : [legacy])];
  }
  if (kept.kind === 'set') return own;
  // Watcher, task and delegation deliveries carry their record's set; a
  // record armed before C3 or outside a Bot chat carries none.
  if (
    request.watcherFired !== undefined ||
    request.watcherDeliveryId !== undefined ||
    request.managedDelegationDeliveryId !== undefined ||
    request.delegationNoticeBatchId !== undefined
  )
    return NO_BOT_MODE_ORIGINS;
  // A send the renderer made for a Bot's tool call (C1c) carries its set in
  // `botModeOrigins`, read above: the send handler writes it there only for
  // this computer's own window on an `app_advisor` send. Without a set, an
  // `app_advisor` row reads as the floor.
  const source = request.initiationSource;
  if (source === undefined || PERSON_SOURCES.has(source))
    return NO_BOT_MODE_ORIGINS;
  return UNNAMED_SOURCES.has(source) ? UNPLACEABLE : null;
}

/** The origins an input with no row carries, from its message. */
function messageOrigins(message: PersistedChatMessage): BotModeOrigins | null {
  // A Gmail event's message with no row (CAN-10502).
  if (isEgressHeldTriggerKind(message.watcherFired?.kind)) return null;
  // A teammate's Slack message (CAN-9801) is always Read-only (CAN-10434).
  if (isSlackAmbientMessageId(message.id)) return null;
  // An automation run's native send (CAN-10162 C2a), a watcher delivery or
  // a fork's first message (C3) keeps its set; else a person's or the host's
  // own input carries none, the owner's own chat-app message too, a managed
  // delegate's as its delivery row reads (CAN-10749; deliberately no set, so
  // it carries no Bot of the turn that started it until CAN-10757), and any
  // other agent's is the floor.
  const kept = parseBotModeOrigins(message.botModeOrigins);
  if (kept.kind === 'garbled') return null;
  if (kept.kind === 'set') return kept.origins;
  return message.agentSent === undefined ||
    isOwnerChatAppMessage(message.agentSent) ||
    isManagedDelegateMessage(message.agentSent)
    ? NO_BOT_MODE_ORIGINS
    : null;
}

/** The set a set or floor reads as, made distinct and sorted. */
function asTurnOrigins(origins: readonly BotId[] | null): TurnBotModeOrigins {
  if (origins === null) return TURN_BOT_MODE_FLOOR;
  const carried = carryBotModeOrigins(origins, undefined);
  return carried.ok
    ? { kind: 'set', origins: carried.origins }
    : TURN_BOT_MODE_FLOOR;
}

/**
 * The origins of the turn one request is about to start, read from the
 * request alone (CAN-10162 C3): a dispatch check runs before the turn is
 * recorded, so the turn reader can't see it yet.
 */
export function requestTurnBotModeOrigins(
  request: ChatSendMessageRequest,
): TurnBotModeOrigins {
  const origins = requestOrigins(request);
  return asTurnOrigins(origins === UNPLACEABLE ? null : origins);
}

/** A carrier's stored stamp as read: absent is none, garbled the floor. */
export function stampedBotModeOrigins(value: unknown): TurnBotModeOrigins {
  return asTurnOrigins(storedOrigins(value));
}

/**
 * The stamp for work a turn arms or starts now (CAN-10162 C3): the turn's
 * set plus the Bot acting in it. A floored turn, or a chain over the
 * maximum, stamps the floor: arming isn't refused, since what it starts
 * runs at Read-only.
 */
export function botModeOriginsStamp(
  turn: TurnBotModeOrigins,
  actingBot: BotId | null,
): StoredBotModeOrigins {
  if (turn.kind === 'floor') return BOT_MODE_ORIGINS_FLOOR;
  const carried = carryBotModeOrigins(turn.origins, actingBot ?? undefined);
  return carried.ok ? carried.origins : BOT_MODE_ORIGINS_FLOOR;
}

/**
 * The stamp for work a turn in `chat` arms now. Outside a Bot chat
 * (CAN-10162 C4) it is the turn's own Bots, and undefined for a person's own
 * turn or for a caller not declared a chat turn ({@link turnDecides}). The
 * arming chat is the chat whose turn runs the arming call. With the switch
 * off such a chat reads nothing and stamps nothing, so no floor written
 * while it was off caps the work once it is on.
 */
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

/** What the reader needs of a chat's runtime state. */
export type TurnOriginsRuntime = Pick<ChatRuntimeState, 'turn' | 'activeTurn'>;

/** Whether a turn record has inputs of its own (else it is a wake-up). */
function hasOwnInputs(record: {
  readonly userMessageId?: string;
  readonly inputIds?: readonly string[];
}): boolean {
  return (
    record.userMessageId !== undefined || (record.inputIds?.length ?? 0) > 0
  );
}

function addAll(target: Set<string>, ids: readonly string[]): boolean {
  const size = target.size;
  for (const id of ids) target.add(id);
  return target.size !== size;
}

export interface TurnOriginsOptions {
  /**
   * The chat's project is no Bot's and Bot modes are on (CAN-10222): a turn
   * that can't be placed reads as the Bots stamped in the chat.
   */
  readonly withoutActingBot?: boolean;
}

/**
 * The origins of the turn a call in this chat runs in, from the chat's
 * durable runtime and tab. Every unreadable case is the floor.
 *
 * In a tab a Gmail event reached (CAN-10502) every turn that reads as the
 * floor holds egress: the event's own turn (its input reads as the floor),
 * a steer or resume of it, and any wake-up or background work the reader
 * can't place. A turn that reads as a set, such as the person's own reply,
 * is untouched. One pass over the whole tab, after the turn is read, so no
 * early return above drops it.
 */
export function turnBotModeOrigins(
  runtime: TurnOriginsRuntime | undefined,
  tab: PersistedChatTab | undefined,
  options: TurnOriginsOptions = {},
): TurnBotModeOrigins {
  if (tab === undefined) return TURN_BOT_MODE_FLOOR;
  const placed = placedTurnOrigins(runtime, tab);
  const read =
    placed !== UNPLACEABLE
      ? asTurnOrigins(placed)
      : options.withoutActingBot === true
        ? asTurnOrigins(chatOrigins(tab))
        : TURN_BOT_MODE_FLOOR;
  return read.kind === 'floor' && tabHoldsEgress(tab)
    ? TURN_BOT_MODE_EGRESS_HELD
    : read;
}

/**
 * Every Bot set the chat's retained inputs carry (CAN-10222): each row's
 * requests, and each message on the page with no row. An input that names
 * no sender adds none; one that reads as the floor makes the whole the
 * floor. Rows are never pruned; messages are the page's.
 */
function chatOrigins(tab: PersistedChatTab): BotId[] | null {
  const rows = tab.inputDelivery?.rows ?? [];
  const union: BotId[] = [];
  for (const row of rows) {
    if (isSlackAmbientMessageId(row.id)) return null;
    for (const request of [
      row.payload,
      ...row.attempts.map((attempt) => attempt.payloadSnapshot),
    ]) {
      const origins = requestOrigins(request);
      if (origins === null) return null;
      if (origins !== UNPLACEABLE) union.push(...origins);
    }
  }
  const rowIds = new Set(rows.map((row) => row.id));
  for (const message of tab.messages) {
    if (rowIds.has(message.id)) continue;
    const origins = messageOrigins(message);
    if (origins === null) return null;
    union.push(...origins);
  }
  return union;
}

function placedTurnOrigins(
  runtime: TurnOriginsRuntime | undefined,
  tab: PersistedChatTab,
): BotId[] | null | typeof UNPLACEABLE {
  const current = runtime?.turn?.current;
  const last = runtime?.turn?.lastEnded;
  const background = runtime?.turn?.background.native ?? [];
  // The inputs of recently ended turns that had any, so a wake-up or a task
  // an earlier turn started is decided by that turn's inputs even after a
  // later turn ended (CAN-10162).
  const endedInputs = new Map(runtime?.turn?.endedTurnInputs ?? []);
  // The turn before counts too while the record hasn't seen the host's turn
  // yet, or work it started still runs in the background; work a later turn
  // started never pulls it in (CAN-10749). A wake-up (a turn
  // with no input of its own) is the turn that started the task that woke
  // it: the turn before, or an earlier one whose inputs are still kept. One
  // no one named (a scheduled prompt, another session's message, a task no
  // one placed) is the floor; one an earlier named turn started whose inputs
  // aren't kept can't be placed (CAN-10162, CAN-10222).
  let unplaceable = false;
  const records = [current];
  const starters: string[] = [];
  if (current !== undefined && !hasOwnInputs(current)) {
    if (current.startedByTurnId === undefined) return null;
    if (current.startedByTurnId === last?.id) records.push(last);
    else starters.push(current.startedByTurnId);
  } else if (
    current === undefined ||
    (last !== undefined &&
      background.some((task) => task.spawnedByTurnId === last.id))
  )
    records.push(last);
  // A teammate's Slack turn runs alone: nothing joins it, it joins nothing,
  // starts no work and is never resumed (CAN-9801). So once it has ended
  // and the host runs a later message, it is never that turn's context,
  // even before the record catches up (CAN-10434). Only an ended turn that
  // started no later than the host's: one still recorded as current may
  // have a call in flight, and stays counted.
  const host = runtime?.activeTurn;
  if (
    last !== undefined &&
    host !== undefined &&
    !isSlackAmbientMessageId(host.userMessageId) &&
    isSlackAmbientMessageId(last.userMessageId) &&
    !(last.inputIds ?? []).includes(host.userMessageId) &&
    last.startedAtMs <= host.startedAt
  ) {
    const index = records.indexOf(last);
    if (index >= 0) records.splice(index, 1);
  }
  // An ended wake-up still counted is decided by its own starter too.
  if (
    last !== undefined &&
    last !== current &&
    records.includes(last) &&
    !hasOwnInputs(last) &&
    last.startedByTurnId !== undefined &&
    last.startedByTurnId !== current?.id
  )
    starters.push(last.startedByTurnId);
  const ids = new Set<string>();
  // Ids only a kept turn named. The page holds recent messages, so an older
  // turn's input may be off it: such an id can't be placed, as that turn
  // couldn't be before its inputs were kept, rather than reading as the
  // floor the way a missing input of a turn read here does. An id a record
  // read here also names is that record's, so it leaves this set.
  const keptOnly = new Set<string>();
  const known = new Set(records.map((record) => record?.id));
  // A turn not read here is placed by its kept inputs, or can't be placed.
  // Starters are always turns with inputs: the reducer names the turn whose
  // inputs decide a wake-up or task, never another wake-up, so a chain of
  // wake-ups resolves to its first turn in one step.
  const placeEnded = (turnId: string): void => {
    if (known.has(turnId)) return;
    const inputs = endedInputs.get(turnId);
    if (inputs === undefined) {
      unplaceable = true;
      return;
    }
    known.add(turnId);
    // A full list may have dropped later inputs.
    if (inputs.length >= TURN_INPUT_IDS_MAX) unplaceable = true;
    for (const id of inputs) if (!ids.has(id)) keptOnly.add(id);
    addAll(ids, inputs);
  };
  for (const starter of starters) placeEnded(starter);
  // Background work keeps the turn that started it (the turn reducer names
  // the turn whose inputs decide it). Work no one placed is the floor; work
  // from a named turn neither read here nor kept can't be placed.
  for (const task of background) {
    if (task.spawnedByTurnId === undefined) return null;
    placeEnded(task.spawnedByTurnId);
  }
  for (const record of records) {
    if (record === undefined) continue;
    const inputIds = record.inputIds ?? [];
    // A full list may have dropped later inputs.
    if (inputIds.length >= TURN_INPUT_IDS_MAX) unplaceable = true;
    addAll(ids, inputIds);
    if (record.userMessageId !== undefined) ids.add(record.userMessageId);
    for (const id of inputIds) keptOnly.delete(id);
    if (record.userMessageId !== undefined)
      keptOnly.delete(record.userMessageId);
  }
  const active = runtime?.activeTurn?.userMessageId;
  if (active !== undefined) {
    ids.add(active);
    keptOnly.delete(active);
  }
  // No input: no turn at all is the floor, a wake-up from a named earlier
  // turn can't be placed.
  if (ids.size === 0) return unplaceable ? UNPLACEABLE : null;
  const rows = tab.inputDelivery?.rows ?? [];
  // A resume continues the turn it resumed with all that turn's inputs, and
  // a steer joins the turn its attempt was claimed into.
  for (let added = true; added; ) {
    added = false;
    for (const [id, entry] of Object.entries(tab.interruptedTurns ?? {}))
      if (entry.resumedBy !== undefined && ids.has(entry.resumedBy))
        added = addAll(ids, [id]) || added;
    for (const inputs of Object.values(tab.rootTurnInputIds ?? {}))
      if (inputs.some((id) => ids.has(id)))
        added = addAll(ids, inputs) || added;
    for (const row of rows)
      if (
        row.attempts.some(
          (attempt) =>
            attempt.rootUserMessageId !== undefined &&
            ids.has(attempt.rootUserMessageId),
        )
      )
        added = addAll(ids, [row.id]) || added;
  }
  const union: BotId[] = [];
  for (const id of ids) {
    // A teammate's Slack message, by its row or message id (CAN-10434).
    if (isSlackAmbientMessageId(id)) return null;
    const row = rows.find((candidate) => candidate.id === id);
    if (row === undefined) {
      const message = tab.messages.find((candidate) => candidate.id === id);
      if (message === undefined && keptOnly.has(id)) {
        unplaceable = true;
        continue;
      }
      if (message === undefined) return null;
      const origins = messageOrigins(message);
      if (origins === null) return null;
      union.push(...origins);
      continue;
    }
    // An edit may replace the row's request; each attempt keeps its own.
    for (const request of [
      row.payload,
      ...row.attempts.map((attempt) => attempt.payloadSnapshot),
    ]) {
      const origins = requestOrigins(request);
      if (origins === null) return null;
      if (origins === UNPLACEABLE) unplaceable = true;
      else union.push(...origins);
    }
  }
  return unplaceable ? UNPLACEABLE : union;
}

/** What {@link readTurnBotModeOrigins} reads; tests pass their own. */
export interface TurnOriginsReadDeps {
  /** The Bot modes switch, read at each call. */
  readonly enabled: () => boolean;
  /** The chat's durable runtime and tab. */
  readonly load: (chat: TurnOriginsChat) => Promise<{
    readonly runtime: TurnOriginsRuntime | undefined;
    readonly tab: PersistedChatTab | undefined;
  }>;
}

const TURN_ORIGINS_READ_DEPS: TurnOriginsReadDeps = {
  enabled: () => isBotModesEnabled(),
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
};

/**
 * The origins of the turn running (or last run) in `chat`, read now: the
 * live turn record when the host holds one, else the committed one. A read
 * that fails is the floor.
 */
export async function readTurnBotModeOrigins(
  chat: TurnOriginsChat,
  deps: TurnOriginsReadDeps = TURN_ORIGINS_READ_DEPS,
): Promise<TurnBotModeOrigins> {
  try {
    const { runtime, tab } = await deps.load(chat);
    // The chat's own stored project decides it, never a runtime token.
    const withoutActingBot =
      botIdForProjectId(chat.projectId) === null && deps.enabled();
    return turnBotModeOrigins(runtime, tab, { withoutActingBot });
  } catch {
    return TURN_BOT_MODE_FLOOR;
  }
}

/**
 * Whether `chat`'s tab keeps an input that holds egress (CAN-10525), read
 * now: for a send the turn reader can't see yet. An unreadable tab keeps
 * none, as the reader's plain floor.
 */
export async function readTabHoldsEgress(
  chat: TurnOriginsChat,
  deps: TurnOriginsReadDeps = TURN_ORIGINS_READ_DEPS,
): Promise<boolean> {
  try {
    const { tab } = await deps.load(chat);
    return tab !== undefined && tabHoldsEgress(tab);
  } catch {
    return false;
  }
}

/**
 * The set main puts on a Bot tool call the renderer carries out as a send
 * (CAN-10162 C1c): the calling turn's set plus the calling chat's Bot, read
 * now. A turn that reads as the floor, or a carry over the maximum, is the
 * floor: the send then reads as a non-person input with no set.
 */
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

/**
 * The set main keeps on a composer send (CAN-10162 C1c): only from this
 * computer's own renderer, only on an `app_advisor` send, and only a
 * well-formed set. Anything else is dropped, so the row reads by its
 * initiation source: a person's carries none, an `app_advisor` one without a
 * set is the floor. A Remote Control controller never sets it.
 */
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

/**
 * Whether the renderer carries `action` out as a send into a chat
 * (CAN-10162 R3 i): a Pipeline Assistant message, a new Pipeline Assistant
 * chat with a first message, or a stale session's hand-off.
 */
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

/**
 * The set main puts on the renderer tool request for `action` from `chat`
 * (CAN-10162 C1c): only on a routed send, and only while Bot modes are on,
 * so with them off the request and the send are as before.
 */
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

/**
 * The set work started now from `chat` stores (CAN-10162 C2a: a run, a
 * schedule, a workflow): the chat's turn set plus the chat's Bot, if it is a
 * Bot chat. A turn that can't be read, or a chain over the maximum, stores
 * the floor marker instead of refusing, so nothing changes while Bot modes
 * are off; each reader takes it as the lowest mode.
 */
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
