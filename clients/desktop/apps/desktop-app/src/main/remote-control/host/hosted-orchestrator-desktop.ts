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

/**
 * The Orchestrator's conversations entries and their tabs, one entry per
 * messaging channel (CAN-7604 for Slack, CAN-9004 for every channel). This
 * computer owns each entry: it creates it on the channel's first send,
 * reuses it, and creates a new one (under a new ID) when the person deleted
 * it. Each person's messages in one conversation are one tab, named by the
 * caller's chat ID (derived on the web from the conversation and the
 * sender); a closed tab is restored under the same ID, so that person's
 * conversation never gets a second tab. The ID is opaque here: two people in
 * one conversation are two tabs, like any other two.
 * Every channel, Slack included, lands in its own entry whether Bots are on
 * or off, and a tab stays open after its turn, so the person finds each
 * answer in its channel's entry. Only Slack threads an earlier build pinned
 * beside the Primary (CAN-9023) stay there.
 *
 * A Slack message routed to one of the owner's custom Bots (CAN-9804) lands
 * in that Bot's own Slack conversations entry, in its home, kept the same
 * way: each agent is a {@link ConversationsHome}, and every step here takes
 * the home rather than assuming the Orchestrator.
 */

/**
 * Entry IDs kept for reads of older threads. A Slack session can't read a
 * Slack conversations entry older than the last 50 the person deleted and
 * this computer recreated; those reads are refused like any other entry's.
 */
const MAX_RECORDED_ENTRY_IDS = 50;

/**
 * Chats Slack sent to, kept so a Slack session reads only those. The oldest
 * drop out first; a thread that quiet reads as unknown to Slack until its
 * next message.
 */
const MAX_RECORDED_CHATS = 2000;

/**
 * `chats` trimmed to {@link MAX_RECORDED_CHATS}, oldest first, keeping every
 * thread a CAN-9023 build pinned beside the Primary: dropping one would move
 * that thread to the Slack conversations entry with a second tab under its
 * chat ID. No build writes new `home` rows, so they can't grow, and they
 * never come near the cap; if they did, only the row just written would be
 * kept beside them.
 */
function trimRecordedChats(
  chats: readonly ConversationChat[],
): ConversationChat[] {
  const pinned = chats.filter((chat) => chat.entryId === BOT_PRIMARY_SCOPE_ID);
  // At least one, so the row just written always survives.
  const room = Math.max(MAX_RECORDED_CHATS - pinned.length, 1);
  const others = chats.filter((chat) => chat.entryId !== BOT_PRIMARY_SCOPE_ID);
  const kept = new Set(others.slice(Math.max(others.length - room, 0)));
  return chats.filter(
    (chat) => chat.entryId === BOT_PRIMARY_SCOPE_ID || kept.has(chat),
  );
}

/** Older transcript pages read to find a resent message in a closed tab. */
const MAX_CLOSED_TAB_PAGES = 40;

/** The turn window a Slack turn's watcher facts are read for. */
export interface SlackWatcherFactsRequest {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  /** The turn's prompt time, in epoch milliseconds. */
  readonly from: number;
  /** The next root prompt's time; absent while no later prompt exists. */
  readonly to?: number;
}

export interface HostedOrchestratorChatReads {
  getState(request: ChatGetStateRequest): Promise<ChatStateSnapshot>;
  transcriptPage(request: ChatTranscriptPageRequest): Promise<TranscriptPage>;
  /**
   * What the stored watchers say about a Slack tab (slack work tracking).
   * Read-only; a reader without it reports no watcher facts.
   */
  watcherFacts?(
    request: SlackWatcherFactsRequest,
  ): Promise<HostedSlackTurnWatchers>;
}

/**
 * Whether this computer may push thread-update wakes to the web (slack work
 * tracking): the Slack requests flag is on and the build allows the call.
 * Watcher facts are reported only then, so a computer that can't wake the
 * web keeps the result path that polls.
 */
export function slackThreadUpdatesWakeAllowed(): boolean {
  return (
    getFeatureFlagService().isEnabled(
      CLIENT_FEATURE_FLAGS.canopyDesktopSlackOrchestratorRequests.key,
    ) && allowsAutomaticCall('slack.thread-updates-wake')
  );
}

/**
 * One channel's conversations entry and the chats it sent to. Slack's lives
 * at the top level of `slack-conversations.json`, as it shipped (CAN-7604).
 * Every later channel's lives in `messaging-conversations.json` (CAN-9039),
 * a file no desktop released before it reads or writes: those desktops
 * rewrite the Slack file from the fields they know, so a later channel's
 * part kept there would be lost on their next Slack send.
 */
interface ChannelConversations {
  /** The entry the channel's sends land in now. */
  readonly entryId: string | null;
  /**
   * An entry being created. Set before the create, so a restart midway
   * finishes it instead of leaving a second entry.
   */
  readonly pendingEntryId?: string;
  /** Every entry ID the channel's conversations entry has had, oldest first. */
  readonly entryIds: readonly string[];
  /** Each chat and its entry, oldest first; Slack may also use the Primary scope. */
  readonly chats: readonly ConversationChat[];
}

/** A channel that came after Slack and keeps its record in its own file. */
type LaterChannel = Exclude<MessagingChannelId, 'slack'>;

function isLaterChannel(value: string): value is LaterChannel {
  return isMessagingChannelId(value) && value !== 'slack';
}

/**
 * `slack-conversations.json`: Slack's record, at version 1 for good. A
 * desktop released before CAN-9039 sets aside a file of any other version,
 * and Slack's conversations with it. Every other top-level key, such as the
 * `channels` a CAN-9004 build kept here, is written back as read and never
 * used. Storage namespace `app_advisor_slack_conversations`, unchanged.
 */
interface SlackRecord extends ChannelConversations {
  readonly rest: Readonly<Record<string, unknown>>;
}

/**
 * The version of `messaging-conversations.json` this desktop reads and
 * writes (storage namespace `app_advisor_messaging_conversations`). A later
 * desktop that changes what a channel's part means raises it. This desktop
 * never reads, writes or sets aside a file of a higher version: every later
 * channel then refuses its sends and reads on this computer until it is
 * updated ({@link laterRecordServes}).
 */
const LATER_RECORD_VERSION = 1;

/**
 * Slack's conversations with the owner's custom Bots (CAN-9804), kept in
 * `messaging-conversations.json` under `slackAgents`: an additive key at
 * {@link LATER_RECORD_VERSION} that every desktop since CAN-9039 writes back
 * as read, and that no desktop before it opens. The Orchestrator's own Slack
 * conversations stay in `slack-conversations.json`, as they shipped.
 */
interface SlackAgentsRecord {
  /** Each custom Bot's Slack conversations entry and the chats sent to it. */
  readonly bots: readonly BotConversations[];
  /**
   * The agent each Slack chat's owner messages go to now, oldest first: the
   * Orchestrator or a custom Bot. A chat with no row stays with the
   * Orchestrator when its record holds the chat.
   */
  readonly threads: readonly SlackThreadAgent[];
  /**
   * Chats whose messages went to the Orchestrator without a routing decision
   * while Bots were on (an ambient message, or a helper that couldn't score),
   * oldest first. Their Orchestrator record doesn't make them routed there:
   * the next owner message is routed as a new conversation.
   */
  readonly unrouted: readonly string[];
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
};

/**
 * A later channel's conversations with the owner's custom Bots (CAN-10497),
 * kept in `messaging-conversations.json` under `channelAgents`, by channel:
 * an additive key at {@link LATER_RECORD_VERSION} that every desktop since
 * CAN-9039 writes back as read. Never inside `channels`, whose parts keep
 * only their own fields. Unlike Slack's, a chat is never unrouted: a chat
 * with no row stays with the Orchestrator when its record holds the chat.
 */
interface ChannelAgentsRecord {
  /** Each custom Bot's conversations entry for the channel, and its chats. */
  readonly bots: readonly BotConversations[];
  /** The agent each chat's messages go to now, oldest first. */
  readonly threads: readonly SlackThreadAgent[];
}

const EMPTY_CHANNEL_AGENTS: ChannelAgentsRecord = { bots: [], threads: [] };

/** `messaging-conversations.json` at {@link LATER_RECORD_VERSION}. */
interface LaterRecord {
  readonly channels: Partial<Record<LaterChannel, ChannelConversations>>;
  /** Slack's conversations with the owner's custom Bots (CAN-9804). */
  readonly slackAgents: SlackAgentsRecord;
  /** Every later channel's conversations with custom Bots (CAN-10497). */
  readonly channelAgents: Partial<Record<LaterChannel, ChannelAgentsRecord>>;
  /** Keys under `channelAgents` this desktop doesn't know, written back as read. */
  readonly otherChannelAgents: Readonly<Record<string, unknown>>;
  /** Channels this desktop doesn't know, written back as read. */
  readonly otherChannels: Readonly<Record<string, unknown>>;
  /** Every other top-level key, written back as read. */
  readonly rest: Readonly<Record<string, unknown>>;
}

/** A later channels' file this desktop must leave alone. */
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

/** The keys of `value` other than `known`, as read. */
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

/** Only a channel's own fields, so nothing else is written into its part. */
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

/**
 * The Bots' part of the later channels' record: rows that don't read as a
 * custom Bot's are dropped, and anything else reads as empty.
 */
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
  };
}

/** Custom Bots' parts: a row that doesn't read as a custom Bot's is dropped. */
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

/** Each chat's agent: a row that doesn't read as one is dropped. */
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

/**
 * The later channels' Bot parts (CAN-10497), parsed closed: each known
 * channel's part keeps only its `bots` and `threads` rows that read as such;
 * a part that isn't an object, or a `channelAgents` that isn't one, reads as
 * empty. A key that isn't a later channel is kept as read.
 */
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
      };
  }
  return {
    channelAgents,
    otherChannelAgents: Object.fromEntries(
      parts.filter(([key]) => !isLaterChannel(key)),
    ),
  };
}

/** Slack's record, or null when the file holds something else. */
function parseSlackRecord(value: unknown): SlackRecord | null {
  if (!isRecord(value) || value.version !== 1) return null;
  return { ...parseChannel(value), rest: otherKeys(value, CHANNEL_KEYS) };
}

/**
 * The later channels' record. A higher numeric version is newer and left
 * alone; a missing, lower or non-numeric one, or anything but an object, is
 * unreadable. A known channel's part that isn't an object reads as empty.
 */
function parseLaterRecord(
  value: unknown,
): LaterRecord | NewerRecord | UnreadableRecord {
  if (!isRecord(value)) return { unreadable: 'unexpected shape' };
  const version = value.version;
  // Any number above this desktop's version is newer, so a later format
  // that numbers versions differently is still left alone.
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
    // Built as own keys, so even a `__proto__` key is written back as read.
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

/** A record file's JSON: null when missing. Other read errors throw. */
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

/** Slack's record on disk: missing reads as empty. */
async function peekSlackRecord(): Promise<SlackRecord | UnreadableRecord> {
  const json = await readJson(getAppAdvisorSlackConversationsFilePath());
  if (json === null) return EMPTY_SLACK_RECORD;
  if ('unreadable' in json) return json;
  return parseSlackRecord(json.value) ?? { unreadable: 'unexpected shape' };
}

/** The later channels' record on disk: missing reads as empty. */
async function peekLaterRecord(): Promise<
  LaterRecord | NewerRecord | UnreadableRecord
> {
  const json = await readJson(getAppAdvisorMessagingConversationsFilePath());
  if (json === null) return EMPTY_LATER_RECORD;
  if ('unreadable' in json) return json;
  return parseLaterRecord(json.value);
}

/**
 * Whether this computer can serve the later channels' record: not while it
 * is from a newer desktop or can't be read at all. Each later channel's gate
 * reads `unavailable` until then, so its sends are refused before anything
 * changes, with that channel's own refusal. An unreadable file still serves:
 * the next entry resolution sets it aside and starts over.
 */
async function laterRecordServes(): Promise<boolean> {
  const record = await peekLaterRecord().catch(() => null);
  return record !== null && !('newer' in record);
}

/**
 * One channel's part, read without changing anything. Writes are atomic, so
 * this needs no queue. An unreadable file, or a later channels' file from a
 * newer desktop or that can't be read at all, reads as empty, so nothing it
 * names can be read. Slack's read errors still reject, as they always did.
 */
async function readChannelForReads(
  channel: MessagingChannelId,
): Promise<ChannelConversations> {
  if (channel === 'slack') {
    const record = await peekSlackRecord();
    return 'unreadable' in record ? EMPTY_CHANNEL : record;
  }
  // A file that can't be read at all serves nothing either.
  return laterPart(await peekLaterRecord().catch((): null => null), channel);
}

/**
 * A later channel's part of a peeked record: empty when the file is from a
 * newer desktop, unreadable, or couldn't be read at all (`null`).
 */
function laterPart(
  record: LaterRecord | NewerRecord | UnreadableRecord | null,
  channel: LaterChannel,
): ChannelConversations {
  return record !== null && 'channels' in record
    ? (record.channels[channel] ?? EMPTY_CHANNEL)
    : EMPTY_CHANNEL;
}

/**
 * Every channel's part, each file read once. The later channels' file never
 * fails a Slack read: if it can't be read, they read as empty.
 */
async function readPartsForReads(): Promise<
  (channel: MessagingChannelId) => ChannelConversations
> {
  const [slack, later] = await Promise.all([
    readChannelForReads('slack'),
    peekLaterRecord().catch((): null => null),
  ]);
  return (channel) => (channel === 'slack' ? slack : laterPart(later, channel));
}

/**
 * Keeps an unreadable record file aside for diagnosis rather than overwrite
 * it, so the caller can start over. Older conversations entries stay in the
 * sidebar; only their transcript reads by a channel's session are lost.
 */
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

/** Slack's record for entry resolution; runs only inside `serialized`. */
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

/**
 * The later channels' record for entry resolution; runs only inside
 * `serialized`. A file from a newer desktop is refused untouched.
 */
async function readLaterRecord(): Promise<LaterRecord> {
  const record = await peekLaterRecord();
  if ('newer' in record)
    throw new Error(
      `Messaging conversations record version ${record.newer} is newer than this app reads.`,
    );
  if (!('unreadable' in record)) return record;
  await setAside(
    getAppAdvisorMessagingConversationsFilePath(),
    'Messaging conversations record unreadable; set aside and starting over',
    record.unreadable,
  );
  return EMPTY_LATER_RECORD;
}

/** Writes one record file; its caller has made the file's directory. */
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
      record.slackAgents.unrouted.length === 0
        ? {}
        : {
            slackAgents: {
              bots: record.slackAgents.bots.map((part) => ({
                botId: part.botId,
                ...ownFields(part),
              })),
              threads: record.slackAgents.threads,
              unrouted: record.slackAgents.unrouted,
            },
          }),
      ...channelAgentsField(record),
    },
    'app_advisor_messaging_conversations',
  );
}

/**
 * `channelAgents` as written: each known channel's part with its own fields
 * only, and every other key as read; omitted when it holds nothing, so a
 * record without Bot parts is written as it always was.
 */
function channelAgentsField(record: LaterRecord): {
  readonly channelAgents?: Record<string, unknown>;
} {
  // Built as own keys, so even a `__proto__` key is written back as read.
  const written: Record<string, unknown> = Object.fromEntries(
    Object.entries(record.otherChannelAgents),
  );
  for (const [channel, part] of Object.entries(record.channelAgents)) {
    if (
      part === undefined ||
      (part.bots.length === 0 && part.threads.length === 0)
    )
      continue;
    written[channel] = {
      bots: part.bots.map((bot) => ({ botId: bot.botId, ...ownFields(bot) })),
      threads: part.threads,
    };
  }
  return Object.keys(written).length === 0 ? {} : { channelAgents: written };
}

/** One channel's part for entry resolution, and how to write it back. */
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

/** One channel's part, read under the record lock; runs only inside `serialized`. */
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

/** A custom Bot's Slack part, read under the record lock; only inside `serialized`. */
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

/**
 * A custom Bot's part of a later channel (CAN-10498), read under the record
 * lock; only inside `serialized`.
 */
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

/** The Bots' Slack record for reads: empty when the file can't serve it. */
async function readSlackAgentsForReads(): Promise<SlackAgentsRecord> {
  const record = await peekLaterRecord().catch((): null => null);
  return record !== null && 'slackAgents' in record
    ? record.slackAgents
    : EMPTY_SLACK_AGENTS;
}

/**
 * A later channel's Bot parts for reads (CAN-10497): empty when the file
 * can't serve them, as the channel's own part reads then.
 */
async function readChannelAgentsForReads(
  channel: LaterChannel,
): Promise<ChannelAgentsRecord> {
  const record = await peekLaterRecord().catch((): null => null);
  return record !== null && 'channelAgents' in record
    ? (record.channelAgents[channel] ?? EMPTY_CHANNEL_AGENTS)
    : EMPTY_CHANNEL_AGENTS;
}

/**
 * Where one channel's conversations live (CAN-9804): the Orchestrator's
 * entry for every channel, or, for Slack only, a custom Bot's own Slack
 * conversations entry in its home. Each home keeps its own entry, chats and
 * tabs; the routing picks the home before a message's tab is readied.
 */
interface ConversationsHome {
  readonly projectId: string;
  readonly botId: BotId;
  /** The home's part, read without changing anything. */
  read(): Promise<ChannelConversations>;
  /** The home's part under the record lock; runs only inside `serialized`. */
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

/** Where a home's turns are read: its project and its part. */
type ReadableHome = Pick<ConversationsHome, 'projectId' | 'botId' | 'read'>;

/**
 * A custom Bot's conversations for a later channel, in its home (CAN-10497),
 * written by that channel's routing (CAN-10498).
 */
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

/**
 * The home a channel's message routed to `agent` lands in (CAN-10498): a
 * custom Bot's own conversations entry for that channel, or the
 * Orchestrator's without one. The one mapping both the entry and the tab use.
 */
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

/** The home a Slack message routed to `agent` lands in; the Orchestrator's without one. */
function slackHomeFor(agent: HostedSlackAgent | undefined): ConversationsHome {
  return agent === undefined || !isBotId(agent.botId)
    ? orchestratorHome('slack')
    : agent.botId === APP_ADVISOR_BOT_ID
      ? orchestratorHome('slack')
      : botSlackHome(agent.botId);
}

/**
 * A Bot's Primary while its scope takes new tabs (Bots on and a Primary
 * named), else null: the Orchestrator's by default. Loaded on use: the Bot
 * registry is not this module's dependency at startup.
 */
async function readOpenPrimaryChatId(
  botId: BotId = APP_ADVISOR_BOT_ID,
): Promise<string | null> {
  const { readPersonSendPrimaryChatId } =
    await import('../../bots/bot-chat-scope');
  return readPersonSendPrimaryChatId(botId);
}

let entryQueue: Promise<unknown> = Promise.resolve();

/** Runs entry resolutions one at a time, so two sends never make two entries. */
function serialized<T>(task: () => Promise<T>): Promise<T> {
  const next = entryQueue.then(task, task);
  entryQueue = next.catch(() => undefined);
  return next;
}

const chatQueues = new Map<string, Promise<unknown>>();

/**
 * Readies one channel tab at a time per chat, so two sends to the same closed
 * conversation never both restore it and refuse the loser.
 */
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

/**
 * A channel's conversations entry, created when there is none or the person
 * deleted it. A deleted entry is never recreated under its old ID: archived
 * containers are keyed by entry ID, and reusing one would overwrite the
 * deleted entry's retained copy. Each channel has its own entry, titled for
 * the channel ("Telegram conversations"), so people can see and clear them
 * separately (CAN-9004).
 */
export function resolveConversationsEntry(
  channel: MessagingChannelId,
): Promise<string> {
  return serialized(async () =>
    resolveEntry(await lockedPart(channel), channel),
  );
}

/**
 * A custom Bot's Slack conversations entry in its own home (CAN-9804),
 * created or recreated like the Orchestrator's, titled the same.
 */
export function resolveBotSlackConversationsEntry(
  botId: BotId,
): Promise<string> {
  return serialized(async () =>
    resolveEntry(await lockedBotPart(botId), 'slack', projectIdForBotId(botId)),
  );
}

/**
 * A custom Bot's conversations entry for a later channel in its own home
 * (CAN-10498), titled for the channel ("Telegram conversations"). Its ID is
 * made here, so it is never another channel's or another home's entry.
 */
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

/** Resolve an entry while holding the record lock. */
async function resolveEntry(
  part: LockedPart,
  channel: MessagingChannelId,
  projectId: string = APP_ADVISOR_PROJECT_ID,
): Promise<string> {
  const own = part.own;
  const live = await listWorkEntryIds(projectId);
  if (own.entryId !== null && live.includes(own.entryId)) return own.entryId;
  // A crash between the create and the write below leaves a live entry
  // known only by pendingEntryId. If the person deletes it before the next
  // send, that send recreates it under the same ID; this narrow window is
  // accepted rather than probing archived containers here.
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

/**
 * The scope a Slack thread's tab lives in: the Slack conversations entry,
 * like every other channel's, whether Bots are on or off, so a person finds
 * every Slack answer in one place. A thread that an earlier build pinned
 * beside the Orchestrator's Primary (CAN-9023, `home` in the record) keeps
 * its tab there: moving it would open a second tab under the same chat ID,
 * split its dedupe and lose the conversation the tab holds. While Bots are
 * off such a thread is refused (`openTab`).
 */
export function resolveSlackThreadScope(chatId: string): Promise<string> {
  return serialized(async () => {
    const record = await readSlackRecord();
    const last = record.chats.find((chat) => chat.chatId === chatId);
    if (last?.entryId === BOT_PRIMARY_SCOPE_ID) return BOT_PRIMARY_SCOPE_ID;
    return resolveEntry(slackPart(record), 'slack');
  });
}

/** The Slack conversations entry (CAN-7604); see {@link resolveConversationsEntry}. */
export function resolveSlackConversationsEntry(): Promise<string> {
  return resolveConversationsEntry('slack');
}

/** Records that a home's channel sends `chatId`'s messages to `entryId`. */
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

/**
 * Whether a channel's session may read `chatId` in `entryId`: a chat that
 * channel sent to, in an entry that is, or was, that channel's conversations
 * entry and is still live. Never a chat made on this computer, another
 * channel's chat, nor an entry the person deleted.
 */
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

/**
 * Whether `chatId` in `projectId`'s `entryId` is a Slack conversations chat
 * (CAN-7604): one in the Orchestrator's, or one a Slack message was routed
 * to in a custom Bot's own Slack conversations entry (CAN-9804), still live.
 */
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

/** Whether a part names `entryId` and has sent `chatId` there or to an earlier entry. */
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

/**
 * The project a Slack session's transcript read of `chatId` in `entryId` is
 * served from, or null when it may not read it (CAN-9804). The session names
 * the Orchestrator's project for every Slack chat, as it always has; a chat
 * routed to a custom Bot is read from that Bot's home, whose entry IDs are
 * this computer's own and never shared with another home.
 */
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

/**
 * The project a later channel's session reads `chatId` in `entryId` from,
 * or null when it may not read it (CAN-10497): the Orchestrator's for a chat
 * in its conversations, or a custom Bot's for a chat that channel recorded in
 * that Bot's own entry, while it is live in the Bot's project. Never another
 * channel's chat, nor Slack's.
 */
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

/**
 * The agent a Slack chat's owner messages go to now (CAN-9804): its routed
 * agent, else the Orchestrator when its record holds the chat (a thread from
 * before Bot routing), else null for a new conversation.
 */
export async function readSlackThreadAgent(
  chatId: string,
): Promise<BotId | null> {
  const agents = await readSlackAgentsForReads();
  const routed = agents.threads.find((row) => row.chatId === chatId);
  if (routed !== undefined) return routed.botId;
  if (agents.unrouted.includes(chatId)) return null;
  const orchestrator = await readChannelForReads('slack');
  return orchestrator.chats.some((chat) => chat.chatId === chatId)
    ? APP_ADVISOR_BOT_ID
    : null;
}

/** Records the agent a Slack chat's owner messages go to now (CAN-9804). */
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

/**
 * Notes that a Slack chat's message went to the Orchestrator without a
 * routing decision (CAN-9804); see `SlackAgentsRecord.unrouted`. A chat that
 * already has a routed agent keeps it.
 */
export async function markSlackChatUnrouted(chatId: string): Promise<void> {
  // Most calls find the chat already marked; a peek keeps them off the
  // record lock every channel's sends share. The lock re-checks.
  const peek = await readSlackAgentsForReads();
  if (
    peek.unrouted.includes(chatId) ||
    peek.threads.some((row) => row.chatId === chatId)
  )
    return;
  return serialized(async () => {
    const record = await readLaterRecord();
    const agents = record.slackAgents;
    if (
      agents.unrouted.includes(chatId) ||
      agents.threads.some((row) => row.chatId === chatId)
    )
      return;
    const unrouted = [...agents.unrouted, chatId];
    await writeLaterRecord({
      ...record,
      slackAgents: {
        ...agents,
        unrouted: unrouted.slice(
          Math.max(unrouted.length - MAX_RECORDED_CHATS, 0),
        ),
      },
    });
  });
}

/**
 * The agent a later channel's chat goes to now (CAN-10498): its routed
 * agent, else the Orchestrator when its Telegram (or other) record holds the
 * chat (a tab from before Bot routing), else null for a new one.
 */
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

/** Records the agent a later channel's chat goes to now (CAN-10498). */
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

/**
 * The channel whose conversations tab `chatId` in `entryId` is, or null for
 * any other Orchestrator chat. Read-only.
 */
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

/**
 * Every Orchestrator entry that is, or was, a channel's conversations entry,
 * with its channel, for the sidebar's channel mark. Read-only.
 */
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

/**
 * The Orchestrator's work entries as `work-entries:list` returns them, each
 * channel's conversations entry marked with its channel for the sidebar's
 * mark (CAN-9004). A failed read of the record leaves them unmarked.
 */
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

/** A sub-command's ID, derived from the send's so a retry replays it. */
function stepCommandId(commandId: string, step: string): string {
  return `slack-${step}-${createHash('sha256')
    .update(commandId, 'utf8')
    .digest('hex')
    .slice(0, 32)}`;
}

function succeeded(result: ChatCommandResult): boolean {
  return result.outcome === 'applied' || result.outcome === 'already_applied';
}

/**
 * Whether a tab's runtime holds `userMessageId` waiting: in its queue,
 * including admitting and dispatching rows, which sit only in
 * queuedMessages and whose prompt isn't in the transcript yet.
 */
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

/** Whether a tab's transcript holds `userMessageId`, read newest first. */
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
  /** The message's own time, when present. */
  readonly promptAt?: number;
  /**
   * The time of the next root prompt after it (a user message that starts a
   * turn, a watcher's included), when there is one.
   */
  readonly nextRootPromptAt?: number;
}

/**
 * Whether a tab's transcript holds `userMessageId`, read newest page first,
 * whether it is the latest prompt (read from that same first page), and the
 * times bounding its turn.
 */
async function scanTranscript(
  port: HostedOrchestratorChatReads,
  target: { projectId: string; worktreeId: string; chatId: string },
  userMessageId: string,
): Promise<TranscriptScan> {
  let before: number | undefined;
  let latest = false;
  // The earliest root prompt in the newer pages already read.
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
  /**
   * Archives a read, idle chat now, with its session kept, and says whether
   * it did (main's auto-archiver: `archiveIdleChat`). Without it, channel
   * tabs are never capped.
   */
  /**
   * Which agent answers a Slack message (CAN-9804): one of the owner's custom
   * Bots, or null for the Orchestrator. Without it every Slack message goes
   * to the Orchestrator.
   */
  readonly slackAgent?: HostedOrchestratorDeps['slackAgent'];
  /**
   * Which agent answers a Telegram message (CAN-10498): one of the owner's
   * custom Bots, or null for the Orchestrator. Without it, and for every
   * other later channel, the Orchestrator answers.
   */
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

/**
 * The auto-close marker a send writes on a channel tab before it sends, or
 * `undefined` to write nothing.
 */
function markerPatchFor(tab: {
  /** The tab is a thread pinned beside the Primary (CAN-9023). */
  readonly beside: boolean;
  /** The tab was just restored from the entry's archive. */
  readonly restored: boolean;
  /** The tab was already open and carries the marker. */
  readonly openMarked: boolean;
}): true | null | undefined {
  // Beside the Primary the tab still closes after each turn.
  if (tab.beside) return true;
  // The marker survives an archive: a restored tab may carry one.
  if (tab.restored) return null;
  // An open tab still marked by an earlier build, the person or the agent.
  if (tab.openMarked) return null;
  // A new tab, or an open one without the marker: nothing to write.
  return undefined;
}

/** The Orchestrator's open Primary chat, or a Bot registry that couldn't be read. */
type PrimaryRead =
  | { readonly kind: 'read'; readonly primaryChatId: string | null }
  | { readonly kind: 'unreadable' };

/**
 * Open channel tabs one conversations entry keeps (CAN-9283). Opening a tab
 * past it archives the channel's oldest read, idle tabs there; an unread or
 * busy tab is never archived, so the entry can hold more until they are read.
 */
const MAX_OPEN_CONVERSATION_TABS = 20;

/**
 * The hard ceiling on open channel tabs in one conversations entry. Past it
 * the oldest idle tabs are archived even if unread, keeping their unread
 * mark in the entry's archived chats, so a channel nobody reads (a webhook,
 * say) can't grow the entry without limit.
 */
const MAX_OPEN_CONVERSATION_TABS_UNREAD = 50;

/**
 * The desktop wiring of a messaging channel session's Orchestrator send:
 * Slack's (CAN-7604) and every later channel's (CAN-9004), each with its own
 * flag, listening preference, conversations entry and tabs.
 */
export function createHostedOrchestratorDesktop(
  deps: HostedOrchestratorDesktopDeps,
): HostedOrchestratorDeps {
  /**
   * Whether this computer serves one channel (its flag, or for a channel
   * without one whether the hosted service is available here) and its
   * listening preference, read for every send. Slack listens only while its old key and the per-channel map
   * agree (`messagingChannelListening`). A later channel is also
   * unavailable while this computer can't serve its record
   * (`laterRecordServes`).
   */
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

  /** Sends that opened a tab and still owe a trim, by channel, entry and chat. */
  const trimAfter = new Set<string>();

  /**
   * Bounds the open channel tabs in one conversations entry to
   * MAX_OPEN_CONVERSATION_TABS after `keepChatId` opened (CAN-9283): the
   * channel's open tabs there, in tab-strip order (roughly the order they
   * opened; a reorder or restore moves a tab), are archived through main's
   * auto-archiver, each under its own chat lock so a send to it waits.
   * Unread tabs are left open until the entry passes
   * MAX_OPEN_CONVERSATION_TABS_UNREAD, then archived unread too; the
   * archiver still skips a busy or active tab, and a later message restores
   * an archived one under the same ID. Only tabs the channel's record names count: one whose row
   * left the 2,000-row record is the person's to close. One trim per entry
   * at a time, re-reading the open tabs before each archive, so trims that
   * overlap never archive past the cap. Best effort: the send already landed.
   */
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
    // Slack (CAN-9804) and Telegram (CAN-10498) route to a custom Bot's home.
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
        // Never a channel tab under the Primary's own chat ID, in any scope,
        // while the Bot registry reads. An unreadable registry refuses only a
        // thread beside the Primary: a conversations entry's chat ID is
        // derived by the hosted channel from its own conversation, so those
        // sends don't wait on the registry. That gap is accepted: it needs a
        // forged chat ID from the root-signed channel and a broken registry,
        // and before CAN-9023 no scope checked the Primary at all.
        if (primary.kind === 'read' && primary.primaryChatId === chatId)
          return { status: 'refused', reason: SLACK_THREAD_REMOVED_REFUSAL };
        // Only a Slack thread an earlier build pinned beside the Primary
        // (CAN-9023) names its scope; it waits there while Bots are off.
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
        const restored =
          !wasOpen &&
          state.archives.some((archive) => archive.chatId === chatId);
        if (!wasOpen) {
          if (restored) {
            // A resent message never reopens its closed tab.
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
            const restoreResult = await deps.dispatch(
              command(entryId, stepCommandId(commandId, 'restore'), {
                type: 'chat.restore_archive',
                archiveEntryId: chatId,
              }),
              attribution,
            );
            if (!succeeded(restoreResult))
              return {
                status: 'refused',
                reason: restoreResult.reason ?? SLACK_THREAD_REMOVED_REFUSAL,
              };
          } else {
            // The home agent's own model (the Orchestrator's, or a custom
            // Bot's), never the generic worktree default.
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
            // A tombstoned ID whose archive is gone: the thread can't reopen.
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
        } else {
          // A resent message never starts a second turn: it is queued, running
          // or already in the open tab's transcript, whatever its command ID.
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
        // In a channel's conversations entry the tab stays open once its turn
        // completes, unread, so the person finds the answer where the
        // channel's work lands; MAX_OPEN_CONVERSATION_TABS bounds the entry.
        // Earlier builds marked each channel tab to close after its turn, and
        // the marker survives an archive, so a restored tab, or an open one
        // still carrying it, has it cleared: the channel decides, even over a
        // marker the person or the agent set. A new tab has none. A thread
        // pinned beside the Primary (CAN-9023) still closes after each turn,
        // so it never crowds the tabs beside the Primary.
        const beside = entryId === BOT_PRIMARY_SCOPE_ID;
        const marker = markerPatchFor({
          beside,
          restored,
          openMarked:
            state.tabsFile.tabs.find((tab) => tab.id === chatId)
              ?.autoArchive === true,
        });
        // An open tab the person closes before this patch or the send lands
        // is still restorable; the thread's sender sends again.
        const closedMeanwhile = (result: ChatCommandResult): boolean =>
          wasOpen && result.outcome === 'not_found';
        if (marker !== undefined) {
          const kept = await deps.dispatch(
            command(
              entryId,
              stepCommandId(commandId, beside ? 'close' : 'keep-open'),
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
        // Before the send, so a Slack session can read the chat it sends to.
        await recordConversationChat(home, entryId, chatId);
        // Still under this chat's lock: a second delivery of this message
        // waits here, then finds it queued or sent. The lock relies on the
        // send settling once the message is admitted, not when its turn ends.
        const result = await send();
        if (closedMeanwhile(result))
          return {
            status: 'refused',
            reason: SLACK_THREAD_JUST_CLOSED_REFUSAL,
          };
        if (!wasOpen && !beside && succeeded(result))
          trimAfter.add(`${channel}\u0000${entryId}\u0000${chatId}`);
        return { status: 'dispatched', result };
      },
    ).finally(() => {
      const key = `${channel}\u0000${entryId}\u0000${chatId}`;
      if (!trimAfter.delete(key)) return;
      // Outside this chat's lock, so two trims never wait on each other.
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
    // A message routed to a custom Bot lands in that Bot's own Slack
    // conversations entry; every other one where it always has (CAN-9804).
    slackConversationsEntry: (chatId, agent) => {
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
        const home = channelHomeFor(channel, agent);
        return home.botId === APP_ADVISOR_BOT_ID || channel === 'slack'
          ? resolveConversationsEntry(channel)
          : resolveBotChannelConversationsEntry(channel, home.botId);
      },
      openTab,
      ...(telegramAgent === undefined
        ? {}
        : {
            // Only Telegram routes among the later channels.
            agent: (channel, message) =>
              channel === 'telegram'
                ? telegramAgent(message)
                : Promise.resolve(null),
          }),
    },
  };
}

/** A turn that ended without completing, as its runtime last recorded it. */
const UNFINISHED_STATES: Readonly<
  Partial<Record<string, HostedSlackTurnStatus['state']>>
> = {
  failed: 'failed',
  cancelled: 'cancelled',
  interrupted: 'cancelled',
};

/** A turn the runtime has not finished yet. */
const IN_FLIGHT_STATES: ReadonlySet<string> = new Set([
  'queued',
  'starting',
  'streaming',
  'completing',
]);

/**
 * The transcript scan couldn't decide whether a long chat still holds the
 * message. Slack callers see the usual refusal; voice mode keeps waiting.
 */
class TurnStatusUndecidedError extends RpcPublicError {
  constructor() {
    super(SLACK_THREAD_TOO_LONG_REFUSAL);
  }
}

/** A delivered watcher's input: `services/watcher-chat-delivery.ts` names it. */
const WATCHER_INPUT_PREFIX = 'watcher-';

/**
 * Whether a tab's runtime holds a watcher's input waiting, or has a turn
 * starting or running after the settled one: a watcher turn between leaving
 * the queue and its prompt being persisted reads as this. Conservative: any
 * later turn counts.
 */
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

/** What a settled Slack turn's status adds about its tab's watchers. */
interface WatcherFactsInput {
  readonly port: HostedOrchestratorChatReads;
  readonly target: { projectId: string; worktreeId: string; chatId: string };
  readonly closed: boolean;
  readonly runtime: ChatStateSnapshot['runtimeByChatId'][string] | undefined;
  readonly scan: TranscriptScan;
}

/**
 * The `watchers` field of a settled Slack turn (slack work tracking), or
 * nothing when this computer can't push wakes or the read failed. A closed
 * tab has nothing pending and reads no watchers.
 */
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

/**
 * The `replying` field of a running Slack turn (CAN-9846), or nothing when
 * the turn hasn't decided, isn't a follow-up, or its transcript is
 * unreadable: the web then shows no mark, never a wrong one.
 */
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

/** Where one thread's turn stands in one entry's chat state. */
async function turnStatusIn(
  port: HostedOrchestratorChatReads,
  state: ChatStateSnapshot,
  entryId: string,
  chatId: string,
  userMessageId: string,
  projectId: string = APP_ADVISOR_PROJECT_ID,
  options: {
    readonly withWatchers?: boolean;
    /** Report a running follow-up's decision to reply (CAN-9846). */
    readonly withReplying?: boolean;
  } = {},
): Promise<HostedSlackTurnStatus | null> {
  const open = state.tabsFile.tabs.some((tab) => tab.id === chatId);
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
  // A running or waiting turn, with its decision to reply when asked for.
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
  // An accepted send is durably queued (queuedMessages, any state) or its
  // prompt is committed before the send is acknowledged, so there is no
  // window in which it is neither. The prompt commits together with its
  // `starting` runtime, so an open tab with no runtime is idle, not starting.
  const scan = await scanTranscript(port, target, userMessageId);
  const { present, latest } = scan;
  // Never "not found" for a message a long thread may still hold. This also
  // ends readSlackTurnStatus's search before older entries, deliberately.
  if (present === 'unknown') throw new TurnStatusUndecidedError();
  if (!present) return { state: 'not_found', ...located };
  // Every settled state carries the watcher facts on the Slack path, so a
  // failed or cancelled final turn still says whether anything is pending.
  const settled = async (
    settledState: HostedSlackTurnStatus['state'],
  ): Promise<HostedSlackTurnStatus> => ({
    state: settledState,
    ...located,
    ...(options.withWatchers === true
      ? await slackTurnWatchers({ port, target, closed, runtime, scan })
      : {}),
  });
  // A tab auto-closes only once its turn completes, and the person can't
  // close a tab while a turn runs. A turn that ended unfinished and was then
  // closed by hand still reads completed; its reply is what the transcript
  // holds. In an open tab whose latest prompt is this message, the runtime
  // says whether its turn is still starting (prompt committed before
  // activeTurn shows) or ended unfinished.
  if (runtime !== undefined && latest) {
    if (runtime.status === 'awaiting_input')
      return unsettled('waiting_on_user');
    if (IN_FLIGHT_STATES.has(runtime.status)) return unsettled('running');
    const unfinished = UNFINISHED_STATES[runtime.status];
    if (unfinished !== undefined) return settled(unfinished);
  }
  return settled('completed');
}

/**
 * Where the turn one message started stands, in any chat: the turn a voice
 * mode handoff started (CAN-8468), whose message id is the handoff's id.
 * `unknown` when a long chat's scan can't tell yet. Read-only.
 */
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

/**
 * Where the turn a message started stands in one home's conversations: its
 * tab in that home's conversations entry, or in an earlier one the person
 * deleted since (CAN-7604, generalized by CAN-9004 and CAN-9804).
 */
async function readHomeTurnStatus(
  home: ReadableHome,
  channel: MessagingChannelId,
  port: HostedOrchestratorChatReads,
  request: { readonly chatId: string; readonly userMessageId: string },
  withWatchers: boolean,
): Promise<HostedSlackTurnStatus> {
  const own = await home.read();
  // Only a chat the channel sent to has a turn to read.
  const chat = own.chats.find((each) => each.chatId === request.chatId);
  if (chat === undefined) return { state: 'not_found' };
  const live = new Set(await listWorkEntryIds(home.projectId));
  // The entry the channel last sent this chat to first, so a poll usually
  // reads one entry; the others only when it doesn't hold the message.
  const entries =
    channel === 'slack' && chat.entryId === BOT_PRIMARY_SCOPE_ID
      ? [BOT_PRIMARY_SCOPE_ID]
      : [
          chat.entryId,
          ...[...own.entryIds].reverse().filter((id) => id !== chat.entryId),
        ].filter((entryId) => live.has(entryId));
  // The newest entry holding the message answers. A tab without it (an
  // older entry the person restored can share the tab ID) doesn't end the
  // search; its not_found stands only if no entry holds the message.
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

/**
 * Where the turn a channel's message started stands, read from its tab in
 * that channel's conversations entries (CAN-7604, generalized by CAN-9004).
 * Only that channel's session reads it. Watcher facts are reported for Slack
 * only, which is the one channel whose web side reads them so far.
 */
export function readConversationTurnStatus(
  channel: MessagingChannelId,
  port: HostedOrchestratorChatReads,
  request: { readonly chatId: string; readonly userMessageId: string },
): Promise<HostedSlackTurnStatus> {
  if (channel === 'slack') return readSlackTurnStatus(port, request);
  return readLaterTurnStatus(channel, port, request);
}

/**
 * Where the turn a later channel's message started stands (CAN-10497), in
 * whichever home holds it: the Orchestrator's, or a custom Bot's, whose name
 * it then carries for the reply's line. The Orchestrator's status never names
 * an agent, whatever it is called, so its replies read as they always have.
 */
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
    // The first not_found that names an entry, else the first: with only
    // the Orchestrator's home that is its own answer, as before.
    if (
      missing === undefined ||
      (missing.worktreeId === undefined && status.worktreeId !== undefined)
    )
      missing = status;
  }
  return missing ?? { state: 'not_found' };
}

/**
 * Every home whose conversations for a later channel hold `chatId`, the
 * agent it is routed to first, then the Orchestrator's (CAN-10497): a tab
 * that moved keeps its earlier turns in the home it left.
 */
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

/**
 * Every home whose Slack conversations hold `chatId`, the agent it is routed
 * to first (CAN-9804): a thread that moved keeps its earlier turns in the
 * home it left.
 */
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

/**
 * The last name each custom Bot was read with, so a registry read that fails
 * mid-turn keeps naming the Bot rather than flipping a reply's line back to
 * the Orchestrator's. One short entry per Bot; a renamed Bot's next read
 * replaces it.
 */
const lastBotNames = new Map<BotId, string>();

/** What a turn status says about a custom Bot, or the Orchestrator. */
interface SlackTurnBot {
  /**
   * The name the reply's line uses; null for the Orchestrator without a name
   * of its own, whose line stays "<owner>'s agent".
   */
  readonly name: string | null;
  /** Its avatar; absent when the registry read failed. */
  readonly glyph?: BotGlyph;
}

/**
 * A Bot's name and avatar, for a turn status; null when never read, and for
 * the Orchestrator with Bots off, or with neither a name of its own nor an
 * image avatar.
 */
async function readSlackTurnBot(botId: BotId): Promise<SlackTurnBot | null> {
  // CAN-10062: the Orchestrator replies under the person's name for it only
  // with Bots on; off, it replies as it always has, with nothing read.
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
    // Without a name of its own it replies as it always has, but with its
    // avatar when that is a picture.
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

/**
 * The Bot avatar's URL in the signed-in person's cloud account, for the
 * reply's line; null when signed out, without an image avatar, before its
 * upload (which this starts) has stored it, or when the uploader can't load.
 * A missing picture never fails the turn status.
 */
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

/**
 * Where the turn a Slack message started stands (CAN-7604), in whichever
 * home's Slack conversations hold it: the Orchestrator's, or a custom Bot's,
 * whose name it then carries for the reply's attribution line (CAN-9804).
 * The status also carries the agent's uploaded picture, the Orchestrator's
 * included, for that line.
 */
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
