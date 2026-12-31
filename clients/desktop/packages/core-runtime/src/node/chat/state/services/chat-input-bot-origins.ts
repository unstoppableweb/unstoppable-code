import { isInputLedger } from '@canopy/agent-transcript/chat-state/chat-input-delivery';
import { requestHoldsEgress } from '@canopy/agent-transcript/chat-state/input-egress';
import type {
  ChatRuntimeState,
  ChatSendMessageRequest,
  PersistedChatTab,
} from '@canopy/agent-transcript/chat-state/types';
import {
  carryBotModeOrigins,
  NO_BOT_MODE_ORIGINS,
  parseBotModeOrigins,
  type BotModeOrigins,
  type RoutedBotModeOrigins,
} from '@canopy/protocol/bots/bot-mode-origins';
import { isEgressHeldTriggerKind } from '@canopy/protocol/bots/bot-triggers';
import {
  botIdForProjectId,
  isBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { isSlackAmbientMessageId } from '@canopy/protocol/remote-control/channels';
import {
  parseExternalAgentSender,
  parseToolMessageSender,
} from '@canopy/protocol/remote-control/shell/external-agent-sender';

const PERSON_SOURCES: ReadonlySet<string> = new Set(['user', 'portal']);

export const UNNAMED_SOURCES: ReadonlySet<string> = new Set([
  'hook',
  'automation',
  'unknown',
]);

export const OWNER_CHAT_APP_CLIENT_NAMES = Object.freeze({
  slack: 'Slack',
  telegram: 'Telegram',
  discord: 'Discord',
} as const);

const OWNER_CHAT_APP_SENDERS: ReadonlySet<string> = new Set(
  Object.values(OWNER_CHAT_APP_CLIENT_NAMES),
);

function isOwnerChatAppMessage(agentSent: unknown): boolean {
  const sender = parseExternalAgentSender(agentSent);
  return (
    sender !== null &&
    sender.verified &&
    OWNER_CHAT_APP_SENDERS.has(sender.clientName)
  );
}

function isManagedDelegateMessage(agentSent: unknown): boolean {
  return parseToolMessageSender(agentSent)?.kind === 'managed_delegate';
}

export const UNPLACEABLE = 'unplaceable';

export type ReadOrigins = BotModeOrigins | null | typeof UNPLACEABLE;

function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null
    ? Reflect.get(value, key)
    : undefined;
}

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

export function isUnrecordedSender(provenance: unknown): boolean {
  const kind = field(field(provenance, 'sender'), 'kind');
  return (
    (kind === 'pipeline' || kind === 'project') &&
    field(provenance, 'botModeOrigins') === undefined &&
    legacySenderBot(provenance) === null
  );
}

export function storedOrigins(value: unknown): BotModeOrigins | null {
  const parsed = parseBotModeOrigins(value);
  if (parsed.kind === 'garbled') return null;
  return parsed.kind === 'set' ? parsed.origins : NO_BOT_MODE_ORIGINS;
}

export function requestOrigins(
  request: ChatSendMessageRequest | undefined,
): ReadOrigins {
  if (request === undefined) return NO_BOT_MODE_ORIGINS;
  if (requestHoldsEgress(request)) return null;
  if (isSlackAmbientMessageId(request.userMessageId)) return null;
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
  if (kept.kind === 'set' || request.botModeOriginsUnrecorded) return own;
  if (
    request.watcherFired !== undefined ||
    request.watcherDeliveryId !== undefined ||
    request.managedDelegationDeliveryId !== undefined ||
    request.delegationNoticeBatchId !== undefined
  )
    return NO_BOT_MODE_ORIGINS;
  const source = request.initiationSource;
  if (source === undefined || PERSON_SOURCES.has(source))
    return NO_BOT_MODE_ORIGINS;
  return UNNAMED_SOURCES.has(source) ? UNPLACEABLE : null;
}

export function isUnrecordedRequest(
  request: ChatSendMessageRequest | undefined,
): boolean {
  if (request === undefined) return false;
  if (request.botModeOriginsUnrecorded) return true;
  if (isUnrecordedSender(request.agentSenderProvenance)) return true;
  if (
    request.agentSenderProvenance !== undefined ||
    request.botModeOrigins !== undefined
  )
    return false;
  return (
    request.agentSent !== undefined ||
    request.watcherFired !== undefined ||
    request.watcherDeliveryId !== undefined ||
    request.managedDelegationDeliveryId !== undefined ||
    request.delegationNoticeBatchId !== undefined ||
    request.internalRow !== undefined ||
    (request.initiationSource !== undefined &&
      UNNAMED_SOURCES.has(request.initiationSource))
  );
}

export interface MessageSender {
  readonly id: string;
  readonly userMessageSource?: unknown;
  readonly scopedCaller?: unknown;
  readonly watcherFired?: unknown;
  readonly botModeOrigins?: unknown;
  readonly botModeOriginsUnrecorded?: unknown;
  readonly agentSent?: unknown;
}

export function messageOrigins(message: MessageSender): BotModeOrigins | null {
  if (isEgressHeldTriggerKind(field(message.watcherFired, 'kind'))) return null;
  if (isSlackAmbientMessageId(message.id)) return null;
  const kept = parseBotModeOrigins(message.botModeOrigins);
  if (kept.kind === 'garbled') return null;
  if (kept.kind === 'set') return kept.origins;
  return message.agentSent === undefined ||
    message.botModeOriginsUnrecorded === true ||
    isOwnerChatAppMessage(message.agentSent) ||
    isManagedDelegateMessage(message.agentSent)
    ? NO_BOT_MODE_ORIGINS
    : null;
}

const PERSON_ROW_SOURCES: ReadonlySet<unknown> = new Set([
  undefined,
  'human',
  'auto_resume',
]);

export function isUnrecordedMessage(message: MessageSender): boolean {
  return (
    message.botModeOriginsUnrecorded === true ||
    (message.botModeOrigins === undefined &&
      (message.agentSent !== undefined ||
        message.watcherFired !== undefined ||
        message.scopedCaller === true ||
        !PERSON_ROW_SOURCES.has(message.userMessageSource)))
  );
}

export interface StoredInputRow {
  readonly id: string;
  readonly payload?: ChatSendMessageRequest;
  readonly attempts: readonly {
    readonly payloadSnapshot?: ChatSendMessageRequest;
  }[];
}

export function chatInputOrigins(chat: {
  readonly rows: readonly StoredInputRow[];
  readonly queued: readonly (ChatSendMessageRequest | undefined)[];
  readonly messages: readonly MessageSender[];
}): BotId[] | null {
  const union: BotId[] = [];
  const add = (request: ChatSendMessageRequest | undefined): boolean => {
    const origins = requestOrigins(request);
    if (origins === null) return false;
    if (origins !== UNPLACEABLE) union.push(...origins);
    return true;
  };
  for (const row of chat.rows) {
    if (isSlackAmbientMessageId(row.id)) return null;
    for (const request of [
      row.payload,
      ...row.attempts.map((attempt) => attempt.payloadSnapshot),
    ])
      if (!add(request)) return null;
  }
  for (const request of chat.queued) if (!add(request)) return null;
  const rowIds = new Set(chat.rows.map((row) => row.id));
  for (const message of chat.messages) {
    if (rowIds.has(message.id)) continue;
    const origins = messageOrigins(message);
    if (origins === null) return null;
    union.push(...origins);
  }
  return union;
}

export function isUnrecordedRow(row: StoredInputRow): boolean {
  return [
    row.payload,
    ...row.attempts.map((attempt) => attempt.payloadSnapshot),
  ].some(isUnrecordedRequest);
}

export type ChatInputBotOrigins = RoutedBotModeOrigins;

const FIELD_FLOOR: ChatInputBotOrigins = Object.freeze({ kind: 'floor' });

export interface ChatInputBotOriginsState {
  readonly tabsFile: { readonly tabs: readonly PersistedChatTab[] };
  readonly runtimeByChatId: Readonly<
    Record<string, ChatRuntimeState | undefined>
  >;
}

export function chatInputBotOriginsField(
  state: ChatInputBotOriginsState,
  chatId: string,
  page: readonly MessageSender[],
): ChatInputBotOrigins | undefined {
  const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
  if (tab === undefined) return undefined;
  const ledger = tab.inputDelivery;
  if (ledger !== undefined && !isInputLedger(ledger)) return undefined;
  const runtime = state.runtimeByChatId[chatId];
  const queued = runtime?.queuedMessages ?? [];
  const held = new Set(queued.map(({ id }) => id));
  if ((runtime?.queuedMessageIds ?? []).some((id) => !held.has(id)))
    return undefined;
  const union = chatInputOrigins({
    rows: ledger?.rows ?? [],
    queued: queued.map(({ request }) => request),
    messages: page,
  });
  if (union === null) return FIELD_FLOOR;
  const carried = carryBotModeOrigins(union, undefined);
  return carried.ok ? { kind: 'set', origins: carried.origins } : FIELD_FLOOR;
}
