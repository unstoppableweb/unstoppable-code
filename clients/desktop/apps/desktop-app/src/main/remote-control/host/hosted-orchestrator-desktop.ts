import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
  isBotId,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import type { BotGlyph } from '@canopy/protocol/bot-glyph';
import {
  ORCHESTRATOR_LABEL,
  orchestratorDisplayName,
} from '@canopy/protocol/ui-labels';
import {
  MESSAGING_CHANNEL_IDS,
  MESSAGING_CHANNELS,
  isMessagingChannelId,
  messagingChannelListening,
  type MessagingChannelId,
} from '@canopy/protocol/messaging-channels';
import {
  HOSTED_MESSAGING_REQUESTS_OFF_REFUSALS,
  HOSTED_MESSAGING_REQUESTS_UNAVAILABLE_REFUSALS,
  SLACK_THREAD_JUST_CLOSED_REFUSAL,
  SLACK_THREAD_PRIMARY_UNAVAILABLE_REFUSAL,
  SLACK_THREAD_REMOVED_REFUSAL,
  SLACK_THREAD_TOO_LONG_REFUSAL,
  type HostedSlackTurnAgent,
  type HostedSlackTurnStatus,
  type HostedSlackTurnWatchers,
} from '@canopy/protocol/remote-control/channels';
import { isRootUserTurnBoundary } from '@canopy/agent-transcript/lib/turn-boundary';
import type {
  ChatCommand,
  ChatCommandRequest,
  ChatCommandResult,
  ChatGetStateRequest,
  ChatTranscriptPageRequest,
  ChatStateSnapshot,
} from '@canopy/desktop-shared/types';
import type { TranscriptPage } from '@canopy/agent-transcript/transcript-storage';
import { writeFileAtomically } from '../../lib/atomic-file';
import { RpcPublicError } from '../transport/rpc-peer';
import {
  createWorkEntry,
  listWorkEntryIds,
  readWorkEntriesFile,
} from '../../lib/cowork-work-entries';
import { resolveBotChatStartSelection } from '../../agents/agent-default-model';
import {
  getAppAdvisorMessagingConversationsFilePath,
  getAppAdvisorSlackConversationsFilePath,
} from '../../lib/paths';
import { logMainProcessWarn } from '../../lib/main-process-logging';
import { getFeatureFlagService } from '../../feature-flags';
import { messagingChannelEnabled } from '../messaging-channel-enabled';
import { readPreferencesFile } from '../../lib/preferences-store';
import { allowsAutomaticCall } from '../../local-only/policy';
import { slackTurnReplying } from './slack-turn-replying';
import { NewerMessagingRecordError } from './hosted-chat-dispatch';
import type {
  HostedChatAttribution,
  HostedOrchestratorDeps,
  HostedSlackAgent,
  HostedSlackRequestsState,
  HostedSlackTabOutcome,
} from './hosted-chat-dispatch';
import {
  remoteCreateTabNoModelMessage,
  resolveRemoteCreateTabSeed,
} from './remote-chat-create';

const MAX_RECORDED_ENTRY_IDS = 50;

const MAX_RECORDED_CHATS = 2000;

function trimRecordedChats(
  chats: readonly ConversationChat[],
): ConversationChat[] {
  const pinned = chats.filter((chat) => chat.entryId === BOT_PRIMARY_SCOPE_ID);
  const room = Math.max(MAX_RECORDED_CHATS - pinned.length, 1);
  const others = chats.filter((chat) => chat.entryId !== BOT_PRIMARY_SCOPE_ID);
  const kept = new Set(others.slice(Math.max(others.length - room, 0)));
  return chats.filter(
    (chat) => chat.entryId === BOT_PRIMARY_SCOPE_ID || kept.has(chat),
  );
}

const MAX_CLOSED_TAB_PAGES = 40;

export interface SlackWatcherFactsRequest {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly from: number;
  readonly to?: number;
}

export interface HostedOrchestratorChatReads {
  getState(request: ChatGetStateRequest): Promise<ChatStateSnapshot>;
  transcriptPage(request: ChatTranscriptPageRequest): Promise<TranscriptPage>;
  watcherFacts?(
    request: SlackWatcherFactsRequest,
  ): Promise<HostedSlackTurnWatchers>;
}

export function slackThreadUpdatesWakeAllowed(): boolean {
  return (
    getFeatureFlagService().isEnabled(
      CLIENT_FEATURE_FLAGS.canopyDesktopSlackOrchestratorRequests.key,
    ) && allowsAutomaticCall('slack.thread-updates-wake')
  );
}

interface ChannelConversations {
  readonly entryId: string | null;
  readonly pendingEntryId?: string;
  readonly entryIds: readonly string[];
  readonly chats: readonly ConversationChat[];
}

type LaterChannel = Exclude<MessagingChannelId, 'slack'>;

function isLaterChannel(value: string): value is LaterChannel {
  return isMessagingChannelId(value) && value !== 'slack';
}

interface SlackRecord extends ChannelConversations {
  readonly rest: Readonly<Record<string, unknown>>;
}

const LATER_RECORD_VERSION = 1;

interface SavedDeliveries {
  readonly fallbacks: readonly SlackFallback[];
  readonly deliveries: readonly SlackDelivery[];
}

interface SlackAgentsRecord extends SavedDeliveries {
  readonly bots: readonly BotConversations[];
  readonly threads: readonly SlackThreadAgent[];
  readonly unrouted: readonly string[];
}

interface SlackFallback {
  readonly chatId: string;
  readonly userMessageId: string;
}

interface SlackDelivery extends SlackFallback {
  readonly botId: BotId;
}

interface BotConversations extends ChannelConversations {
  readonly botId: BotId;
}

interface SlackThreadAgent {
  readonly chatId: string;
  readonly botId: BotId;
}

const EMPTY_SLACK_AGENTS: SlackAgentsRecord = {
  bots: [],
  threads: [],
  unrouted: [],
  fallbacks: [],
  deliveries: [],
};

interface ChannelAgentsRecord extends SavedDeliveries {
  readonly bots: readonly BotConversations[];
  readonly threads: readonly SlackThreadAgent[];
}

const EMPTY_CHANNEL_AGENTS: ChannelAgentsRecord = {
  bots: [],
  threads: [],
  fallbacks: [],
  deliveries: [],
};

interface LaterRecord {
  readonly channels: Partial<Record<LaterChannel, ChannelConversations>>;
  readonly slackAgents: SlackAgentsRecord;
  readonly channelAgents: Partial<Record<LaterChannel, ChannelAgentsRecord>>;
  readonly otherChannelAgents: Readonly<Record<string, unknown>>;
  readonly otherChannels: Readonly<Record<string, unknown>>;
  readonly rest: Readonly<Record<string, unknown>>;
}

interface NewerRecord {
  readonly newer: number;
}

interface UnreadableRecord {
  readonly unreadable: string;
}

interface ConversationChat {
  readonly chatId: string;
  readonly entryId: string;
}

const EMPTY_CHANNEL: ChannelConversations = {
  entryId: null,
  entryIds: [],
  chats: [],
};

const EMPTY_SLACK_RECORD: SlackRecord = { ...EMPTY_CHANNEL, rest: {} };

const EMPTY_LATER_RECORD: LaterRecord = {
  channels: {},
  slackAgents: EMPTY_SLACK_AGENTS,
  channelAgents: {},
  otherChannelAgents: {},
  otherChannels: {},
  rest: {},
};

const CHANNEL_KEYS: readonly string[] = [
  'version',
  'entryId',
  'pendingEntryId',
  'entryIds',
  'chats',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function otherKeys(
  value: Record<string, unknown>,
  known: readonly string[],
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value).filter(([key]) => !known.includes(key)),
  );
}

function parseChannel(value: Record<string, unknown>): ChannelConversations {
  const entryIds = Array.isArray(value.entryIds)
    ? value.entryIds.filter((id): id is string => typeof id === 'string')
    : [];
  return {
    entryId: typeof value.entryId === 'string' ? value.entryId : null,
    ...(typeof value.pendingEntryId === 'string'
      ? { pendingEntryId: value.pendingEntryId }
      : {}),
    entryIds,
    chats: Array.isArray(value.chats)
      ? value.chats.flatMap((chat): ConversationChat[] =>
          isRecord(chat) &&
          typeof chat.chatId === 'string' &&
          typeof chat.entryId === 'string'
            ? [{ chatId: chat.chatId, entryId: chat.entryId }]
            : [],
        )
      : [],
  };
}

function ownFields(next: ChannelConversations): ChannelConversations {
  return {
    entryId: next.entryId,
    ...(next.pendingEntryId === undefined
      ? {}
      : { pendingEntryId: next.pendingEntryId }),
    entryIds: next.entryIds,
    chats: next.chats,
  };
}

function parseSlackAgents(value: unknown): SlackAgentsRecord {
  if (!isRecord(value)) return EMPTY_SLACK_AGENTS;
  const unrouted = Array.isArray(value.unrouted)
    ? value.unrouted.filter(
        (chatId): chatId is string => typeof chatId === 'string',
      )
    : [];
  return {
    bots: parseBotParts(value.bots),
    threads: parseThreadAgents(value.threads),
    unrouted,
    ...parseDeliveries(value),
  };
}

function parseDeliveries(value: Record<string, unknown>): SavedDeliveries {
  return {
    fallbacks: Array.isArray(value.fallbacks)
      ? value.fallbacks
          .slice(-MAX_RECORDED_CHATS)
          .flatMap((row): SlackFallback[] =>
            isRecord(row) &&
            typeof row.chatId === 'string' &&
            typeof row.userMessageId === 'string'
              ? [{ chatId: row.chatId, userMessageId: row.userMessageId }]
              : [],
          )
      : [],
    deliveries: Array.isArray(value.deliveries)
      ? value.deliveries
          .slice(-MAX_RECORDED_CHATS)
          .flatMap((row): SlackDelivery[] =>
            isRecord(row) &&
            typeof row.chatId === 'string' &&
            typeof row.userMessageId === 'string' &&
            typeof row.botId === 'string' &&
            isBotId(row.botId)
              ? [
                  {
                    chatId: row.chatId,
                    userMessageId: row.userMessageId,
                    botId: row.botId,
                  },
                ]
              : [],
          )
      : [],
  };
}

function parseBotParts(value: unknown): BotConversations[] {
  return Array.isArray(value)
    ? value.flatMap((part): BotConversations[] =>
        isRecord(part) &&
        typeof part.botId === 'string' &&
        isBotId(part.botId) &&
        part.botId !== APP_ADVISOR_BOT_ID
          ? [{ ...parseChannel(part), botId: part.botId }]
          : [],
      )
    : [];
}

function parseThreadAgents(value: unknown): SlackThreadAgent[] {
  return Array.isArray(value)
    ? value.flatMap((row): SlackThreadAgent[] =>
        isRecord(row) &&
        typeof row.chatId === 'string' &&
        typeof row.botId === 'string' &&
        isBotId(row.botId)
          ? [{ chatId: row.chatId, botId: row.botId }]
          : [],
      )
    : [];
}

function parseChannelAgents(
  value: unknown,
): Pick<LaterRecord, 'channelAgents' | 'otherChannelAgents'> {
  if (!isRecord(value)) return { channelAgents: {}, otherChannelAgents: {} };
  const channelAgents: Partial<Record<LaterChannel, ChannelAgentsRecord>> = {};
  const parts = Object.entries(value);
  for (const [key, part] of parts) {
    if (isLaterChannel(key) && isRecord(part))
      channelAgents[key] = {
        bots: parseBotParts(part.bots),
        threads: parseThreadAgents(part.threads),
        ...parseDeliveries(part),
      };
  }
  return {
    channelAgents,
    otherChannelAgents: Object.fromEntries(
      parts.filter(([key]) => !isLaterChannel(key)),
    ),
  };
}

function parseSlackRecord(value: unknown): SlackRecord | null {
  if (!isRecord(value) || value.version !== 1) return null;
  return { ...parseChannel(value), rest: otherKeys(value, CHANNEL_KEYS) };
}

function parseLaterRecord(
  value: unknown,
): LaterRecord | NewerRecord | UnreadableRecord {
  if (!isRecord(value)) return { unreadable: 'unexpected shape' };
  const version = value.version;
  if (typeof version === 'number' && version > LATER_RECORD_VERSION)
    return { newer: version };
  if (version !== LATER_RECORD_VERSION)
    return { unreadable: 'unexpected version' };
  if (value.channels !== undefined && !isRecord(value.channels))
    return { unreadable: 'unexpected shape' };
  const channels: Partial<Record<LaterChannel, ChannelConversations>> = {};
  const parts = Object.entries(value.channels ?? {});
  for (const [key, part] of parts) {
    if (isLaterChannel(key) && isRecord(part))
      channels[key] = parseChannel(part);
  }
  return {
    channels,
    slackAgents: parseSlackAgents(value.slackAgents),
    ...parseChannelAgents(value.channelAgents),
    otherChannels: Object.fromEntries(
      parts.filter(([key]) => !isLaterChannel(key)),
    ),
    rest: otherKeys(value, [
      'version',
      'channels',
      'slackAgents',
      'channelAgents',
    ]),
  };
}

async function readJson(
  path: string,
): Promise<{ readonly value: unknown } | UnreadableRecord | null> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    const value: unknown = JSON.parse(text);
    return { value };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { unreadable: error.message };
  }
}

async function peekSlackRecord(): Promise<SlackRecord | UnreadableRecord> {
  const json = await readJson(getAppAdvisorSlackConversationsFilePath());
  if (json === null) return EMPTY_SLACK_RECORD;
  if ('unreadable' in json) return json;
  return parseSlackRecord(json.value) ?? { unreadable: 'unexpected shape' };
}

async function peekLaterRecord(): Promise<
  LaterRecord | NewerRecord | UnreadableRecord
> {
  const json = await readJson(getAppAdvisorMessagingConversationsFilePath());
  if (json === null) return EMPTY_LATER_RECORD;
  if ('unreadable' in json) return json;
  return parseLaterRecord(json.value);
}

async function laterRecordServes(): Promise<boolean> {
  const record = await peekLaterRecord().catch(() => null);
  return record !== null && !('newer' in record);
}

async function readChannelForReads(
  channel: MessagingChannelId,
): Promise<ChannelConversations> {
  if (channel === 'slack') {
    const record = await peekSlackRecord();
    return 'unreadable' in record ? EMPTY_CHANNEL : record;
  }
  return laterPart(await peekLaterRecord().catch((): null => null), channel);
}

function laterPart(
  record: LaterRecord | NewerRecord | UnreadableRecord | null,
  channel: LaterChannel,
): ChannelConversations {
  return record !== null && 'channels' in record
    ? (record.channels[channel] ?? EMPTY_CHANNEL)
    : EMPTY_CHANNEL;
}

async function readPartsForReads(): Promise<
  (channel: MessagingChannelId) => ChannelConversations
> {
  const [slack, later] = await Promise.all([
    readChannelForReads('slack'),
    peekLaterRecord().catch((): null => null),
  ]);
  return (channel) => (channel === 'slack' ? slack : laterPart(later, channel));
}

async function setAside(
  path: string,
  message: string,
  error: string,
): Promise<void> {
  const aside = `${path}.corrupt-${Date.now()}`;
  logMainProcessWarn(message, { aside, error });
  await rename(path, aside).catch((cause: unknown) => {
    if (!(isRecord(cause) && cause.code === 'ENOENT')) throw cause;
  });
}

async function readSlackRecord(): Promise<SlackRecord> {
  const record = await peekSlackRecord();
  if (!('unreadable' in record)) return record;
  await setAside(
    getAppAdvisorSlackConversationsFilePath(),
    'Slack conversations record unreadable; set aside and starting over',
    record.unreadable,
  );
  return EMPTY_SLACK_RECORD;
}

async function peekSupportedLaterRecord(): Promise<
  LaterRecord | UnreadableRecord
> {
  const record = await peekLaterRecord();
  if ('newer' in record)
    throw new NewerMessagingRecordError(
      `Messaging conversations record version ${record.newer} is newer than this app reads.`,
    );
  return record;
}

async function readLaterRecord(): Promise<LaterRecord> {
  const record = await peekSupportedLaterRecord();
  if (!('unreadable' in record)) return record;
  await setAside(
    getAppAdvisorMessagingConversationsFilePath(),
    'Messaging conversations record unreadable; set aside and starting over',
    record.unreadable,
  );
  return EMPTY_LATER_RECORD;
}

async function writeJson(
  path: string,
  value: unknown,
  namespace:
    | 'app_advisor_slack_conversations'
    | 'app_advisor_messaging_conversations',
): Promise<void> {
  await writeFileAtomically(path, JSON.stringify(value, null, 2), {
    mode: 0o600,
    admittedWriter: {
      namespace,
      writer: 'electron_main',
      module: 'main/remote-control/host/hosted-orchestrator-desktop',
    },
  });
}

async function writeSlackRecord(record: SlackRecord): Promise<void> {
  const path = getAppAdvisorSlackConversationsFilePath();
  await mkdir(dirname(path), { recursive: true });
  await writeJson(
    path,
    { ...record.rest, version: 1, ...ownFields(record) },
    'app_advisor_slack_conversations',
  );
}

async function writeLaterRecord(record: LaterRecord): Promise<void> {
  const path = getAppAdvisorMessagingConversationsFilePath();
  await mkdir(dirname(path), { recursive: true });
  await writeJson(
    path,
    {
      ...record.rest,
      version: LATER_RECORD_VERSION,
      channels: { ...record.otherChannels, ...record.channels },
      ...(record.slackAgents.bots.length === 0 &&
      record.slackAgents.threads.length === 0 &&
      record.slackAgents.unrouted.length === 0 &&
      record.slackAgents.fallbacks.length === 0 &&
      record.slackAgents.deliveries.length === 0
        ? {}
        : {
            slackAgents: {
              bots: record.slackAgents.bots.map((part) => ({
                botId: part.botId,
                ...ownFields(part),
              })),
              threads: record.slackAgents.threads,
              unrouted: record.slackAgents.unrouted,
              fallbacks: record.slackAgents.fallbacks,
              deliveries: record.slackAgents.deliveries,
            },
          }),
      ...channelAgentsField(record),
    },
    'app_advisor_messaging_conversations',
  );
}

function channelAgentsField(record: LaterRecord): {
  readonly channelAgents?: Record<string, unknown>;
} {
  const written: Record<string, unknown> = Object.fromEntries(
    Object.entries(record.otherChannelAgents),
  );
  for (const [channel, part] of Object.entries(record.channelAgents)) {
    if (
      part === undefined ||
      (part.bots.length === 0 &&
        part.threads.length === 0 &&
        part.fallbacks.length === 0 &&
        part.deliveries.length === 0)
    )
      continue;
    written[channel] = {
      bots: part.bots.map((bot) => ({ botId: bot.botId, ...ownFields(bot) })),
      threads: part.threads,
      ...(part.fallbacks.length === 0 ? {} : { fallbacks: part.fallbacks }),
      ...(part.deliveries.length === 0 ? {} : { deliveries: part.deliveries }),
    };
  }
  return Object.keys(written).length === 0 ? {} : { channelAgents: written };
}

interface LockedPart {
  readonly own: ChannelConversations;
  write(next: ChannelConversations): Promise<void>;
}

function slackPart(record: SlackRecord): LockedPart {
  return {
    own: record,
    write: (next) =>
      writeSlackRecord({ ...ownFields(next), rest: record.rest }),
  };
}

async function lockedPart(channel: MessagingChannelId): Promise<LockedPart> {
  if (channel === 'slack') return slackPart(await readSlackRecord());
  const record = await readLaterRecord();
  return {
    own: record.channels[channel] ?? EMPTY_CHANNEL,
    write: (next) =>
      writeLaterRecord({
        ...record,
        channels: { ...record.channels, [channel]: ownFields(next) },
      }),
  };
}

async function lockedBotPart(botId: BotId): Promise<LockedPart> {
  const record = await readLaterRecord();
  const agents = record.slackAgents;
  return {
    own: agents.bots.find((part) => part.botId === botId) ?? EMPTY_CHANNEL,
    write: (next) =>
      writeLaterRecord({
        ...record,
        slackAgents: {
          ...agents,
          bots: [
            ...agents.bots.filter((part) => part.botId !== botId),
            { ...ownFields(next), botId },
          ],
        },
      }),
  };
}

async function lockedChannelBotPart(
  channel: LaterChannel,
  botId: BotId,
): Promise<LockedPart> {
  const record = await readLaterRecord();
  const agents = record.channelAgents[channel] ?? EMPTY_CHANNEL_AGENTS;
  return {
    own: agents.bots.find((part) => part.botId === botId) ?? EMPTY_CHANNEL,
    write: (next) =>
      writeLaterRecord({
        ...record,
        channelAgents: {
          ...record.channelAgents,
          [channel]: {
            ...agents,
            bots: [
              ...agents.bots.filter((part) => part.botId !== botId),
              { ...ownFields(next), botId },
            ],
          },
        },
      }),
  };
}

async function readSlackAgentsForReads(): Promise<SlackAgentsRecord> {
  const record = await peekLaterRecord().catch((): null => null);
  return record !== null && 'slackAgents' in record
    ? record.slackAgents
    : EMPTY_SLACK_AGENTS;
}

async function readChannelAgentsForReads(
  channel: LaterChannel,
): Promise<ChannelAgentsRecord> {
  const record = await peekLaterRecord().catch((): null => null);
  return record !== null && 'channelAgents' in record
    ? (record.channelAgents[channel] ?? EMPTY_CHANNEL_AGENTS)
    : EMPTY_CHANNEL_AGENTS;
}

interface ConversationsHome {
  readonly projectId: string;
  readonly botId: BotId;
  read(): Promise<ChannelConversations>;
  lock(): Promise<LockedPart>;
}

function orchestratorHome(channel: MessagingChannelId): ConversationsHome {
  return {
    projectId: APP_ADVISOR_PROJECT_ID,
    botId: APP_ADVISOR_BOT_ID,
    read: () => readChannelForReads(channel),
    lock: () => lockedPart(channel),
  };
}

function botSlackHome(botId: BotId): ConversationsHome {
  return {
    projectId: projectIdForBotId(botId),
    botId,
    read: async () =>
      (await readSlackAgentsForReads()).bots.find(
        (part) => part.botId === botId,
      ) ?? EMPTY_CHANNEL,
    lock: () => lockedBotPart(botId),
  };
}

type ReadableHome = Pick<ConversationsHome, 'projectId' | 'botId' | 'read'>;

function botChannelHome(
  channel: LaterChannel,
  botId: BotId,
): ConversationsHome {
  return {
    projectId: projectIdForBotId(botId),
    botId,
    read: async () =>
      (await readChannelAgentsForReads(channel)).bots.find(
        (part) => part.botId === botId,
      ) ?? EMPTY_CHANNEL,
    lock: () => lockedChannelBotPart(channel, botId),
  };
}

function homeOf(channel: MessagingChannelId, botId: BotId): ConversationsHome {
  if (botId === APP_ADVISOR_BOT_ID) return orchestratorHome(channel);
  return channel === 'slack'
    ? botSlackHome(botId)
    : botChannelHome(channel, botId);
}

function channelHomeFor(
  channel: MessagingChannelId,
  agent: HostedSlackAgent | undefined,
): ConversationsHome {
  if (channel === 'slack') return slackHomeFor(agent);
  return agent === undefined ||
    !isBotId(agent.botId) ||
    agent.botId === APP_ADVISOR_BOT_ID
    ? orchestratorHome(channel)
    : botChannelHome(channel, agent.botId);
}

function slackHomeFor(agent: HostedSlackAgent | undefined): ConversationsHome {
  return agent === undefined || !isBotId(agent.botId)
    ? orchestratorHome('slack')
    : agent.botId === APP_ADVISOR_BOT_ID
      ? orchestratorHome('slack')
      : botSlackHome(agent.botId);
}

async function readOpenPrimaryChatId(
  botId: BotId = APP_ADVISOR_BOT_ID,
): Promise<string | null> {
  const { readPersonSendPrimaryChatId } =
    await import('../../bots/bot-chat-scope');
  return readPersonSendPrimaryChatId(botId);
}

let entryQueue: Promise<unknown> = Promise.resolve();

function serialized<T>(task: () => Promise<T>): Promise<T> {
  const next = entryQueue.then(task, task);
  entryQueue = next.catch(() => undefined);
  return next;
}

const chatQueues = new Map<string, Promise<unknown>>();

function serializedForChat<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = chatQueues.get(key) ?? Promise.resolve();
  const next = previous.then(task, task);
  const settled = next.catch(() => undefined);
  chatQueues.set(key, settled);
  void settled.then(() => {
    if (chatQueues.get(key) === settled) chatQueues.delete(key);
  });
  return next;
}

export function resolveConversationsEntry(
  channel: MessagingChannelId,
): Promise<string> {
  return serialized(async () =>
    resolveEntry(await lockedPart(channel), channel),
  );
}

export function resolveBotSlackConversationsEntry(
  botId: BotId,
): Promise<string> {
  return serialized(async () =>
    resolveEntry(await lockedBotPart(botId), 'slack', projectIdForBotId(botId)),
  );
}

function resolveBotChannelConversationsEntry(
  channel: LaterChannel,
  botId: BotId,
): Promise<string> {
  return serialized(async () =>
    resolveEntry(
      await lockedChannelBotPart(channel, botId),
      channel,
      projectIdForBotId(botId),
    ),
  );
}

async function resolveEntry(
  part: LockedPart,
  channel: MessagingChannelId,
  projectId: string = APP_ADVISOR_PROJECT_ID,
): Promise<string> {
  const own = part.own;
  const live = await listWorkEntryIds(projectId);
  if (own.entryId !== null && live.includes(own.entryId)) return own.entryId;
  const entryId = own.pendingEntryId ?? randomUUID();
  if (own.pendingEntryId === undefined)
    await part.write({ ...own, pendingEntryId: entryId });
  await createWorkEntry(projectId, {
    id: entryId,
    title: MESSAGING_CHANNELS[channel].conversationsTitle,
  });
  await part.write({
    entryId,
    entryIds: [...own.entryIds.filter((id) => id !== entryId), entryId].slice(
      -MAX_RECORDED_ENTRY_IDS,
    ),
    chats: own.chats,
  });
  return entryId;
}

export function resolveSlackThreadScope(chatId: string): Promise<string> {
  return serialized(async () => {
    const record = await readSlackRecord();
    const last = record.chats.find((chat) => chat.chatId === chatId);
    if (last?.entryId === BOT_PRIMARY_SCOPE_ID) return BOT_PRIMARY_SCOPE_ID;
    return resolveEntry(slackPart(record), 'slack');
  });
}

function recordConversationChat(
  home: ConversationsHome,
  entryId: string,
  chatId: string,
): Promise<void> {
  return serialized(async () => {
    const part = await home.lock();
    const own = part.own;
    const last = own.chats.find((chat) => chat.chatId === chatId);
    if (last?.entryId === entryId) return;
    await part.write({
      ...own,
      chats: trimRecordedChats([
        ...own.chats.filter((chat) => chat.chatId !== chatId),
        { chatId, entryId },
      ]),
    });
  });
}

export async function isConversationsChat(
  channel: MessagingChannelId,
  entryId: string,
  chatId: string,
): Promise<boolean> {
  const own = await readChannelForReads(channel);
  if (entryId === BOT_PRIMARY_SCOPE_ID) {
    if (
      channel !== 'slack' ||
      !own.chats.some(
        (chat) =>
          chat.chatId === chatId && chat.entryId === BOT_PRIMARY_SCOPE_ID,
      )
    )
      return false;
    const primaryChatId = await readOpenPrimaryChatId();
    return primaryChatId !== null && primaryChatId !== chatId;
  }
  if (own.entryId !== entryId && !own.entryIds.includes(entryId)) return false;
  if (
    !own.chats.some(
      (chat) => chat.chatId === chatId && chat.entryId !== BOT_PRIMARY_SCOPE_ID,
    )
  )
    return false;
  return (await listWorkEntryIds(APP_ADVISOR_PROJECT_ID)).includes(entryId);
}

export async function isSlackConversationsChat(
  projectId: string,
  entryId: string,
  chatId: string,
): Promise<boolean> {
  if (projectId === APP_ADVISOR_PROJECT_ID)
    return isConversationsChat('slack', entryId, chatId);
  const part = (await readSlackAgentsForReads()).bots.find(
    (each) => projectIdForBotId(each.botId) === projectId,
  );
  if (part === undefined || !holdsChat(part, entryId, chatId)) return false;
  return (await listWorkEntryIds(projectId)).includes(entryId);
}

function holdsChat(
  part: ChannelConversations,
  entryId: string,
  chatId: string,
): boolean {
  return (
    (part.entryId === entryId || part.entryIds.includes(entryId)) &&
    part.chats.some((chat) => chat.chatId === chatId)
  );
}

export async function slackChatReadProject(
  entryId: string,
  chatId: string,
): Promise<string | null> {
  if (await isConversationsChat('slack', entryId, chatId))
    return APP_ADVISOR_PROJECT_ID;
  const part = (await readSlackAgentsForReads()).bots.find((each) =>
    holdsChat(each, entryId, chatId),
  );
  if (part === undefined) return null;
  const projectId = projectIdForBotId(part.botId);
  return (await listWorkEntryIds(projectId)).includes(entryId)
    ? projectId
    : null;
}

export async function channelChatReadProject(
  channel: LaterChannel,
  entryId: string,
  chatId: string,
): Promise<string | null> {
  if (await isConversationsChat(channel, entryId, chatId))
    return APP_ADVISOR_PROJECT_ID;
  const part = (await readChannelAgentsForReads(channel)).bots.find((each) =>
    holdsChat(each, entryId, chatId),
  );
  if (part === undefined) return null;
  const projectId = projectIdForBotId(part.botId);
  return (await listWorkEntryIds(projectId)).includes(entryId)
    ? projectId
    : null;
}

export async function readSlackThreadAgent(
  chatId: string,
): Promise<BotId | null> {
  const record = await peekSupportedLaterRecord();
  const agents =
    'slackAgents' in record ? record.slackAgents : EMPTY_SLACK_AGENTS;
  const routed = agents.threads.find((row) => row.chatId === chatId);
  if (routed !== undefined) return routed.botId;
  if (agents.unrouted.includes(chatId)) return null;
  const orchestrator = await readChannelForReads('slack');
  return orchestrator.chats.some((chat) => chat.chatId === chatId)
    ? APP_ADVISOR_BOT_ID
    : null;
}

export function recordSlackThreadAgent(
  chatId: string,
  botId: BotId,
): Promise<void> {
  return serialized(async () => {
    const record = await readLaterRecord();
    const agents = record.slackAgents;
    if (
      agents.threads.find((row) => row.chatId === chatId)?.botId === botId &&
      !agents.unrouted.includes(chatId)
    )
      return;
    const threads = [
      ...agents.threads.filter((row) => row.chatId !== chatId),
      { chatId, botId },
    ];
    await writeLaterRecord({
      ...record,
      slackAgents: {
        ...agents,
        threads: threads.slice(
          Math.max(threads.length - MAX_RECORDED_CHATS, 0),
        ),
        unrouted: agents.unrouted.filter((each) => each !== chatId),
      },
    });
  });
}

export function markSlackChatUnrouted(
  chatId: string,
  userMessageId: string,
  options?: { readonly pairOnly: true },
): Promise<void> {
  function withFallback(record: LaterRecord): LaterRecord {
    const agents = record.slackAgents;
    const unrouted =
      options?.pairOnly ||
      agents.unrouted.includes(chatId) ||
      agents.threads.some((row) => row.chatId === chatId)
        ? agents.unrouted
        : [...agents.unrouted, chatId].slice(-MAX_RECORDED_CHATS);
    return {
      ...record,
      slackAgents: {
        ...agents,
        unrouted,
        fallbacks: [...agents.fallbacks, { chatId, userMessageId }].slice(
          -MAX_RECORDED_CHATS,
        ),
      },
    };
  }
  return serialized(async () => {
    const record = await readLaterRecord();
    try {
      await writeLaterRecord(withFallback(record));
    } catch (error) {
      await writeLaterRecord(withFallback(await readLaterRecord()));
      throw error;
    }
  });
}

export async function readDelivery(
  channel: MessagingChannelId,
  chatId: string,
  userMessageId: string,
): Promise<BotId | null> {
  const record = await peekSupportedLaterRecord();
  if (!('slackAgents' in record)) return null;
  const { deliveries, fallbacks } =
    channel === 'slack'
      ? record.slackAgents
      : (record.channelAgents[channel] ?? EMPTY_CHANNEL_AGENTS);
  const same = (row: SlackFallback): boolean =>
    row.chatId === chatId && row.userMessageId === userMessageId;
  return (
    deliveries.find(same)?.botId ??
    (fallbacks.some(same) ? APP_ADVISOR_BOT_ID : null)
  );
}

function withDelivery(
  saved: SavedDeliveries,
  { chatId, userMessageId, botId }: SlackDelivery,
): SavedDeliveries | null {
  const { fallbacks, deliveries } = saved;
  const toOrchestrator = botId === APP_ADVISOR_BOT_ID;
  const rows: readonly SlackFallback[] = toOrchestrator
    ? fallbacks
    : deliveries;
  if (
    rows.some(
      (row) => row.chatId === chatId && row.userMessageId === userMessageId,
    )
  )
    return null;
  return toOrchestrator
    ? {
        deliveries,
        fallbacks: [...fallbacks, { chatId, userMessageId }].slice(
          -MAX_RECORDED_CHATS,
        ),
      }
    : {
        fallbacks,
        deliveries: [...deliveries, { chatId, userMessageId, botId }].slice(
          -MAX_RECORDED_CHATS,
        ),
      };
}

export function recordDelivery(
  channel: MessagingChannelId,
  chatId: string,
  userMessageId: string,
  botId: BotId,
): Promise<void> {
  return serialized(async () => {
    const record = await readLaterRecord();
    const delivery = { chatId, userMessageId, botId };
    if (channel === 'slack') {
      const saved = withDelivery(record.slackAgents, delivery);
      if (saved === null) return;
      await writeLaterRecord({
        ...record,
        slackAgents: { ...record.slackAgents, ...saved },
      });
      return;
    }
    const agents = record.channelAgents[channel] ?? EMPTY_CHANNEL_AGENTS;
    const saved = withDelivery(agents, delivery);
    if (saved === null) return;
    await writeLaterRecord({
      ...record,
      channelAgents: {
        ...record.channelAgents,
        [channel]: { ...agents, ...saved },
      },
    });
  });
}

export async function botHoldsSlackChat(
  botId: BotId,
  chatId: string,
): Promise<boolean> {
  const home = botSlackHome(botId);
  const { chats } = await home.read();
  const live = await listWorkEntryIds(home.projectId);
  return chats.some(
    (chat) => chat.chatId === chatId && live.includes(chat.entryId),
  );
}

async function entryHasMessage(
  port: HostedOrchestratorChatReads,
  target: { projectId: string; worktreeId: string; chatId: string },
  userMessageId: string,
): Promise<boolean> {
  const { projectId, worktreeId, chatId } = target;
  const state = await port.getState({ projectId, worktreeId });
  if (
    !state.tabsFile.tabs.some((tab) => tab.id === chatId) &&
    !state.archives.some((archive) => archive.chatId === chatId)
  )
    return false;
  const runtime = state.runtimeByChatId[chatId];
  return (
    runtimeQueues(runtime, userMessageId) ||
    runtime?.activeTurn?.userMessageId === userMessageId ||
    (await transcriptHasMessage(port, target, userMessageId)) !== false
  );
}

export async function botHasDelivery(
  port: HostedOrchestratorChatReads,
  channel: LaterChannel,
  botId: BotId,
  request: { readonly chatId: string; readonly userMessageId: string },
): Promise<boolean> {
  const { chatId, userMessageId } = request;
  const home = homeOf(channel, botId);
  const { projectId } = home;
  const { chats } = await home.read();
  const chat = chats.find((each) => each.chatId === chatId);
  if (
    chat === undefined ||
    !(await listWorkEntryIds(projectId)).includes(chat.entryId)
  )
    return false;
  return entryHasMessage(
    port,
    { projectId, worktreeId: chat.entryId, chatId },
    userMessageId,
  );
}

function keepStrayChat(
  home: ConversationsHome,
  entryId: string,
  chatId: string,
): Promise<void> {
  return serialized(async () => {
    const part = await home.lock();
    const own = part.own;
    const recorded = own.chats.some((chat) => chat.chatId === chatId);
    if (recorded && own.entryIds.includes(entryId)) return;
    await part.write({
      ...own,
      entryIds: [
        entryId,
        ...own.entryIds
          .filter((id) => id !== entryId)
          .slice(1 - MAX_RECORDED_ENTRY_IDS),
      ],
      chats: recorded
        ? own.chats
        : trimRecordedChats([...own.chats, { chatId, entryId }]),
    });
  });
}

export async function findStrayDelivery(
  channel: MessagingChannelId,
  port: HostedOrchestratorChatReads,
  request: { readonly chatId: string; readonly userMessageId: string },
  botIds: readonly BotId[],
): Promise<HostedSlackAgent | null> {
  const { chatId, userMessageId } = request;
  const searched: readonly BotId[] = [APP_ADVISOR_BOT_ID, ...botIds];
  for (const botId of searched) {
    const home = homeOf(channel, botId);
    const { projectId } = home;
    const own = await home.read();
    const { entries } = await readWorkEntriesFile(projectId, { strict: true });
    const strays = entries.filter(
      (entry) =>
        entry.id !== own.entryId &&
        entry.id !== own.pendingEntryId &&
        (own.entryIds.includes(entry.id) ||
          entry.title === MESSAGING_CHANNELS[channel].conversationsTitle ||
          entry.summary?.chats.some((chat) => chat.id === chatId) === true),
    );
    for (const { id: entryId } of strays) {
      const target = { projectId, worktreeId: entryId, chatId };
      if (!(await entryHasMessage(port, target, userMessageId))) continue;
      await keepStrayChat(home, entryId, chatId);
      return { botId, projectId, entryId };
    }
  }
  return null;
}

export async function readChannelThreadAgent(
  channel: LaterChannel,
  chatId: string,
): Promise<BotId | null> {
  const routed = (await readChannelAgentsForReads(channel)).threads.find(
    (row) => row.chatId === chatId,
  );
  if (routed !== undefined) return routed.botId;
  const orchestrator = await readChannelForReads(channel);
  return orchestrator.chats.some((chat) => chat.chatId === chatId)
    ? APP_ADVISOR_BOT_ID
    : null;
}

export function recordChannelThreadAgent(
  channel: LaterChannel,
  chatId: string,
  botId: BotId,
): Promise<void> {
  return serialized(async () => {
    const record = await readLaterRecord();
    const agents = record.channelAgents[channel] ?? EMPTY_CHANNEL_AGENTS;
    if (agents.threads.find((row) => row.chatId === chatId)?.botId === botId)
      return;
    const threads = [
      ...agents.threads.filter((row) => row.chatId !== chatId),
      { chatId, botId },
    ];
    await writeLaterRecord({
      ...record,
      channelAgents: {
        ...record.channelAgents,
        [channel]: {
          ...agents,
          threads: threads.slice(
            Math.max(threads.length - MAX_RECORDED_CHATS, 0),
          ),
        },
      },
    });
  });
}

export async function conversationsChannelOf(
  entryId: string,
  chatId: string,
): Promise<MessagingChannelId | null> {
  if (entryId === BOT_PRIMARY_SCOPE_ID)
    return (await isSlackConversationsChat(
      APP_ADVISOR_PROJECT_ID,
      entryId,
      chatId,
    ))
      ? 'slack'
      : null;
  const partOf = await readPartsForReads();
  const channel = MESSAGING_CHANNEL_IDS.find((candidate) => {
    const own = partOf(candidate);
    return (
      (own.entryId === entryId || own.entryIds.includes(entryId)) &&
      own.chats.some((chat) => chat.chatId === chatId)
    );
  });
  if (channel === undefined) return null;
  return (await listWorkEntryIds(APP_ADVISOR_PROJECT_ID)).includes(entryId)
    ? channel
    : null;
}

export async function conversationsEntryChannels(): Promise<
  ReadonlyMap<string, MessagingChannelId>
> {
  const partOf = await readPartsForReads();
  const channels = new Map<string, MessagingChannelId>();
  for (const channel of MESSAGING_CHANNEL_IDS) {
    const own = partOf(channel);
    for (const entryId of own.entryIds) channels.set(entryId, channel);
    if (own.entryId !== null) channels.set(own.entryId, channel);
  }
  return channels;
}

export async function withConversationChannels<
  T extends { readonly id: string },
>(
  entries: readonly T[],
): Promise<(T & { messagingChannel?: MessagingChannelId })[]> {
  const channels = await conversationsEntryChannels().catch(
    (): ReadonlyMap<string, MessagingChannelId> => new Map(),
  );
  return entries.map((entry) => {
    const channel = channels.get(entry.id);
    return channel === undefined
      ? entry
      : { ...entry, messagingChannel: channel };
  });
}

function stepCommandId(commandId: string, step: string): string {
  return `slack-${step}-${createHash('sha256')
    .update(commandId, 'utf8')
    .digest('hex')
    .slice(0, 32)}`;
}

function succeeded(result: ChatCommandResult): boolean {
  return result.outcome === 'applied' || result.outcome === 'already_applied';
}

function runtimeQueues(
  runtime: ChatStateSnapshot['runtimeByChatId'][string] | undefined,
  userMessageId: string,
): boolean {
  return (
    runtime?.queuedMessageIds.includes(userMessageId) === true ||
    runtime?.queuedMessages?.some(
      (row) =>
        row.id === userMessageId || row.request.userMessageId === userMessageId,
    ) === true
  );
}

async function transcriptHasMessage(
  port: HostedOrchestratorChatReads,
  target: { projectId: string; worktreeId: string; chatId: string },
  userMessageId: string,
): Promise<boolean | 'unknown'> {
  return (await scanTranscript(port, target, userMessageId)).present;
}

interface TranscriptScan {
  readonly present: boolean | 'unknown';
  readonly latest: boolean;
  readonly promptAt?: number;
  readonly nextRootPromptAt?: number;
}

async function scanTranscript(
  port: HostedOrchestratorChatReads,
  target: { projectId: string; worktreeId: string; chatId: string },
  userMessageId: string,
): Promise<TranscriptScan> {
  let before: number | undefined;
  let latest = false;
  let newerRootPromptAt: number | undefined;
  for (let page = 0; page < MAX_CLOSED_TAB_PAGES; page += 1) {
    const result = await port.transcriptPage({
      ...target,
      ...(before === undefined ? {} : { before }),
    });
    if (page === 0) {
      const users = result.messages.filter(
        (message) => message.role === 'user',
      );
      latest = users[users.length - 1]?.id === userMessageId;
    }
    const index = result.messages.findIndex(
      (message) => message.id === userMessageId,
    );
    if (index !== -1) {
      const message = result.messages[index];
      const nextRootPromptAt =
        result.messages.slice(index + 1).find(isRootUserTurnBoundary)
          ?.timestamp ?? newerRootPromptAt;
      return {
        present: true,
        latest,
        ...(message === undefined ? {} : { promptAt: message.timestamp }),
        ...(nextRootPromptAt === undefined ? {} : { nextRootPromptAt }),
      };
    }
    newerRootPromptAt =
      result.messages.find(isRootUserTurnBoundary)?.timestamp ??
      newerRootPromptAt;
    if (result.before === undefined || result.before <= 0)
      return { present: false, latest };
    before = result.before;
  }
  return { present: 'unknown', latest };
}

export interface HostedOrchestratorDesktopDeps {
  readonly chatPort: () => HostedOrchestratorChatReads;
  readonly dispatch: (
    request: ChatCommandRequest,
    attribution: HostedChatAttribution,
  ) => Promise<ChatCommandResult>;
  readonly restoreThread?: (
    request: ChatCommandRequest,
    chatId: string,
    attribution: HostedChatAttribution,
    refusal: () => Promise<string | null>,
  ) => Promise<ChatCommandResult>;
  readonly slackAgent?: HostedOrchestratorDeps['slackAgent'];
  readonly telegramAgent?: HostedOrchestratorDeps['slackAgent'];
  readonly archiveIdleTab?: (
    target: {
      readonly projectId: string;
      readonly worktreeId: string;
      readonly chatId: string;
    },
    options?: { readonly allowUnread?: boolean },
  ) => Promise<boolean>;
}

function markerPatchFor(tab: {
  readonly beside: boolean;
  readonly restored: boolean;
  readonly openMarked: boolean;
}): true | null | undefined {
  if (tab.beside) return true;
  if (tab.restored) return null;
  if (tab.openMarked) return null;
  return undefined;
}

type PrimaryRead =
  | { readonly kind: 'read'; readonly primaryChatId: string | null }
  | { readonly kind: 'unreadable' };

const MAX_OPEN_CONVERSATION_TABS = 20;

const MAX_OPEN_CONVERSATION_TABS_UNREAD = 50;

export function createHostedOrchestratorDesktop(
  deps: HostedOrchestratorDesktopDeps,
): HostedOrchestratorDeps {
  const requests = async (
    channel: MessagingChannelId,
  ): Promise<HostedSlackRequestsState> => {
    if (!messagingChannelEnabled(channel)) return 'unavailable';
    if (channel !== 'slack' && !(await laterRecordServes()))
      return 'unavailable';
    return messagingChannelListening(await readPreferencesFile(), channel)
      ? 'on'
      : 'off';
  };

  const telegramAgent = deps.telegramAgent;

  const trimAfter = new Set<string>();

  const trimConversationTabs = (
    home: ConversationsHome,
    channel: MessagingChannelId,
    entryId: string,
    keepChatId: string,
  ): Promise<void> =>
    serializedForChat(`trim\u0000${channel}\u0000${entryId}`, async () => {
      const archiveIdleTab = deps.archiveIdleTab;
      if (archiveIdleTab === undefined) return;
      const own = await home.read();
      const channelChats = new Set(
        own.chats
          .filter((chat) => chat.entryId === entryId)
          .map((chat) => chat.chatId),
      );
      const held = new Set([keepChatId]);
      for (;;) {
        const state = await deps.chatPort().getState({
          projectId: home.projectId,
          worktreeId: entryId,
        });
        const open = state.tabsFile.tabs.filter((tab) =>
          channelChats.has(tab.id),
        );
        if (open.length <= MAX_OPEN_CONVERSATION_TABS) return;
        const allowUnread = open.length > MAX_OPEN_CONVERSATION_TABS_UNREAD;
        const next = open.find(
          (tab) =>
            !held.has(tab.id) &&
            tab.kind !== 'file' &&
            (allowUnread || tab.unread !== true),
        );
        if (next === undefined) return;
        held.add(next.id);
        await serializedForChat(`${entryId}\u0000${next.id}`, () =>
          archiveIdleTab(
            {
              projectId: home.projectId,
              worktreeId: entryId,
              chatId: next.id,
            },
            { allowUnread },
          ),
        );
      }
    });

  const threadRefusal = async (
    channel: MessagingChannelId,
    home: ConversationsHome,
    entryId: string,
    chatId: string,
  ): Promise<string | null> => {
    const gate = await requests(channel);
    if (gate !== 'on')
      return (
        gate === 'off'
          ? HOSTED_MESSAGING_REQUESTS_OFF_REFUSALS
          : HOSTED_MESSAGING_REQUESTS_UNAVAILABLE_REFUSALS
      )[channel];
    const { chats } = await home.read();
    const own = chats.some(
      (chat) => chat.chatId === chatId && chat.entryId === entryId,
    );
    return own &&
      (entryId === BOT_PRIMARY_SCOPE_ID ||
        (await listWorkEntryIds(home.projectId)).includes(entryId))
      ? null
      : SLACK_THREAD_REMOVED_REFUSAL;
  };

  const openTab = (
    channel: MessagingChannelId,
    {
      entryId,
      chatId,
      userMessageId,
      commandId,
      agent,
    }: Parameters<HostedOrchestratorDeps['openSlackTab']>[0],
    attribution: HostedChatAttribution,
    send: () => Promise<ChatCommandResult>,
  ): Promise<HostedSlackTabOutcome> => {
    const home = channelHomeFor(channel, agent);
    const command = (
      scopeId: string,
      id: string,
      body: ChatCommand,
    ): ChatCommandRequest => ({
      schemaVersion: 1,
      commandId: id,
      projectId: home.projectId,
      worktreeId: scopeId,
      origin: 'portal',
      command: body,
    });
    return serializedForChat(
      `${entryId}\u0000${chatId}`,
      async (): Promise<HostedSlackTabOutcome> => {
        const primary = await readOpenPrimaryChatId(home.botId).then(
          (primaryChatId): PrimaryRead => ({ kind: 'read', primaryChatId }),
          (error: unknown): PrimaryRead => {
            logMainProcessWarn(
              'Orchestrator Primary unreadable for a channel send',
              {
                error: error instanceof Error ? error.name : 'unknown',
              },
            );
            return { kind: 'unreadable' };
          },
        );
        if (primary.kind === 'read' && primary.primaryChatId === chatId)
          return { status: 'refused', reason: SLACK_THREAD_REMOVED_REFUSAL };
        if (entryId === BOT_PRIMARY_SCOPE_ID) {
          if (channel !== 'slack' || home.botId !== APP_ADVISOR_BOT_ID)
            return { status: 'refused', reason: SLACK_THREAD_REMOVED_REFUSAL };
          if (primary.kind === 'unreadable' || primary.primaryChatId === null)
            return {
              status: 'refused',
              reason: SLACK_THREAD_PRIMARY_UNAVAILABLE_REFUSAL,
            };
        }
        const port = deps.chatPort();
        const target = {
          projectId: home.projectId,
          worktreeId: entryId,
          chatId,
        };
        const state = await port.getState({
          projectId: home.projectId,
          worktreeId: entryId,
        });
        const wasOpen = state.tabsFile.tabs.some((tab) => tab.id === chatId);
        const archive = wasOpen
          ? undefined
          : state.archives.find((entry) => entry.chatId === chatId);
        const restored = archive !== undefined;
        const reopeningId = restored
          ? `${commandId}\u0000${archive.archivedAt}`
          : commandId;
        if (!wasOpen) {
          if (restored) {
            const sent = await transcriptHasMessage(
              port,
              target,
              userMessageId,
            );
            if (sent === 'unknown')
              return {
                status: 'refused',
                reason: SLACK_THREAD_TOO_LONG_REFUSAL,
              };
            if (sent) return { status: 'sent' };
            const restore = command(
              entryId,
              stepCommandId(reopeningId, 'restore'),
              { type: 'chat.restore_archive', archiveEntryId: chatId },
            );
            const restoreResult = await (deps.restoreThread
              ? deps.restoreThread(restore, chatId, attribution, () =>
                  threadRefusal(channel, home, entryId, chatId),
                )
              : deps.dispatch(restore, attribution));
            if (!succeeded(restoreResult))
              return {
                status: 'refused',
                reason: restoreResult.reason ?? SLACK_THREAD_REMOVED_REFUSAL,
              };
          } else {
            const { model } = await resolveBotChatStartSelection(
              await readPreferencesFile(),
              home.projectId,
            );
            const seed = await resolveRemoteCreateTabSeed(home.projectId, {
              model,
            });
            if ('noDispatchableModel' in seed)
              return {
                status: 'refused',
                reason: remoteCreateTabNoModelMessage(seed.noDispatchableModel),
              };
            const created = await deps.dispatch(
              command(entryId, stepCommandId(commandId, 'create'), {
                ...seed,
                type: 'chat.create_tab',
                tabId: chatId,
              }),
              attribution,
            );
            if (created.outcome === 'not_found')
              return {
                status: 'refused',
                reason: SLACK_THREAD_REMOVED_REFUSAL,
              };
            if (!succeeded(created))
              return {
                status: 'refused',
                reason: created.reason ?? SLACK_THREAD_REMOVED_REFUSAL,
              };
          }
          if (entryId !== BOT_PRIMARY_SCOPE_ID)
            trimAfter.add(`${channel}\u0000${entryId}\u0000${chatId}`);
        } else {
          const runtime = state.runtimeByChatId[chatId];
          if (
            runtimeQueues(runtime, userMessageId) ||
            runtime?.activeTurn?.userMessageId === userMessageId
          )
            return { status: 'sent' };
          const sent = await transcriptHasMessage(port, target, userMessageId);
          if (sent === 'unknown')
            return { status: 'refused', reason: SLACK_THREAD_TOO_LONG_REFUSAL };
          if (sent) return { status: 'sent' };
        }
        const beside = entryId === BOT_PRIMARY_SCOPE_ID;
        const marker = markerPatchFor({
          beside,
          restored,
          openMarked:
            state.tabsFile.tabs.find((tab) => tab.id === chatId)
              ?.autoArchive === true,
        });
        const closedMeanwhile = (result: ChatCommandResult): boolean =>
          (wasOpen || restored) && result.outcome === 'not_found';
        if (marker !== undefined) {
          const kept = await deps.dispatch(
            command(
              entryId,
              stepCommandId(reopeningId, beside ? 'close' : 'keep-open'),
              {
                type: 'chat.patch_tab_settings',
                tabId: chatId,
                patch: { autoArchive: marker },
              },
            ),
            attribution,
          );
          if (closedMeanwhile(kept))
            return {
              status: 'refused',
              reason: SLACK_THREAD_JUST_CLOSED_REFUSAL,
            };
          if (!succeeded(kept))
            return {
              status: 'refused',
              reason: kept.reason ?? SLACK_THREAD_REMOVED_REFUSAL,
            };
        }
        await recordConversationChat(home, entryId, chatId);
        const result = await send();
        if (closedMeanwhile(result))
          return {
            status: 'refused',
            reason: SLACK_THREAD_JUST_CLOSED_REFUSAL,
          };
        return { status: 'dispatched', result };
      },
    ).finally(() => {
      const key = `${channel}\u0000${entryId}\u0000${chatId}`;
      if (!trimAfter.delete(key)) return;
      void trimConversationTabs(home, channel, entryId, chatId).catch(
        (error: unknown) => {
          logMainProcessWarn('Channel conversation tabs could not be capped', {
            error: error instanceof Error ? error.name : 'unknown',
          });
        },
      );
    });
  };

  return {
    slackRequests: () => requests('slack'),
    slackConversationsEntry: (chatId, agent) => {
      if (agent?.entryId !== undefined) return Promise.resolve(agent.entryId);
      const home = slackHomeFor(agent);
      return home.botId === APP_ADVISOR_BOT_ID
        ? resolveSlackThreadScope(chatId)
        : resolveBotSlackConversationsEntry(home.botId);
    },
    openSlackTab: (target, attribution, send) =>
      openTab('slack', target, attribution, send),
    ...(deps.slackAgent === undefined ? {} : { slackAgent: deps.slackAgent }),
    channels: {
      requests,
      conversationsEntry: (channel, agent) => {
        if (agent?.entryId !== undefined) return Promise.resolve(agent.entryId);
        const home = channelHomeFor(channel, agent);
        return home.botId === APP_ADVISOR_BOT_ID || channel === 'slack'
          ? resolveConversationsEntry(channel)
          : resolveBotChannelConversationsEntry(channel, home.botId);
      },
      openTab,
      ...(telegramAgent === undefined
        ? {}
        : {
            agent: (channel, message) =>
              channel === 'telegram'
                ? telegramAgent(message)
                : Promise.resolve(null),
          }),
    },
  };
}

const UNFINISHED_STATES: Readonly<
  Partial<Record<string, HostedSlackTurnStatus['state']>>
> = {
  failed: 'failed',
  cancelled: 'cancelled',
  interrupted: 'cancelled',
};

const IN_FLIGHT_STATES: ReadonlySet<string> = new Set([
  'queued',
  'starting',
  'streaming',
  'completing',
]);

class TurnStatusUndecidedError extends RpcPublicError {
  constructor() {
    super(SLACK_THREAD_TOO_LONG_REFUSAL);
  }
}

const WATCHER_INPUT_PREFIX = 'watcher-';

function runtimePending(
  runtime: ChatStateSnapshot['runtimeByChatId'][string] | undefined,
): boolean {
  if (runtime === undefined) return false;
  return (
    runtime.queuedMessageIds.some((id) =>
      id.startsWith(WATCHER_INPUT_PREFIX),
    ) ||
    runtime.queuedMessages?.some(
      (row) =>
        row.id.startsWith(WATCHER_INPUT_PREFIX) ||
        row.request.userMessageId?.startsWith(WATCHER_INPUT_PREFIX) === true,
    ) === true ||
    runtime.activeTurn !== undefined ||
    runtime.status === 'awaiting_input' ||
    IN_FLIGHT_STATES.has(runtime.status)
  );
}

interface WatcherFactsInput {
  readonly port: HostedOrchestratorChatReads;
  readonly target: { projectId: string; worktreeId: string; chatId: string };
  readonly closed: boolean;
  readonly runtime: ChatStateSnapshot['runtimeByChatId'][string] | undefined;
  readonly scan: TranscriptScan;
}

async function slackTurnWatchers(
  input: WatcherFactsInput,
): Promise<{ readonly watchers?: HostedSlackTurnWatchers }> {
  if (input.closed)
    return { watchers: { armedThisTurn: false, pending: false } };
  const { port } = input;
  if (port.watcherFacts === undefined || input.scan.promptAt === undefined)
    return {};
  try {
    const facts = await port.watcherFacts({
      ...input.target,
      from: input.scan.promptAt,
      ...(input.scan.nextRootPromptAt === undefined
        ? {}
        : { to: input.scan.nextRootPromptAt }),
    });
    return {
      watchers: {
        armedThisTurn: facts.armedThisTurn,
        pending: facts.pending || runtimePending(input.runtime),
      },
    };
  } catch (error) {
    logMainProcessWarn('Slack turn watcher facts unreadable', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    return {};
  }
}

async function followUpReplying(
  port: HostedOrchestratorChatReads,
  target: { projectId: string; worktreeId: string; chatId: string },
  userMessageId: string,
): Promise<{ readonly replying?: true }> {
  try {
    return await slackTurnReplying(
      () => port.transcriptPage(target),
      target.chatId,
      userMessageId,
    );
  } catch (error) {
    logMainProcessWarn('Slack turn reply decision unreadable', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    return {};
  }
}

const UNSAVED_RESULT_WAIT_MS = 10_000;

function awaitsSavedResult(
  tab: ChatStateSnapshot['tabsFile']['tabs'][number] | undefined,
  runtime: ChatStateSnapshot['runtimeByChatId'][string] | undefined,
  userMessageId: string,
): boolean {
  const ended = runtime?.turn?.lastEnded;
  if (
    ended?.endedAtMs === undefined ||
    ended.outcome !== 'completed' ||
    ended.terminalReason === 'restart' ||
    (ended.userMessageId !== userMessageId &&
      ended.inputIds?.includes(userMessageId) !== true) ||
    tab?.reducedRootTerminalTurnIds?.includes(ended.id) === true
  )
    return false;
  const elapsed = Date.now() - ended.endedAtMs;
  return elapsed >= 0 && elapsed < UNSAVED_RESULT_WAIT_MS;
}

async function turnStatusIn(
  port: HostedOrchestratorChatReads,
  state: ChatStateSnapshot,
  entryId: string,
  chatId: string,
  userMessageId: string,
  projectId: string = APP_ADVISOR_PROJECT_ID,
  options: {
    readonly withWatchers?: boolean;
    readonly withReplying?: boolean;
  } = {},
): Promise<HostedSlackTurnStatus | null> {
  const tab = state.tabsFile.tabs.find((each) => each.id === chatId);
  const open = tab !== undefined;
  const closed =
    !open && state.archives.some((archive) => archive.chatId === chatId);
  if (!open && !closed) return null;
  const located = {
    worktreeId: entryId,
    ...(closed ? { closed: true as const } : {}),
  };
  const runtime = open ? state.runtimeByChatId[chatId] : undefined;
  if (runtimeQueues(runtime, userMessageId))
    return { state: 'queued', ...located };
  const target = {
    projectId,
    worktreeId: entryId,
    chatId,
  };
  const unsettled = async (
    unsettledState: 'running' | 'waiting_on_user',
  ): Promise<HostedSlackTurnStatus> => ({
    state: unsettledState,
    ...located,
    ...(options.withReplying === true
      ? await followUpReplying(port, target, userMessageId)
      : {}),
  });
  if (runtime?.activeTurn?.userMessageId === userMessageId) {
    const waiting =
      runtime.status === 'awaiting_input' ||
      (state.tabsFile.pendingQuestions ?? []).some(
        (question) => question.chatId === chatId,
      ) ||
      (state.tabsFile.pendingApprovals ?? []).some(
        (approval) => approval.chatId === chatId,
      );
    return unsettled(waiting ? 'waiting_on_user' : 'running');
  }
  const scan = await scanTranscript(port, target, userMessageId);
  const { present, latest } = scan;
  if (present === 'unknown') throw new TurnStatusUndecidedError();
  if (!present) return { state: 'not_found', ...located };
  const settled = async (
    settledState: HostedSlackTurnStatus['state'],
  ): Promise<HostedSlackTurnStatus> => ({
    state: settledState,
    ...located,
    ...(options.withWatchers === true
      ? await slackTurnWatchers({ port, target, closed, runtime, scan })
      : {}),
  });
  if (runtime !== undefined && latest) {
    if (runtime.status === 'awaiting_input')
      return unsettled('waiting_on_user');
    if (IN_FLIGHT_STATES.has(runtime.status)) return unsettled('running');
  }
  if (awaitsSavedResult(tab, runtime, userMessageId))
    return unsettled('running');
  if (runtime !== undefined && latest) {
    const unfinished = UNFINISHED_STATES[runtime.status];
    if (unfinished !== undefined) return settled(unfinished);
  }
  return settled('completed');
}

export async function readChatTurnStatus(
  port: HostedOrchestratorChatReads,
  request: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
    readonly userMessageId: string;
  },
): Promise<HostedSlackTurnStatus['state'] | 'unknown'> {
  const state = await port.getState({
    projectId: request.projectId,
    worktreeId: request.worktreeId,
  });
  try {
    const status = await turnStatusIn(
      port,
      state,
      request.worktreeId,
      request.chatId,
      request.userMessageId,
      request.projectId,
    );
    return status?.state ?? 'not_found';
  } catch (error) {
    if (error instanceof TurnStatusUndecidedError) return 'unknown';
    throw error;
  }
}

async function readHomeTurnStatus(
  home: ReadableHome,
  channel: MessagingChannelId,
  port: HostedOrchestratorChatReads,
  request: { readonly chatId: string; readonly userMessageId: string },
  withWatchers: boolean,
): Promise<HostedSlackTurnStatus> {
  const own = await home.read();
  const chat = own.chats.find((each) => each.chatId === request.chatId);
  if (chat === undefined) return { state: 'not_found' };
  const live = new Set(await listWorkEntryIds(home.projectId));
  const entries =
    channel === 'slack' && chat.entryId === BOT_PRIMARY_SCOPE_ID
      ? [BOT_PRIMARY_SCOPE_ID]
      : [
          chat.entryId,
          ...[...own.entryIds].reverse().filter((id) => id !== chat.entryId),
        ].filter((entryId) => live.has(entryId));
  let missing: HostedSlackTurnStatus | undefined;
  for (const entryId of entries) {
    const state = await port.getState({
      projectId: home.projectId,
      worktreeId: entryId,
    });
    const status = await turnStatusIn(
      port,
      state,
      entryId,
      request.chatId,
      request.userMessageId,
      home.projectId,
      { withWatchers, withReplying: channel === 'slack' },
    );
    if (status === null) continue;
    if (status.state !== 'not_found') return status;
    missing ??= status;
  }
  return missing ?? { state: 'not_found' };
}

export function readConversationTurnStatus(
  channel: MessagingChannelId,
  port: HostedOrchestratorChatReads,
  request: { readonly chatId: string; readonly userMessageId: string },
): Promise<HostedSlackTurnStatus> {
  if (channel === 'slack') return readSlackTurnStatus(port, request);
  return readLaterTurnStatus(channel, port, request);
}

async function readLaterTurnStatus(
  channel: LaterChannel,
  port: HostedOrchestratorChatReads,
  request: { readonly chatId: string; readonly userMessageId: string },
): Promise<HostedSlackTurnStatus> {
  let missing: HostedSlackTurnStatus | undefined;
  for (const home of await laterHomesHolding(channel, request.chatId)) {
    const status = await readHomeTurnStatus(
      home,
      channel,
      port,
      request,
      false,
    );
    if (status.state !== 'not_found') {
      if (home.botId === APP_ADVISOR_BOT_ID) return status;
      const bot = await readSlackTurnBot(home.botId);
      return bot === null || bot.name === null
        ? status
        : { ...status, agent: { kind: 'bot', name: bot.name } };
    }
    if (
      missing === undefined ||
      (missing.worktreeId === undefined && status.worktreeId !== undefined)
    )
      missing = status;
  }
  return missing ?? { state: 'not_found' };
}

async function laterHomesHolding(
  channel: LaterChannel,
  chatId: string,
): Promise<readonly ReadableHome[]> {
  const agents = await readChannelAgentsForReads(channel);
  const routed = agents.threads.find((row) => row.chatId === chatId)?.botId;
  const botIds: BotId[] = [
    ...(routed === undefined ? [] : [routed]),
    APP_ADVISOR_BOT_ID,
    ...agents.bots
      .filter((part) => part.chats.some((chat) => chat.chatId === chatId))
      .map((part) => part.botId),
  ];
  return [...new Set(botIds)].map((botId) =>
    botId === APP_ADVISOR_BOT_ID
      ? orchestratorHome(channel)
      : botChannelHome(channel, botId),
  );
}

async function slackHomesHolding(
  chatId: string,
): Promise<readonly ConversationsHome[]> {
  const agents = await readSlackAgentsForReads();
  const routed = agents.threads.find((row) => row.chatId === chatId)?.botId;
  const botIds: BotId[] = [
    ...(routed === undefined ? [] : [routed]),
    APP_ADVISOR_BOT_ID,
    ...agents.bots
      .filter((part) => part.chats.some((chat) => chat.chatId === chatId))
      .map((part) => part.botId),
  ];
  return [...new Set(botIds)].map((botId) =>
    botId === APP_ADVISOR_BOT_ID
      ? orchestratorHome('slack')
      : botSlackHome(botId),
  );
}

const lastBotNames = new Map<BotId, string>();

interface SlackTurnBot {
  readonly name: string | null;
  readonly glyph?: BotGlyph;
}

async function readSlackTurnBot(botId: BotId): Promise<SlackTurnBot | null> {
  if (botId === APP_ADVISOR_BOT_ID) {
    const { isBotsExperimentEnabled } = await import('../../bots/gate');
    if (!isBotsExperimentEnabled()) {
      lastBotNames.delete(botId);
      return null;
    }
  }
  try {
    const { getBotRegistryStore } = await import('../../bots/store-runtime');
    const store = getBotRegistryStore();
    await store.loadForRead();
    const record = store.snapshot().find((entry) => entry.botId === botId);
    if (record === undefined) return null;
    if (
      botId === APP_ADVISOR_BOT_ID &&
      orchestratorDisplayName(record.name) === ORCHESTRATOR_LABEL
    ) {
      lastBotNames.delete(botId);
      return record.glyph?.kind === 'image'
        ? { name: null, glyph: record.glyph }
        : null;
    }
    const name = record.name.trim();
    if (name === '') return null;
    lastBotNames.set(botId, name);
    return record.glyph === undefined
      ? { name }
      : { name, glyph: record.glyph };
  } catch (error) {
    logMainProcessWarn('Bot name unreadable for a Slack turn status', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    const name = lastBotNames.get(botId);
    return name === undefined ? null : { name };
  }
}

async function slackTurnBotImageUrl(
  glyph: BotGlyph | undefined,
): Promise<string | null> {
  if (glyph?.kind !== 'image') return null;
  try {
    const { botAvatarCloud } = await import('../../bots/bot-avatar-cloud');
    return await botAvatarCloud().imageUrlFor(glyph);
  } catch (error) {
    logMainProcessWarn('Bot picture unavailable for a Slack turn status', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    return null;
  }
}

export async function readSlackTurnStatus(
  port: HostedOrchestratorChatReads,
  request: { readonly chatId: string; readonly userMessageId: string },
): Promise<HostedSlackTurnStatus> {
  const withWatchers = slackThreadUpdatesWakeAllowed();
  let missing: HostedSlackTurnStatus | undefined;
  for (const home of await slackHomesHolding(request.chatId)) {
    const status = await readHomeTurnStatus(
      home,
      'slack',
      port,
      request,
      withWatchers,
    );
    if (status.state !== 'not_found') {
      const bot = await readSlackTurnBot(home.botId);
      if (bot === null) return status;
      const agentImageUrl = await slackTurnBotImageUrl(bot.glyph);
      const named: { readonly agent?: HostedSlackTurnAgent } =
        bot.name === null ? {} : { agent: { kind: 'bot', name: bot.name } };
      return agentImageUrl === null
        ? { ...status, ...named }
        : { ...status, ...named, agentImageUrl };
    }
    if (status.worktreeId !== undefined) missing ??= status;
  }
  return missing ?? { state: 'not_found' };
}
