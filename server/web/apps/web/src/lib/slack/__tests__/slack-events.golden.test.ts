/**
 * Golden: the Slack events endpoint (CAN-7605).
 *
 * Drives `POST /api/v1/slack/events`'s service (`receiveSlackEvent`) and the
 * sweeper (`sweepSlackEvents`) over in-memory event and install stores, a
 * fake publish and a fake flag check, with real v0 HMAC signatures. Pins the
 * inbound security boundary (a request that does not verify touches nothing),
 * the challenge, recording each mention once per team, app and event id with
 * its text as ciphertext, the IDs-only job, every drop answering `200`, the
 * publish deadline and sweeper recovery, retention, and uninstall handling.
 * Thread follow-ups: a message or reaction that can never count is dropped
 * before the install read; a thread reply is recorded only when it mentions
 * nobody and the sender's conversation is eligible; the asker's ✋ on the
 * bot's reply writes a stop and nothing else; and no drop stores, publishes
 * or logs text, sender, channel or ts.
 * Forwarding to staging (CAN-7905): a listed team's verified delivery goes to
 * staging as the exact signed bytes with only the allowed headers, before any
 * install or flag read, and is never handled locally; nothing unverified is
 * forwarded; the loop guard and forwarding-off answer `200`; staging's answer
 * maps to the response (2xx → 200, 4xx/5xx pass through, unreachable,
 * timeout or 3xx → 503) with no staging body or headers; the per-pod breaker
 * answers `200` after 10 minutes of failures and closes on a success; the
 * config readers skip invalid entries and reject loose URLs, warning once
 * per value without printing it; and an in-process sender and receiver
 * sharing one signing secret prove staging verifies what production sends.
 *
 * Direct messages (CAN-8124): a DM is kept only when `authorizations[0]` is
 * the bot (checked before the install read, at warn with ids only, and
 * against the install's bot user after it), is recorded as
 * `direct_message` under its own root, file-only DMs store no text, group
 * DMs and an `app_mention` in a `D` channel are dropped, and the flag-off
 * drop is silent.
 * File counts: a mention, follow-up or DM records how many files Slack
 * listed on it, and 0 when the list is missing or malformed.
 * Tagged people (CAN-9802): a top-level post without text is still
 * dropped before the install read; a thread reply or top-level post that tags
 * someone is recorded as `tagged` for the tagged people with a link, in the
 * message's order, only for an install with `channels:read` and
 * `groups:read` and never in a Slack Connect channel; an install without
 * those scopes behaves as before. Membership events keep the cached member
 * lists current whatever the flag says.
 * Topic posts (CAN-9803): an untagged top-level post is matched inside the
 * ack against linked people's interest profiles (never the sender's), with
 * the protocol's weights; one that matches nobody stores nothing and reaches
 * no computer; a match is recorded as `topic` with the candidates ranked by
 * match sum, narrowed to members when the cached list is fresh; Slack
 * Connect channels, installs without the membership scopes, thread replies,
 * and posts that mention the bot or tag someone never reach the prefilter;
 * logs carry counts only.
 *
 * What it does not prove: the Prisma adapter's `ON CONFLICT` insert and
 * `FOR UPDATE SKIP LOCKED` claim (the generated client is mocked); the memory
 * store's synchronous claim stands in for them. The sweep route's cron auth is
 * not driven here.
 */

import { createHmac } from 'node:crypto';
import { inspect } from 'node:util';
import type { PublishResult } from '@canopy/pubsub';
import type {
  SlackBotInstallDisabledReason,
  SlackBotInstallRow,
  SlackBotInstallStore,
} from '@/lib/slack/bot-installs';
import type { SlackDispatchJob } from '@/lib/slack/dispatch-publisher';
import {
  decryptSlackEventText,
  type ClaimedSlackEvent,
  type SlackEventRecord,
  type SlackEventStore,
} from '@/lib/slack/event-store';
import { sweepSlackEvents } from '@/lib/slack/event-sweep';
import {
  readSlackEventsForwardConfig,
  readSlackForwardedTeamIds,
} from '@/lib/slack/config';
import {
  SLACK_EVENT_FORWARD_BREAKER_MS,
  createSlackEventForwarder,
  type SlackEventForwarder,
} from '@/lib/slack/event-forward';
import {
  receiveSlackEvent,
  slackTaggedPeopleOf,
  verifySlackSignature,
  type SlackEventDeps,
} from '@/lib/slack/events';
import type {
  SlackConversationRef,
  SlackMemberRead,
} from '@/lib/slack/channel-members';
import type { SlackInterestProfileForMatch } from '@/lib/slack/interest-profiles';
import { prepareInterestTerms } from '@/lib/messaging-channels/core/interest-match';
import type { SlackInterestTerm } from '@canopy/protocol/canopy-core';
import {
  slackThreadReplyRouteOf,
  type SlackFollowUpReactionStop,
  type SlackTaggedPeople,
  type SlackThreadKey,
  type SlackThreadReply,
  type SlackThreadReplyRoute,
} from '@/lib/slack/follow-up-store';

const logs: { level: string; message: string; meta: unknown }[] = [];

jest.mock('@/lib/logger', () => {
  const make = (): Record<string, unknown> => {
    const record =
      (level: string) =>
      (message: string, meta?: unknown): void => {
        logs.push({ level, message, meta });
      };
    return {
      warn: record('warn'),
      info: record('info'),
      error: record('error'),
      debug: record('debug'),
      child: () => make(),
    };
  };
  return { loggerFor: () => make(), logger: make() };
});

// Made-up fixtures; never real Slack ids or secrets.
const SIGNING_SECRET = 'sentinel-signing-secret-0000000000';
const TEXT = 'sentinel mention text please deploy';
const CHALLENGE = 'sentinel-challenge-3eZbrw1aBm2rZgRNFdxV2595E9CY';
const RAW_ERROR = 'sentinel raw error message with U0SENDER01';
const VERIFICATION_TOKEN = 'sentinel-verification-token';
const TEAM_A = 'T0TESTAAAA';
const TEAM_B = 'T0TESTBBBB';
const APP = 'A0TEST0001';
const BOT_USER = 'U0TESTBOT1';
const SENDER = 'U0SENDER01';
const CHANNEL = 'C0TESTCHAN';
const EVENT_ID = 'Ev0PV52K21';
const MESSAGE_TS = '1763900000.000100';
const ROOT_TS = '1763899000.000200';
const START = new Date('2026-11-23T12:00:00.000Z');
// Forwarding (CAN-7905): a made-up team and staging host.
const TEAM_FWD = 'T0TESTFWD1';
const FORWARD_HOST = 'staging-sentinel.example.test';
const FORWARD_URL = `https://${FORWARD_HOST}/agent/v1/slack/events`;
const STAGING_BODY = 'sentinel-staging-response-body';

interface EventRow extends SlackEventRecord {
  publishedAt: Date | null;
  publishAttempts: number;
  lastPublishAttemptAt: Date | null;
  abandonedAt: Date | null;
}

const pending = (row: EventRow): boolean =>
  row.publishedAt === null && row.abandonedAt === null;

function memoryEventStore(): SlackEventStore & {
  rows: EventRow[];
  failInsert: boolean;
  failStamps: number;
} {
  const rows: EventRow[] = [];
  const claims = new Map<string, string>();
  const keyOf = (r: {
    teamId: string;
    appId: string;
    eventId: string;
  }): string => `${r.teamId}/${r.appId}/${r.eventId}`;
  const store = {
    rows,
    failInsert: false,
    failStamps: 0,
    insert: (record: SlackEventRecord): Promise<'inserted' | 'duplicate'> => {
      if (store.failInsert) return Promise.reject(new Error(RAW_ERROR));
      if (rows.some((row) => keyOf(row) === keyOf(record))) {
        return Promise.resolve('duplicate');
      }
      // The message claim (CAN-9801): one per team, app, channel and ts. A
      // mention takes it; an untagged path never does, and is not recorded.
      if (record.claim !== undefined) {
        const claimKey = `${record.teamId}/${record.appId}/${record.channelId}/${record.messageTs}`;
        const held = claims.get(claimKey);
        if (held !== undefined && record.claim !== 'mention') {
          return Promise.resolve('duplicate');
        }
        if (held === undefined || held !== 'mention') {
          claims.set(claimKey, record.claim);
        }
      }
      rows.push({
        ...record,
        publishedAt: null,
        publishAttempts: 0,
        lastPublishAttemptAt: null,
        abandonedAt: null,
      });
      return Promise.resolve('inserted');
    },
    markPublished: (
      key: { teamId: string; appId: string; eventId: string },
      publishedAt: Date,
    ): Promise<void> => {
      if (store.failStamps > 0) {
        store.failStamps -= 1;
        return Promise.reject(new Error(RAW_ERROR));
      }
      const row = rows.find((r) => keyOf(r) === keyOf(key));
      if (row && row.publishedAt === null) row.publishedAt = publishedAt;
      return Promise.resolve();
    },
    claimPending: (options: {
      now: Date;
      createdAtOrBefore: Date;
      createdAfter: Date;
      leaseExpiredAtOrBefore: Date;
      limit: number;
    }): Promise<readonly ClaimedSlackEvent[]> => {
      // Synchronous select-and-lease: stands in for FOR UPDATE SKIP LOCKED.
      const claimed = rows
        .filter(
          (row) =>
            pending(row) &&
            row.createdAt <= options.createdAtOrBefore &&
            row.createdAt > options.createdAfter &&
            (row.lastPublishAttemptAt === null ||
              row.lastPublishAttemptAt <= options.leaseExpiredAtOrBefore),
        )
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
        .slice(0, options.limit);
      for (const row of claimed) {
        row.lastPublishAttemptAt = options.now;
        row.publishAttempts += 1;
      }
      return Promise.resolve(
        claimed.map((row) => ({
          teamId: row.teamId,
          appId: row.appId,
          eventId: row.eventId,
          eventType: row.eventType,
        })),
      );
    },
    abandonStale: (
      createdBefore: Date,
      now: Date,
      limit: number,
    ): Promise<number> => {
      const stale = rows
        .filter((row) => pending(row) && row.createdAt < createdBefore)
        .slice(0, limit);
      for (const row of stale) row.abandonedAt = now;
      return Promise.resolve(stale.length);
    },
    clearText: (createdBefore: Date, limit: number): Promise<number> => {
      const due = rows
        .filter(
          (row) =>
            row.createdAt < createdBefore &&
            (row.textEnc !== null || row.keyVersion !== null),
        )
        .slice(0, limit);
      for (const row of due) {
        Object.assign(row, { textEnc: null, keyVersion: null });
      }
      return Promise.resolve(due.length);
    },
    deleteExpired: (createdBefore: Date, limit: number): Promise<number> => {
      let deleted = 0;
      for (let i = rows.length - 1; i >= 0 && deleted < limit; i -= 1) {
        if (rows[i].createdAt < createdBefore) {
          rows.splice(i, 1);
          deleted += 1;
        }
      }
      return Promise.resolve(deleted);
    },
  };
  return store;
}

interface InstallRow extends SlackBotInstallRow {
  disabledReason: SlackBotInstallDisabledReason | null;
}

function memoryInstallStore(): SlackBotInstallStore & {
  rows: Map<string, InstallRow>;
  failRead: boolean;
} {
  const rows = new Map<string, InstallRow>();
  const store = {
    rows,
    failRead: false,
    read: (
      teamId: string,
      appId: string,
    ): Promise<SlackBotInstallRow | null> => {
      if (store.failRead) return Promise.reject(new Error(RAW_ERROR));
      const row = rows.get(`${teamId}/${appId}`);
      return Promise.resolve(row ? { ...row } : null);
    },
    upsert: (): Promise<void> => Promise.reject(new Error('not used')),
    disable: (
      teamId: string,
      appId: string,
      reason: SlackBotInstallDisabledReason,
      disabledAt: Date,
    ): Promise<void> => {
      const row = rows.get(`${teamId}/${appId}`);
      if (row && row.disabledAt === null) {
        rows.set(`${teamId}/${appId}`, {
          ...row,
          botTokenEnc: null,
          refreshTokenEnc: null,
          keyVersion: null,
          tokenExpiresAt: null,
          disabledAt,
          disabledReason: reason,
        });
      }
      return Promise.resolve();
    },
    withRefreshLock: (): Promise<never> =>
      Promise.reject(new Error('not used')),
  };
  return store;
}

/** An install from before CAN-9802's reinstall: no membership scopes. */
function installRow(): InstallRow {
  return {
    botUserId: BOT_USER,
    botTokenEnc: 'enc-bot',
    refreshTokenEnc: null,
    keyVersion: '1',
    tokenExpiresAt: null,
    scopes: ['app_mentions:read'],
    disabledAt: null,
    disabledReason: null,
  };
}

/** An install that granted the membership scopes (CAN-9802). */
function scopedInstallRow(): InstallRow {
  return {
    ...installRow(),
    scopes: ['app_mentions:read', 'users:read', 'channels:read', 'groups:read'],
  };
}

let clock: Date;
let events: ReturnType<typeof memoryEventStore>;
let installs: ReturnType<typeof memoryInstallStore>;
let jobs: SlackDispatchJob[];
let publishImpl: (job: SlackDispatchJob) => Promise<PublishResult>;
let flagImpl: (teamId: string) => Promise<boolean>;
let flagReads: number;
let installReads: number;
let routeReads: SlackThreadReply[];
let routeImpl: () => Promise<SlackThreadReplyRoute>;
let humanNotes: {
  thread: SlackThreadKey;
  messageTs: string;
  senderUserId: string;
}[];
let noteImpl: () => Promise<void>;
let reactionStops: SlackFollowUpReactionStop[];
let stopImpl: () => Promise<void>;
let linkedReads: SlackTaggedPeople[];
let threadOpens: {
  thread: SlackThreadKey;
  messageTs: string;
  senderUserId: string;
}[];
let openImpl: () => Promise<void>;
let linkedImpl: (tagged: SlackTaggedPeople) => Promise<readonly string[]>;
let memberWrites: {
  change: 'joined' | 'left' | 'invalidated';
  ref: SlackConversationRef;
  userId?: string;
  eventTime?: Date;
}[];
let memberImpl: () => Promise<void>;
let memberReads: { ref: SlackConversationRef; userIds: readonly string[] }[];
let memberReadImpl: () => Promise<SlackMemberRead>;
let interestReads: {
  teamId: string;
  appId: string;
  exceptSlackUserId: string;
}[];
let interestImpl: () => Promise<readonly SlackInterestProfileForMatch[]>;

const publish = (job: SlackDispatchJob): Promise<PublishResult> =>
  publishImpl(job);
const published = (job: SlackDispatchJob): Promise<PublishResult> => {
  jobs.push(job);
  return Promise.resolve({
    status: 'published',
    eventId: job.eventId,
    messageId: `m${jobs.length}`,
  });
};

function deps(
  overrides: Partial<SlackEventDeps> = {},
): Partial<SlackEventDeps> {
  return {
    events,
    installs: {
      ...installs,
      read: (teamId, appId) => {
        installReads += 1;
        return installs.read(teamId, appId);
      },
    },
    publish,
    followUps: {
      routeThreadReply: (reply) => {
        routeReads.push(reply);
        return routeImpl();
      },
      noteHumanMessage: (thread, messageTs, senderUserId) => {
        humanNotes.push({ thread, messageTs, senderUserId });
        return noteImpl();
      },
      stopByReaction: (input) => {
        reactionStops.push(input);
        return stopImpl();
      },
      linkedPeople: (tagged) => {
        linkedReads.push(tagged);
        return linkedImpl(tagged);
      },
      openThread: (thread, messageTs, senderUserId) => {
        threadOpens.push({ thread, messageTs, senderUserId });
        return openImpl();
      },
    },
    members: {
      noteJoined: (ref, userId, eventTime) => {
        memberWrites.push({ change: 'joined', ref, userId, eventTime });
        return memberImpl();
      },
      noteLeft: (ref, userId, eventTime) => {
        memberWrites.push({ change: 'left', ref, userId, eventTime });
        return memberImpl();
      },
      invalidate: (ref) => {
        memberWrites.push({ change: 'invalidated', ref });
        return memberImpl();
      },
      readMembers: (ref, userIds) => {
        memberReads.push({ ref, userIds });
        return memberReadImpl();
      },
    },
    interests: {
      linkedProfiles: (input) => {
        interestReads.push({ ...input });
        return interestImpl();
      },
    },
    isMentionIngressEnabled: (teamId) => {
      flagReads += 1;
      return flagImpl(teamId);
    },
    signingSecret: () => SIGNING_SECRET,
    now: () => clock,
    forwardedTeamIds: () => new Set<string>(),
    forwardConfig: () => null,
    ...overrides,
  };
}

const nowSeconds = (): number => Math.floor(clock.getTime() / 1000);

function sign(
  body: string,
  timestamp: number,
  secret = SIGNING_SECRET,
): string {
  return `v0=${createHmac('sha256', secret)
    .update(`v0:${timestamp}:${body}`)
    .digest('hex')}`;
}

function slackRequest(
  payload: unknown,
  options: {
    body?: string;
    timestamp?: number;
    signature?: string | null;
    timestampHeader?: string | null;
    headers?: Record<string, string>;
  } = {},
): Request {
  const body = options.body ?? JSON.stringify(payload);
  const timestamp = options.timestamp ?? nowSeconds();
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...options.headers,
  };
  const timestampHeader =
    options.timestampHeader === undefined
      ? String(timestamp)
      : options.timestampHeader;
  if (timestampHeader !== null) {
    headers['x-slack-request-timestamp'] = timestampHeader;
  }
  const signature =
    options.signature === undefined ? sign(body, timestamp) : options.signature;
  if (signature !== null) headers['x-slack-signature'] = signature;
  return new Request('https://example.test/api/v1/slack/events', {
    method: 'POST',
    headers,
    body,
  });
}

function envelope(
  event: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    token: VERIFICATION_TOKEN,
    team_id: TEAM_A,
    api_app_id: APP,
    type: 'event_callback',
    event_id: EVENT_ID,
    event_time: nowSeconds(),
    authorizations: [{ team_id: TEAM_A, user_id: BOT_USER, is_bot: true }],
    is_ext_shared_channel: false,
    event_context: '4-sentinelcontext',
    event,
    ...overrides,
  };
}

function mention(
  overrides: Record<string, unknown> = {},
  envelopeOverrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return envelope(
    {
      type: 'app_mention',
      user: SENDER,
      text: `<@${BOT_USER}> ${TEXT}`,
      ts: MESSAGE_TS,
      channel: CHANNEL,
      event_ts: MESSAGE_TS,
      ...overrides,
    },
    envelopeOverrides,
  );
}

function depsFromEnvironment(): Partial<SlackEventDeps> {
  return {
    events,
    installs,
    publish,
    isMentionIngressEnabled: (teamId) => flagImpl(teamId),
    now: () => clock,
  };
}

async function send(
  request: Request,
  overrides: Partial<SlackEventDeps> = {},
): Promise<Response> {
  return receiveSlackEvent(request, deps(overrides));
}

const sweepDeps = (enabled = true): Parameters<typeof sweepSlackEvents>[1] => ({
  store: events,
  publish,
  isPublishingEnabled: () => Promise.resolve(enabled),
  // Setup notice pruning is covered by the dispatch golden (CAN-7607).
  notices: { prune: () => Promise.resolve(0) },
  deleteExpiredProfiles: () => Promise.resolve(0),
});

const sweep = (enabled = true): ReturnType<typeof sweepSlackEvents> =>
  sweepSlackEvents({ now: () => clock }, sweepDeps(enabled));

const advance = (ms: number): void => {
  clock = new Date(clock.getTime() + ms);
};

const ENV_KEYS = [
  'SECRET_ENCRYPTION_KEY_V1',
  'SECRET_ENCRYPTION_ACTIVE_VERSION',
  'SLACK_APP_SIGNING_SECRET',
  'SLACK_EVENTS_FORWARD_TEAM_IDS',
  'SLACK_EVENTS_FORWARD_URL',
];
const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
  logs.length = 0;
  for (const name of ENV_KEYS) savedEnv.set(name, process.env[name]);
  process.env.SECRET_ENCRYPTION_KEY_V1 = Buffer.alloc(32, 1).toString('base64');
  process.env.SECRET_ENCRYPTION_ACTIVE_VERSION = '1';
  delete process.env.SLACK_APP_SIGNING_SECRET;
  delete process.env.SLACK_EVENTS_FORWARD_TEAM_IDS;
  delete process.env.SLACK_EVENTS_FORWARD_URL;
  clock = START;
  events = memoryEventStore();
  installs = memoryInstallStore();
  installs.rows.set(`${TEAM_A}/${APP}`, installRow());
  installs.rows.set(`${TEAM_B}/${APP}`, installRow());
  jobs = [];
  publishImpl = published;
  flagImpl = () => Promise.resolve(true);
  flagReads = 0;
  installReads = 0;
  routeReads = [];
  routeImpl = () => Promise.resolve({ kind: 'follow_up' });
  humanNotes = [];
  noteImpl = () => Promise.resolve();
  reactionStops = [];
  stopImpl = () => Promise.resolve();
  linkedReads = [];
  linkedImpl = (tagged) => Promise.resolve(tagged.userIds);
  threadOpens = [];
  openImpl = () => Promise.resolve();
  memberWrites = [];
  memberImpl = () => Promise.resolve();
  memberReads = [];
  memberReadImpl = () => Promise.resolve({ kind: 'stale' });
  interestReads = [];
  interestImpl = () => Promise.resolve([]);
});

afterEach(() => {
  jest.useRealTimers();
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  // Data rules: nothing sensitive ever reaches a log line.
  const recorded = inspect(logs, { depth: 8 });
  for (const sentinel of [
    TEXT,
    SIGNING_SECRET,
    CHALLENGE,
    SENDER,
    RAW_ERROR,
    VERIFICATION_TOKEN,
    FORWARD_HOST,
    STAGING_BODY,
  ]) {
    expect(recorded).not.toContain(sentinel);
  }
  expect(recorded).not.toMatch(/v0=[0-9a-f]{64}/);
});

describe('authentication', () => {
  it.each([
    ['missing signature', { signature: null }],
    ['missing timestamp', { timestampHeader: null }],
    ['malformed signature', { signature: 'v0=nothex' }],
    ['malformed timestamp', { timestampHeader: '12.5' }],
    ['mismatched signature', { signature: `v0=${'a'.repeat(64)}` }],
  ])('a %s answers 401 and records nothing', async (_label, options) => {
    const response = await send(slackRequest(mention(), options));
    expect(response.status).toBe(401);
    expect(await response.text()).toBe('');
    expect(events.rows).toHaveLength(0);
    expect(jobs).toHaveLength(0);
  });

  it('accepts a timestamp exactly 300 seconds old, rejects 301 either way', async () => {
    const past300 = await send(
      slackRequest(mention(), { timestamp: nowSeconds() - 300 }),
    );
    expect(past300.status).toBe(200);
    expect(events.rows).toHaveLength(1);

    for (const timestamp of [nowSeconds() - 301, nowSeconds() + 301]) {
      const response = await send(
        slackRequest(mention({}, { event_id: 'Ev0OTHER01' }), { timestamp }),
      );
      expect(response.status).toBe(401);
    }
    expect(events.rows).toHaveLength(1);
  });

  it('a valid signature over a different body answers 401', async () => {
    const signedBody = JSON.stringify(mention());
    const response = await send(
      slackRequest(null, {
        body: JSON.stringify(mention({ text: 'swapped' })),
        signature: sign(signedBody, nowSeconds()),
      }),
    );
    expect(response.status).toBe(401);
    expect(events.rows).toHaveLength(0);
  });

  it('a signature under another secret answers 401', async () => {
    const body = JSON.stringify(mention());
    const response = await send(
      slackRequest(null, {
        body,
        signature: sign(body, nowSeconds(), 'another-secret'),
      }),
    );
    expect(response.status).toBe(401);
  });

  it('no signing secret answers 404; reads it from the environment', async () => {
    const response = await receiveSlackEvent(
      slackRequest(mention()),
      depsFromEnvironment(),
    );
    expect(response.status).toBe(404);
    expect(events.rows).toHaveLength(0);

    process.env.SLACK_APP_SIGNING_SECRET = `  ${SIGNING_SECRET}\n`;
    const configured = await receiveSlackEvent(
      slackRequest(mention()),
      depsFromEnvironment(),
    );
    expect(configured.status).toBe(200);
    expect(events.rows).toHaveLength(1);
  });

  it('an oversized body answers 413', async () => {
    const response = await send(
      slackRequest(mention({ text: 'x'.repeat(300 * 1024) })),
    );
    expect(response.status).toBe(413);
    expect(events.rows).toHaveLength(0);
  });

  it('a signed body that is not JSON answers 200 and records nothing', async () => {
    const response = await send(slackRequest(null, { body: 'not json {' }));
    expect(response.status).toBe(200);
    expect(events.rows).toHaveLength(0);
  });
});

describe('protocol', () => {
  it('url_verification echoes the challenge with no install and the flag off', async () => {
    installs.rows.clear();
    flagImpl = () => Promise.resolve(false);
    const response = await send(
      slackRequest({
        token: VERIFICATION_TOKEN,
        challenge: CHALLENGE,
        type: 'url_verification',
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ challenge: CHALLENGE });
  });

  it('an envelope type it does not handle answers 200', async () => {
    const response = await send(
      slackRequest({ type: 'app_rate_limited', team_id: TEAM_A }),
    );
    expect(response.status).toBe(200);
    expect(events.rows).toHaveLength(0);
  });

  it('accepts an envelope with unknown fields', async () => {
    const response = await send(
      slackRequest(mention({ blocks: [] }, { context_team_id: TEAM_A })),
    );
    expect(response.status).toBe(200);
    expect(events.rows).toHaveLength(1);
  });
});

describe('mentions', () => {
  it('records once and publishes once with the IDs-only job; a retry adds nothing', async () => {
    const first = await send(slackRequest(mention()));
    expect(first.status).toBe(200);
    expect(events.rows).toHaveLength(1);
    expect(jobs).toEqual([
      {
        schemaVersion: 1,
        teamId: TEAM_A,
        appId: APP,
        eventId: EVENT_ID,
        eventType: 'app_mention',
      },
    ]);
    const row = events.rows[0];
    expect(row).toMatchObject({
      teamId: TEAM_A,
      appId: APP,
      eventId: EVENT_ID,
      eventType: 'app_mention',
      channelId: CHANNEL,
      senderUserId: SENDER,
      messageTs: MESSAGE_TS,
      threadTs: MESSAGE_TS,
      senderTeamId: null,
      enterpriseId: null,
      publishedAt: clock,
    });
    expect(row.textEnc).not.toBeNull();
    expect(row.textEnc).not.toContain(TEXT);
    expect(
      decryptSlackEventText(
        { teamId: TEAM_A, appId: APP, eventId: EVENT_ID },
        row.textEnc ?? '',
        row.keyVersion ?? '',
      ),
    ).toBe(`<@${BOT_USER}> ${TEXT}`);
    // The ciphertext is bound to its event.
    expect(() =>
      decryptSlackEventText(
        { teamId: TEAM_B, appId: APP, eventId: EVENT_ID },
        row.textEnc ?? '',
        row.keyVersion ?? '',
      ),
    ).toThrow();

    const retry = await send(
      slackRequest(mention(), {
        headers: {
          'x-slack-retry-num': '1',
          'x-slack-retry-reason': 'http_timeout',
        },
      }),
    );
    expect(retry.status).toBe(200);
    expect(events.rows).toHaveLength(1);
    expect(jobs).toHaveLength(1);
  });

  it("captures the sender's own team and the Enterprise Grid id for the resolver", async () => {
    await send(
      slackRequest(
        mention({ user_team: TEAM_B }, { enterprise_id: 'E0123ABCD' }),
      ),
    );
    expect(events.rows[0]).toMatchObject({
      teamId: TEAM_A,
      senderTeamId: TEAM_B,
      enterpriseId: 'E0123ABCD',
    });
  });

  it('records a mention whose sender team or Grid id is not a Slack id, without them', async () => {
    await send(
      slackRequest(mention({ user_team: 'not a team' }, { enterprise_id: 42 })),
    );
    expect(events.rows).toHaveLength(1);
    expect(events.rows[0]).toMatchObject({
      senderTeamId: null,
      enterpriseId: null,
    });
  });

  it('records the same event id under another team as its own row', async () => {
    await send(slackRequest(mention()));
    await send(slackRequest(mention({}, { team_id: TEAM_B })));
    expect(events.rows.map((row) => row.teamId)).toEqual([TEAM_A, TEAM_B]);
    expect(jobs).toHaveLength(2);
  });

  it('stores the root thread ts for a reply, and empty text as null', async () => {
    await send(slackRequest(mention({ thread_ts: ROOT_TS, text: '' })));
    expect(events.rows[0]).toMatchObject({
      messageTs: MESSAGE_TS,
      threadTs: ROOT_TS,
      textEnc: null,
      keyVersion: null,
    });
  });

  it.each([
    ['a bot message', { bot_id: 'B0TESTBOT1' }],
    ['the bot itself', { user: BOT_USER }],
    ['an edit', { edited: { user: SENDER, ts: MESSAGE_TS } }],
    ['a changed message', { subtype: 'message_changed' }],
    ['a disallowed subtype', { subtype: 'channel_join' }],
    ['a missing channel', { channel: undefined }],
    ['a malformed ts', { ts: 'yesterday' }],
  ])('drops %s with 200', async (_label, overrides) => {
    const response = await send(slackRequest(mention(overrides)));
    expect(response.status).toBe(200);
    expect(events.rows).toHaveLength(0);
    expect(jobs).toHaveLength(0);
  });

  it('drops a mention without a valid event_time', async () => {
    const response = await send(
      slackRequest(mention({}, { event_time: 'soon' })),
    );
    expect(response.status).toBe(200);
    expect(events.rows).toHaveLength(0);
  });

  it.each(['file_share', 'thread_broadcast'])(
    'records a %s mention',
    async (subtype) => {
      const response = await send(slackRequest(mention({ subtype })));
      expect(response.status).toBe(200);
      expect(events.rows).toHaveLength(1);
    },
  );

  it('records how many files a mention carries, and 0 for a missing or malformed list', async () => {
    const files = [{ id: 'F0FILE0001' }, { id: 'F0FILE0002' }];
    await send(slackRequest(mention({ subtype: 'file_share', files })));
    await send(slackRequest(mention({}, { event_id: 'Ev0PV52K91' })));
    await send(
      slackRequest(
        mention({ files: 'not a list' }, { event_id: 'Ev0PV52K92' }),
      ),
    );
    expect(events.rows.map((row) => row.fileCount)).toEqual([2, 0, 0]);
  });

  it('drops a mention while the flag is off or throws, keyed on the workspace', async () => {
    const asked: string[] = [];
    flagImpl = (teamId) => {
      asked.push(teamId);
      return Promise.resolve(false);
    };
    expect((await send(slackRequest(mention()))).status).toBe(200);
    flagImpl = () => Promise.reject(new Error(RAW_ERROR));
    expect((await send(slackRequest(mention()))).status).toBe(200);
    expect(asked).toEqual([TEAM_A]);
    expect(events.rows).toHaveLength(0);
  });

  it('drops a mention when the flag never answers', async () => {
    jest.useFakeTimers();
    flagImpl = () => new Promise<boolean>(() => undefined);
    const responding = send(slackRequest(mention()));
    await jest.advanceTimersByTimeAsync(500);
    const response = await responding;
    expect(response.status).toBe(200);
    expect(events.rows).toHaveLength(0);
  });

  it('drops a mention for an unknown or disabled install', async () => {
    installs.rows.delete(`${TEAM_A}/${APP}`);
    expect((await send(slackRequest(mention()))).status).toBe(200);
    installs.rows.set(`${TEAM_A}/${APP}`, {
      ...installRow(),
      disabledAt: START,
      disabledReason: 'app_uninstalled',
    });
    expect((await send(slackRequest(mention()))).status).toBe(200);
    expect(events.rows).toHaveLength(0);
  });

  it('answers 500 for a failed install read or insert', async () => {
    installs.failRead = true;
    expect((await send(slackRequest(mention()))).status).toBe(500);
    installs.failRead = false;
    events.failInsert = true;
    expect((await send(slackRequest(mention()))).status).toBe(500);
    expect(jobs).toHaveLength(0);
  });
});

describe('publish and sweep', () => {
  it('a failed publish answers 200, leaves the row pending, and one sweep publishes it', async () => {
    publishImpl = (job) =>
      Promise.resolve({ status: 'failed', eventId: job.eventId });
    expect((await send(slackRequest(mention()))).status).toBe(200);
    expect(events.rows[0].publishedAt).toBeNull();

    publishImpl = published;
    advance(31_000);
    const result = await sweep();
    expect(result.republished).toBe(1);
    expect(jobs).toHaveLength(1);
    expect(events.rows[0].publishedAt).not.toBeNull();
    expect((await sweep()).republished).toBe(0);
    expect(jobs).toHaveLength(1);
  });

  it('a publish that never settles answers 200; overlapping sweeps publish once', async () => {
    jest.useFakeTimers();
    publishImpl = () => new Promise<PublishResult>(() => undefined);
    const responding = send(slackRequest(mention()));
    await jest.advanceTimersByTimeAsync(1_500);
    expect((await responding).status).toBe(200);
    expect(events.rows[0].publishedAt).toBeNull();
    jest.useRealTimers();

    publishImpl = published;
    advance(31_000);
    const [a, b] = await Promise.all([sweep(), sweep()]);
    expect(a.republished + b.republished).toBe(1);
    expect(jobs).toHaveLength(1);
    expect(events.rows[0].publishAttempts).toBe(1);
  });

  it('a publish that succeeds after the deadline still stamps the row', async () => {
    jest.useFakeTimers();
    let resolveLate: (result: PublishResult) => void = () => undefined;
    publishImpl = (job) => {
      jobs.push(job);
      return new Promise<PublishResult>((resolve) => {
        resolveLate = resolve;
      });
    };
    const responding = send(slackRequest(mention()));
    await jest.advanceTimersByTimeAsync(1_500);
    expect((await responding).status).toBe(200);
    expect(events.rows[0].publishedAt).toBeNull();
    resolveLate({ status: 'published', eventId: EVENT_ID, messageId: 'late' });
    await jest.advanceTimersByTimeAsync(0);
    jest.useRealTimers();
    expect(events.rows[0].publishedAt).not.toBeNull();

    publishImpl = published;
    advance(31_000);
    expect((await sweep()).republished).toBe(0);
    expect(jobs).toHaveLength(1);
  });

  it('a stamp that fails after a publish answers 200, and the sweep republishes', async () => {
    events.failStamps = 1;
    expect((await send(slackRequest(mention()))).status).toBe(200);
    expect(jobs).toHaveLength(1);
    expect(events.rows[0].publishedAt).toBeNull();
    advance(31_000);
    expect((await sweep()).republished).toBe(1);
    expect(jobs).toHaveLength(2);
  });

  it('a redelivery of a pending original does not publish; the sweep does', async () => {
    publishImpl = (job) =>
      Promise.resolve({ status: 'failed', eventId: job.eventId });
    await send(slackRequest(mention()));
    publishImpl = published;
    await send(
      slackRequest(mention(), { headers: { 'x-slack-retry-num': '1' } }),
    );
    expect(jobs).toHaveLength(0);
    advance(31_000);
    await sweep();
    expect(jobs).toHaveLength(1);
  });

  it('leaves a row inside the grace period, and abandons one past an hour', async () => {
    publishImpl = (job) =>
      Promise.resolve({ status: 'failed', eventId: job.eventId });
    await send(slackRequest(mention()));
    publishImpl = published;
    advance(10_000);
    expect((await sweep()).republished).toBe(0);
    expect(events.rows[0].publishAttempts).toBe(0);

    advance(60 * 60_000);
    const result = await sweep();
    expect(result).toMatchObject({ abandoned: 1, republished: 0 });
    expect(events.rows[0].abandonedAt).not.toBeNull();
    expect(jobs).toHaveLength(0);
  });

  it('claims nothing while publishing is disabled', async () => {
    publishImpl = (job) =>
      Promise.resolve({ status: 'disabled', eventId: job.eventId });
    await send(slackRequest(mention()));
    advance(31_000);
    expect((await sweep(false)).republished).toBe(0);
    expect(events.rows[0].publishAttempts).toBe(0);
  });

  it('clears text at 24 hours and deletes the row at 7 days', async () => {
    await send(slackRequest(mention()));
    advance(24 * 60 * 60_000 + 1);
    expect((await sweep()).cleared).toBe(1);
    expect(events.rows[0]).toMatchObject({ textEnc: null, keyVersion: null });
    advance(6 * 24 * 60 * 60_000);
    expect((await sweep()).deleted).toBe(1);
    expect(events.rows).toHaveLength(0);
  });
});

describe('thread follow-ups', () => {
  const REPLY_TS = '1763900100.000300';
  const OTHER_USER = 'U0OTHERUS1';
  const threadReply = (
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> =>
    envelope({
      type: 'message',
      channel_type: 'channel',
      user: SENDER,
      text: TEXT,
      ts: REPLY_TS,
      thread_ts: ROOT_TS,
      channel: CHANNEL,
      event_ts: REPLY_TS,
      ...overrides,
    });
  const handRaised = (
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> =>
    envelope({
      type: 'reaction_added',
      user: SENDER,
      reaction: 'raised_hand',
      item_user: BOT_USER,
      item: { type: 'message', channel: CHANNEL, ts: REPLY_TS },
      event_ts: '1763900200.000400',
      ...overrides,
    });
  const handled = () =>
    logs
      .filter((line) => line.message === 'Slack event handled')
      .map((line) => ({
        level: line.level,
        outcome: (line.meta as { outcome?: unknown }).outcome,
      }));
  const nothingStored = (): void => {
    expect(events.rows).toEqual([]);
    expect(jobs).toEqual([]);
  };

  afterEach(() => {
    // Never the sender, channel or message ts, on any path.
    const recorded = inspect(logs, { depth: 8 });
    for (const sentinel of [CHANNEL, REPLY_TS, ROOT_TS, OTHER_USER]) {
      expect(recorded).not.toContain(sentinel);
    }
  });

  it('drops what can never count before the install read, at debug', async () => {
    const cases: Record<string, unknown>[] = [
      // A top-level post with text reaches the topic prefilter (CAN-9803);
      // one without text never counts.
      threadReply({ thread_ts: undefined, text: '' }),
      threadReply({ thread_ts: REPLY_TS }),
      threadReply({ bot_id: 'B0BOT00001' }),
      threadReply({ edited: { user: SENDER, ts: REPLY_TS } }),
      threadReply({
        subtype: 'message_changed',
        thread_ts: undefined,
        message: { thread_ts: ROOT_TS, text: TEXT },
      }),
      threadReply({ subtype: 'channel_join' }),
      // CAN-8124: an `im` message now reaches the DM path; group DMs stay
      // dropped here.
      threadReply({ channel_type: 'mpim' }),
      threadReply({ text: '   ' }),
      threadReply({ user: 'not-an-id' }),
      handRaised({ reaction: 'thumbsup' }),
      handRaised({ item: { type: 'file', channel: CHANNEL, ts: REPLY_TS } }),
      handRaised({ item_user: undefined }),
    ];
    for (const payload of cases) {
      const response = await send(slackRequest(payload));
      expect(response.status).toBe(200);
    }
    expect(installReads).toBe(0);
    expect(flagReads).toBe(0);
    expect(routeReads).toEqual([]);
    expect(humanNotes).toEqual([]);
    expect(reactionStops).toEqual([]);
    nothingStored();
    expect(handled()).toHaveLength(cases.length);
    expect(handled().every((line) => line.level === 'debug')).toBe(true);
  });

  it('records an eligible follow-up once under its root thread; a retry adds nothing', async () => {
    expect((await send(slackRequest(threadReply()))).status).toBe(200);
    expect(routeReads).toEqual([
      {
        teamId: TEAM_A,
        appId: APP,
        channelId: CHANNEL,
        threadTs: ROOT_TS,
        senderUserId: SENDER,
        messageTs: REPLY_TS,
        eventTime: clock,
        ambientAllowed: true,
      },
    ]);
    expect(events.rows).toHaveLength(1);
    expect(events.rows[0]).toMatchObject({
      eventType: 'message',
      messageTs: REPLY_TS,
      threadTs: ROOT_TS,
      senderUserId: SENDER,
      claim: 'follow_up',
      publishedAt: clock,
    });
    expect(events.rows[0]?.owner).toBeUndefined();
    expect(events.rows[0]?.textEnc).not.toContain(TEXT);
    expect(jobs).toEqual([
      {
        schemaVersion: 1,
        teamId: TEAM_A,
        appId: APP,
        eventId: EVENT_ID,
        eventType: 'message',
      },
    ]);
    await send(slackRequest(threadReply()));
    expect(events.rows).toHaveLength(1);
    expect(jobs).toHaveLength(1);
  });

  it('records the file count of a follow-up that shares files', async () => {
    await send(
      slackRequest(
        threadReply({ subtype: 'file_share', files: [{ id: 'F0FILE0001' }] }),
      ),
    );
    expect(events.rows.map((row) => row.fileCount)).toEqual([1]);
  });

  it('drops a follow-up that mentions someone else, or a sender with no live conversation, storing nothing', async () => {
    for (const text of [
      `<@${OTHER_USER}> what do you think?`,
      `<@${OTHER_USER}|someone> over to you`,
      '<!here> heads up',
      '<!subteam^S0TEAM0001> please look',
    ]) {
      await send(slackRequest(threadReply({ text })));
    }
    expect(routeReads).toEqual([]);
    // Each is still a person answering in the thread (CAN-9801).
    expect(humanNotes).toHaveLength(4);
    expect(humanNotes[0]).toEqual({
      thread: {
        teamId: TEAM_A,
        appId: APP,
        channelId: CHANNEL,
        threadTs: ROOT_TS,
      },
      messageTs: REPLY_TS,
      senderUserId: SENDER,
    });
    routeImpl = () => Promise.resolve({ kind: 'none' });
    await send(slackRequest(threadReply()));
    nothingStored();
    expect(handled().map((line) => line.outcome)).toEqual([
      'ignored:mentions_other',
      'ignored:mentions_other',
      'ignored:mentions_other',
      'ignored:mentions_other',
      'ignored:not_follow_up',
    ]);
    expect(handled().every((line) => line.level === 'info')).toBe(true);
  });

  it('CAN-10212: a reply that mentions the bot twice records one row and publishes one job; its `message` copy and a retry add nothing', async () => {
    const twice = `<@${BOT_USER}> first ask\n<@${BOT_USER}> second ask`;
    const asMention = mention(
      { ts: REPLY_TS, thread_ts: ROOT_TS, text: twice },
      { event_id: 'Ev0PV52K23' },
    );
    await send(slackRequest(asMention));
    await send(slackRequest(threadReply({ text: twice })));
    await send(slackRequest(asMention));
    expect(events.rows).toHaveLength(1);
    expect(jobs).toHaveLength(1);
    expect(handled().map((line) => line.outcome)).toEqual([
      'published',
      'ignored:mentions_bot',
      'duplicate',
    ]);
  });

  it('drops a thread reply that mentions the bot; the same message as app_mention is recorded once', async () => {
    await send(slackRequest(threadReply({ text: `<@${BOT_USER}> ${TEXT}` })));
    expect(routeReads).toEqual([]);
    expect(humanNotes).toHaveLength(1);
    nothingStored();
    await send(
      slackRequest(
        mention(
          { ts: REPLY_TS, thread_ts: ROOT_TS },
          { event_id: 'Ev0PV52K22' },
        ),
      ),
    );
    expect(events.rows.map((row) => row.eventType)).toEqual(['app_mention']);
    expect(handled().map((line) => line.outcome)).toEqual([
      'ignored:mentions_bot',
      'published',
    ]);
  });

  it('answers 500 when the routing read or the stop write throws, storing nothing; a failed note on a dropped reply still answers 200', async () => {
    routeImpl = () => Promise.reject(new Error(RAW_ERROR));
    expect((await send(slackRequest(threadReply()))).status).toBe(500);
    // A dropped reply's note is best effort: no Slack retry for it.
    noteImpl = () => Promise.reject(new Error(RAW_ERROR));
    expect(
      (await send(slackRequest(threadReply({ text: `<@${OTHER_USER}> look` }))))
        .status,
    ).toBe(200);
    expect(
      logs.some((line) => line.message === 'Slack human-message note failed'),
    ).toBe(true);
    stopImpl = () => Promise.reject(new Error(RAW_ERROR));
    expect((await send(slackRequest(handRaised()))).status).toBe(500);
    nothingStored();
  });

  it('the flag off drops a follow-up and a reaction with no routing read, note or stop write', async () => {
    flagImpl = () => Promise.resolve(false);
    await send(slackRequest(threadReply()));
    await send(slackRequest(threadReply({ text: `<@${OTHER_USER}> look` })));
    await send(slackRequest(handRaised()));
    expect(routeReads).toEqual([]);
    expect(humanNotes).toEqual([]);
    expect(reactionStops).toEqual([]);
    nothingStored();
    expect(handled().map((line) => line.outcome)).toEqual([
      'ignored:flag_off',
      'ignored:flag_off',
      'ignored:flag_off',
    ]);
  });

  it("only a ✋ on the bot's own message, by someone else than the bot, writes a stop; nothing is stored", async () => {
    await send(slackRequest(handRaised({ item_user: OTHER_USER })));
    await send(slackRequest(handRaised({ user: BOT_USER })));
    expect(reactionStops).toEqual([]);
    for (const reaction of [
      'raised_hand',
      'hand',
      'raised_hand::skin-tone-3',
    ]) {
      await send(slackRequest(handRaised({ reaction })));
    }
    // Another person's ✋ reaches the store, which only matches the asker.
    await send(slackRequest(handRaised({ user: OTHER_USER })));
    expect(reactionStops).toHaveLength(4);
    expect(reactionStops[0]).toEqual({
      teamId: TEAM_A,
      appId: APP,
      channelId: CHANNEL,
      replyTs: REPLY_TS,
      reactorUserId: SENDER,
      eventTime: clock,
      now: clock,
    });
    expect(reactionStops[3]?.reactorUserId).toBe(OTHER_USER);
    nothingStored();
    expect(handled().map((line) => line.outcome)).toEqual([
      'ignored:reaction',
      'ignored:reaction',
      'reaction:stop',
      'reaction:stop',
      'reaction:stop',
      'reaction:stop',
    ]);
  });
});

describe('ambient thread replies (CAN-9801)', () => {
  // Aaron owns the agent that replied in the thread; Carol is SENDER.
  const OWNER = 'U0OWNER001';
  const OWNER_TEAM = 'T0OWNTEAM1';
  const REPLY_TS = '1763900100.000300';
  const OTHER_EVENT = 'Ev0PV52K29';
  const threadReply = (
    overrides: Record<string, unknown> = {},
    envelopeOverrides: Record<string, unknown> = {},
  ): Record<string, unknown> =>
    envelope(
      {
        type: 'message',
        channel_type: 'channel',
        user: SENDER,
        text: TEXT,
        ts: REPLY_TS,
        thread_ts: ROOT_TS,
        channel: CHANNEL,
        event_ts: REPLY_TS,
        ...overrides,
      },
      envelopeOverrides,
    );
  const outcomes = (): unknown[] =>
    logs
      .filter((line) => line.message === 'Slack event handled')
      .map((line) => (line.meta as { outcome?: unknown }).outcome);

  afterEach(() => {
    // Never the owner, the channel or the message ts, on any path.
    const recorded = inspect(logs, { depth: 8 });
    for (const sentinel of [OWNER, OWNER_TEAM, CHANNEL, REPLY_TS, ROOT_TS]) {
      expect(recorded).not.toContain(sentinel);
    }
  });

  it("records Carol's untagged reply for the agent of Aaron, who replied in the thread", async () => {
    routeImpl = () =>
      Promise.resolve({
        kind: 'ambient',
        owner: { userId: OWNER, teamId: OWNER_TEAM },
      });
    expect((await send(slackRequest(threadReply()))).status).toBe(200);
    expect(events.rows).toHaveLength(1);
    expect(events.rows[0]).toMatchObject({
      eventType: 'ambient',
      senderUserId: SENDER,
      owner: { userId: OWNER, teamId: OWNER_TEAM },
      claim: 'ambient',
      messageTs: REPLY_TS,
      threadTs: ROOT_TS,
    });
    expect(events.rows[0]?.textEnc).not.toContain(TEXT);
    expect(jobs.map((job) => job.eventType)).toEqual(['ambient']);
    // The same outcome as a follow-up: the log never says whose agent.
    expect(outcomes()).toEqual(['published']);
  });

  it('never lets a Slack Connect channel, or an envelope that does not say, reach someone else', async () => {
    await send(slackRequest(threadReply({}, { is_ext_shared_channel: true })));
    await send(
      slackRequest(
        threadReply(
          {},
          { is_ext_shared_channel: undefined, event_id: OTHER_EVENT },
        ),
      ),
    );
    await send(
      slackRequest(
        threadReply(
          {},
          { is_ext_shared_channel: 'false', event_id: 'Ev0PV52K31' },
        ),
      ),
    );
    expect(routeReads.map((read) => read.ambientAllowed)).toEqual([
      false,
      false,
      false,
    ]);
  });

  it('claims each message once: a second untagged path is dropped, a mention still takes it', async () => {
    routeImpl = () =>
      Promise.resolve({
        kind: 'ambient',
        owner: { userId: OWNER, teamId: null },
      });
    await send(slackRequest(threadReply()));
    await send(slackRequest(threadReply({}, { event_id: OTHER_EVENT })));
    expect(events.rows.map((row) => row.eventId)).toEqual([EVENT_ID]);
    expect(jobs).toHaveLength(1);
    await send(
      slackRequest(
        mention(
          { ts: REPLY_TS, thread_ts: ROOT_TS },
          { event_id: 'Ev0PV52K30' },
        ),
      ),
    );
    expect(events.rows.map((row) => [row.eventType, row.claim])).toEqual([
      ['ambient', 'ambient'],
      ['app_mention', 'mention'],
    ]);
    expect(outcomes()).toEqual(['published', 'duplicate', 'published']);
  });

  describe('the routing rule', () => {
    const at = (minutes: number, seconds = 0): Date =>
      new Date(START.getTime() + minutes * 60_000 + seconds * 1000);
    const reply = { eventTime: at(30), ambientAllowed: true };
    const none = {
      own: { open: null, anchor: null },
      ambientOwner: null,
      ambientAnchor: null,
      threadStopped: false,
    };
    const aaron = { userId: OWNER, teamId: null };

    it("the sender's own live conversation comes first: a follow-up, even in a stopped thread", () => {
      expect(
        slackThreadReplyRouteOf(
          {
            own: { open: true, anchor: at(1) },
            ambientOwner: aaron,
            ambientAnchor: at(2),
            threadStopped: true,
          },
          reply,
        ),
      ).toEqual({ kind: 'follow_up' });
    });

    it("then the latest other agent's owner, within 30 minutes of that agent's latest post", () => {
      const read = { ...none, ambientOwner: aaron, ambientAnchor: at(0) };
      expect(slackThreadReplyRouteOf(read, reply)).toEqual({
        kind: 'ambient',
        owner: aaron,
      });
      expect(
        slackThreadReplyRouteOf(read, { ...reply, eventTime: at(30, 1) }),
      ).toEqual({ kind: 'none' });
    });

    it('never in a Slack Connect channel or a thread whose ambient replies were stopped', () => {
      const read = { ...none, ambientOwner: aaron, ambientAnchor: at(1) };
      expect(
        slackThreadReplyRouteOf(read, { ...reply, ambientAllowed: false }),
      ).toEqual({ kind: 'none' });
      expect(
        slackThreadReplyRouteOf({ ...read, threadStopped: true }, reply),
      ).toEqual({ kind: 'none' });
    });

    it("a person's own untagged post in a thread their agent hasn't joined wakes nothing", () => {
      // The read never names the sender as another agent's owner.
      expect(slackThreadReplyRouteOf(none, reply)).toEqual({ kind: 'none' });
      expect(
        slackThreadReplyRouteOf(
          { ...none, own: { open: false, anchor: at(29) } },
          reply,
        ),
      ).toEqual({ kind: 'none' });
    });
  });
});

describe('tagged people (CAN-9802)', () => {
  // Carol (SENDER) tags Aaron, who linked Slack; Bea is tagged but unlinked.
  const AARON = 'U0AARON001';
  const BEA = 'U0BEA00001';
  const REPLY_TS = '1763900100.000300';
  const OTHER_EVENT = 'Ev0PV52K40';
  const post = (
    overrides: Record<string, unknown> = {},
    envelopeOverrides: Record<string, unknown> = {},
  ): Record<string, unknown> =>
    envelope(
      {
        type: 'message',
        channel_type: 'channel',
        user: SENDER,
        text: `<@${AARON}> ${TEXT}`,
        ts: MESSAGE_TS,
        channel: CHANNEL,
        event_ts: MESSAGE_TS,
        ...overrides,
      },
      envelopeOverrides,
    );
  const reply = (
    overrides: Record<string, unknown> = {},
    envelopeOverrides: Record<string, unknown> = {},
  ): Record<string, unknown> =>
    post(
      { ts: REPLY_TS, thread_ts: ROOT_TS, event_ts: REPLY_TS, ...overrides },
      envelopeOverrides,
    );
  const outcomes = (): unknown[] =>
    logs
      .filter((line) => line.message === 'Slack event handled')
      .map((line) => (line.meta as { outcome?: unknown }).outcome);
  const scoped = (): void => {
    installs.rows.set(`${TEAM_A}/${APP}`, scopedInstallRow());
  };

  afterEach(() => {
    // Never who was tagged, the channel or the message ts, on any path.
    const recorded = inspect(logs, { depth: 8 });
    for (const sentinel of [AARON, BEA, CHANNEL, MESSAGE_TS, REPLY_TS]) {
      expect(recorded).not.toContain(sentinel);
    }
  });

  it('drops a top-level post without text before the install read; an untagged one reaches only the topic prefilter, a tagged one the link read', async () => {
    scoped();
    await send(slackRequest(post({ text: '  ' })));
    expect(installReads).toBe(0);
    expect(flagReads).toBe(0);
    // CAN-9803: an untagged post, a broadcast included, is read for the
    // topic prefilter, which matches nobody here.
    await send(slackRequest(post({ text: TEXT })));
    await send(slackRequest(post({ text: '<!here> deploy is out' })));
    expect(installReads).toBe(2);
    expect(linkedReads).toEqual([]);
    expect(interestReads).toHaveLength(2);
    expect(outcomes()).toEqual([
      'ignored:not_thread',
      'ignored:no_topic',
      'ignored:no_topic',
    ]);
    await send(slackRequest(post()));
    expect(interestReads).toHaveLength(2);
    expect(outcomes()[3]).toBe('published');
  });

  it("records a top-level post that tags Aaron for Aaron's agent, in a thread under the post", async () => {
    scoped();
    expect((await send(slackRequest(post()))).status).toBe(200);
    expect(linkedReads).toEqual([
      { teamId: TEAM_A, appId: APP, userIds: [AARON] },
    ]);
    expect(events.rows).toHaveLength(1);
    expect(events.rows[0]).toMatchObject({
      eventType: 'tagged',
      senderUserId: SENDER,
      owner: { userId: AARON, teamId: TEAM_A },
      ownerCandidates: [AARON],
      claim: 'ambient',
      messageTs: MESSAGE_TS,
      // The post is the root of the thread the reply goes in.
      threadTs: MESSAGE_TS,
    });
    expect(events.rows[0]?.textEnc).not.toContain(TEXT);
    expect(jobs.map((job) => job.eventType)).toEqual(['tagged']);
    // No thread an agent is in yet: nothing to note.
    expect(humanNotes).toEqual([]);
    expect(routeReads).toEqual([]);
    expect(outcomes()).toEqual(['published']);
  });

  it('keeps the tagged linked people in the message order, never the sender or a repeat', async () => {
    scoped();
    linkedImpl = () => Promise.resolve([AARON]);
    await send(
      slackRequest(
        reply({
          text: `<@${BEA}> <@${SENDER}> <@${AARON}|aaron> <@${BEA}> ${TEXT}`,
        }),
      ),
    );
    expect(linkedReads.map((read) => read.userIds)).toEqual([[BEA, AARON]]);
    expect(events.rows[0]).toMatchObject({
      eventType: 'tagged',
      owner: { userId: AARON, teamId: TEAM_A },
      ownerCandidates: [AARON],
      threadTs: ROOT_TS,
    });
    // A tagged thread reply is still a person answering in the thread.
    expect(humanNotes).toEqual([
      {
        thread: {
          teamId: TEAM_A,
          appId: APP,
          channelId: CHANNEL,
          threadTs: ROOT_TS,
        },
        messageTs: REPLY_TS,
        senderUserId: SENDER,
      },
    ]);
    expect(
      slackTaggedPeopleOf(
        Array.from({ length: 12 }, (_, i) => `<@U0PERSON${i % 10}${i}>`).join(
          ' ',
        ),
        BOT_USER,
        SENDER,
      ),
    ).toHaveLength(10);
  });

  it('an install without channels:read and groups:read behaves as today: a tag reaches nobody, with no link read', async () => {
    await send(slackRequest(reply()));
    await send(slackRequest(post({}, { event_id: OTHER_EVENT })));
    installs.rows.set(`${TEAM_A}/${APP}`, {
      ...installRow(),
      scopes: ['app_mentions:read', 'channels:read'],
    });
    await send(slackRequest(post({}, { event_id: 'Ev0PV52K41' })));
    expect(linkedReads).toEqual([]);
    expect(events.rows).toEqual([]);
    expect(jobs).toEqual([]);
    expect(outcomes()).toEqual([
      'ignored:mentions_other',
      'ignored:mentions_other',
      'ignored:mentions_other',
    ]);
  });

  it('never in a Slack Connect channel, or one whose envelope does not say', async () => {
    scoped();
    await send(slackRequest(post({}, { is_ext_shared_channel: true })));
    await send(
      slackRequest(
        post({}, { is_ext_shared_channel: undefined, event_id: OTHER_EVENT }),
      ),
    );
    expect(linkedReads).toEqual([]);
    expect(events.rows).toEqual([]);
  });

  it("a message that also mentions the bot stays the sender's own", async () => {
    scoped();
    await send(slackRequest(post({ text: `<@${BOT_USER}> <@${AARON}> look` })));
    expect(linkedReads).toEqual([]);
    expect(events.rows).toEqual([]);
    await send(slackRequest(mention({}, { event_id: OTHER_EVENT })));
    expect(events.rows.map((row) => [row.eventType, row.owner])).toEqual([
      ['app_mention', undefined],
    ]);
    expect(outcomes()).toEqual(['ignored:mentions_bot', 'published']);
  });

  it("opens the thread's state with each recorded tagged message and its sender, never for one it doesn't record", async () => {
    scoped();
    await send(slackRequest(post()));
    await send(slackRequest(reply({}, { event_id: OTHER_EVENT })));
    const thread = (threadTs: string) => ({
      teamId: TEAM_A,
      appId: APP,
      channelId: CHANNEL,
      threadTs,
    });
    expect(threadOpens).toEqual([
      {
        thread: thread(MESSAGE_TS),
        messageTs: MESSAGE_TS,
        senderUserId: SENDER,
      },
      { thread: thread(ROOT_TS), messageTs: REPLY_TS, senderUserId: SENDER },
    ]);
    // Only for a message that is recorded; a failed open records nothing.
    linkedImpl = () => Promise.resolve([]);
    await send(slackRequest(post({}, { event_id: 'Ev0PV52K43' })));
    expect(threadOpens).toHaveLength(2);
    linkedImpl = (tagged) => Promise.resolve(tagged.userIds);
    openImpl = () => Promise.reject(new Error(RAW_ERROR));
    expect(
      (await send(slackRequest(post({}, { event_id: 'Ev0PV52K44' })))).status,
    ).toBe(500);
    expect(events.rows.map((row) => row.eventId)).toEqual([
      EVENT_ID,
      OTHER_EVENT,
    ]);
  });

  it('a tag of nobody linked records nothing; a failed link read answers 500', async () => {
    scoped();
    linkedImpl = () => Promise.resolve([]);
    await send(slackRequest(post()));
    linkedImpl = () => Promise.reject(new Error(RAW_ERROR));
    expect((await send(slackRequest(post()))).status).toBe(500);
    expect(events.rows).toEqual([]);
    // The failure logs as `Slack event failed`, by error name only.
    expect(outcomes()).toEqual(['ignored:mentions_other']);
  });

  it('claims each message once, and the flag off reads no link', async () => {
    scoped();
    await send(slackRequest(post()));
    await send(slackRequest(post({}, { event_id: OTHER_EVENT })));
    expect(events.rows.map((row) => row.eventId)).toEqual([EVENT_ID]);
    flagImpl = () => Promise.resolve(false);
    await send(slackRequest(post({}, { event_id: 'Ev0PV52K42' })));
    expect(linkedReads).toHaveLength(2);
    expect(outcomes()).toEqual(['published', 'duplicate', 'ignored:flag_off']);
  });

  it('membership events keep the cached member list current whatever the flag says', async () => {
    flagImpl = () => Promise.resolve(false);
    const member = (
      type: string,
      overrides: Record<string, unknown> = {},
      envelopeOverrides: Record<string, unknown> = {},
    ) =>
      envelope(
        {
          type,
          user: AARON,
          channel: CHANNEL,
          channel_type: 'G',
          team: TEAM_A,
          ...overrides,
        },
        envelopeOverrides,
      );
    const earlier = nowSeconds() - 30;
    await send(slackRequest(member('member_joined_channel')));
    // A late delivery carries its own, earlier, event time: the store
    // orders each person's events by it.
    await send(
      slackRequest(member('member_left_channel', {}, { event_time: earlier })),
    );
    await send(slackRequest(member('member_left_channel', { user: 7 })));
    await send(
      slackRequest(
        member('member_left_channel', {}, { event_time: 'yesterday' }),
      ),
    );
    // The bot's own join or leave: it heard nothing while it was out.
    await send(
      slackRequest(member('member_joined_channel', { user: BOT_USER })),
    );
    const ref = { teamId: TEAM_A, appId: APP, channelId: CHANNEL };
    expect(memberWrites).toEqual([
      { change: 'joined', ref, userId: AARON, eventTime: clock },
      {
        change: 'left',
        ref,
        userId: AARON,
        eventTime: new Date(earlier * 1000),
      },
      { change: 'invalidated', ref },
    ]);
    memberImpl = () => Promise.reject(new Error(RAW_ERROR));
    expect(
      (await send(slackRequest(member('member_left_channel')))).status,
    ).toBe(500);
    expect(flagReads).toBe(0);
    expect(outcomes()).toEqual([
      'member:joined',
      'member:left',
      'ignored:malformed',
      'ignored:malformed',
      'member:joined',
    ]);
  });
});

describe('direct messages (CAN-8124)', () => {
  const DM_CHANNEL = 'D0TESTDM01';
  const REPLY_TS = '1763900100.000300';
  const OTHER_BOT = 'U0OTHERBOT';
  const dm = (
    overrides: Record<string, unknown> = {},
    envelopeOverrides: Record<string, unknown> = {},
  ): Record<string, unknown> =>
    envelope(
      {
        type: 'message',
        channel_type: 'im',
        user: SENDER,
        text: TEXT,
        ts: MESSAGE_TS,
        channel: DM_CHANNEL,
        event_ts: MESSAGE_TS,
        ...overrides,
      },
      envelopeOverrides,
    );
  const handled = () =>
    logs
      .filter((line) => line.message === 'Slack event handled')
      .map((line) => ({
        level: line.level,
        outcome: (line.meta as { outcome?: unknown }).outcome,
      }));
  const nothingStored = (): void => {
    expect(events.rows).toEqual([]);
    expect(jobs).toEqual([]);
  };

  afterEach(() => {
    // Never the sender, channel or message ts, the warn line included.
    const recorded = inspect(logs, { depth: 8 });
    for (const sentinel of [DM_CHANNEL, MESSAGE_TS, REPLY_TS, ROOT_TS]) {
      expect(recorded).not.toContain(sentinel);
    }
  });

  it('drops what can never count before the install read; the bot guard at warn', async () => {
    const debugCases: [Record<string, unknown>, string][] = [
      [dm({ bot_id: 'B0BOT00001', user: BOT_USER }), 'ignored:bot'],
      [
        dm({ bot_id: 'B0BOT00001', user: BOT_USER, thread_ts: ROOT_TS }),
        'ignored:bot',
      ],
      [dm({ edited: { user: SENDER, ts: MESSAGE_TS } }), 'ignored:edit'],
      [dm({ subtype: 'message_changed' }), 'ignored:edit'],
      [dm({ subtype: 'channel_join' }), 'ignored:subtype'],
      [dm({ text: '   ' }), 'ignored:empty'],
      [dm({ text: undefined }), 'ignored:empty'],
      [dm({ thread_ts: 'nope' }), 'ignored:malformed'],
      [dm({ user: 'not-an-id' }), 'ignored:malformed'],
    ];
    const guardCases: Record<string, unknown>[] = [
      dm({}, { authorizations: [{ user_id: BOT_USER, is_bot: false }] }),
      dm({}, { authorizations: undefined }),
      dm({}, { authorizations: 'nope' }),
      dm({}, { authorizations: [] }),
      dm({}, { authorizations: [{ user_id: BOT_USER, is_bot: 'true' }] }),
    ];
    for (const [payload] of debugCases) {
      expect((await send(slackRequest(payload))).status).toBe(200);
    }
    for (const payload of guardCases) {
      expect((await send(slackRequest(payload))).status).toBe(200);
    }
    expect(installReads).toBe(0);
    expect(flagReads).toBe(0);
    nothingStored();
    expect(handled()).toEqual([
      ...debugCases.map(([, outcome]) => ({ level: 'debug', outcome })),
      ...guardCases.map(() => ({
        level: 'warn',
        outcome: 'ignored:not_bot_dm',
      })),
    ]);
    // The warn line carries the ids and the outcome only.
    for (const line of logs.filter((entry) => entry.level === 'warn')) {
      expect(line.meta).toEqual({
        outcome: 'ignored:not_bot_dm',
        teamId: TEAM_A,
        appId: APP,
        eventId: EVENT_ID,
      });
    }
  });

  it('drops a group DM before the install read', async () => {
    await send(
      slackRequest(dm({ channel_type: 'mpim', channel: 'G0GROUPDM1' })),
    );
    expect(installReads).toBe(0);
    nothingStored();
    expect(handled()).toEqual([
      { level: 'debug', outcome: 'ignored:event_type' },
    ]);
  });

  it('a malformed authorizations never fails another event type', async () => {
    await send(slackRequest(mention({}, { authorizations: 'nope' })));
    expect(events.rows.map((row) => row.eventType)).toEqual(['app_mention']);
    expect(handled().map((line) => line.outcome)).toEqual(['published']);
  });

  it('records a top-level DM once as the root of its own thread; a retry adds nothing', async () => {
    expect((await send(slackRequest(dm()))).status).toBe(200);
    expect(events.rows).toHaveLength(1);
    expect(events.rows[0]).toMatchObject({
      eventType: 'direct_message',
      channelId: DM_CHANNEL,
      messageTs: MESSAGE_TS,
      threadTs: MESSAGE_TS,
      senderUserId: SENDER,
      publishedAt: clock,
    });
    expect(events.rows[0]?.textEnc).not.toBeNull();
    expect(events.rows[0]?.textEnc).not.toContain(TEXT);
    expect(jobs).toEqual([
      {
        schemaVersion: 1,
        teamId: TEAM_A,
        appId: APP,
        eventId: EVENT_ID,
        eventType: 'direct_message',
      },
    ]);
    await send(slackRequest(dm()));
    expect(events.rows).toHaveLength(1);
    expect(jobs).toHaveLength(1);
    expect(handled().map((line) => line.outcome)).toEqual([
      'published',
      'duplicate',
    ]);
  });

  it('records a DM thread reply under its root, and a file-only DM with no text', async () => {
    await send(slackRequest(dm({ ts: REPLY_TS, thread_ts: ROOT_TS })));
    await send(
      slackRequest(
        dm(
          { subtype: 'file_share', text: '', files: [{ id: 'F0FILE0001' }] },
          { event_id: 'Ev0PV52K22' },
        ),
      ),
    );
    expect(events.rows.map((row) => [row.messageTs, row.threadTs])).toEqual([
      [REPLY_TS, ROOT_TS],
      [MESSAGE_TS, MESSAGE_TS],
    ]);
    expect(events.rows[1]?.textEnc).toBeNull();
    expect(events.rows[1]?.keyVersion).toBeNull();
    expect(events.rows.map((row) => row.fileCount)).toEqual([0, 1]);
  });

  it("after the install read, refuses another bot's authorization at warn and drops the bot's own user", async () => {
    await send(
      slackRequest(
        dm({}, { authorizations: [{ user_id: OTHER_BOT, is_bot: true }] }),
      ),
    );
    await send(slackRequest(dm({ user: BOT_USER }), {}));
    expect(installReads).toBe(2);
    expect(flagReads).toBe(0);
    nothingStored();
    expect(handled()).toEqual([
      { level: 'warn', outcome: 'ignored:not_bot_dm' },
      { level: 'info', outcome: 'ignored:bot' },
    ]);
  });

  it('is silent with the flag off and stores nothing', async () => {
    flagImpl = () => Promise.resolve(false);
    expect((await send(slackRequest(dm()))).status).toBe(200);
    nothingStored();
    expect(handled().map((line) => line.outcome)).toEqual(['ignored:flag_off']);
  });

  it('drops an app_mention in a D channel before the flag; a G channel is still recorded', async () => {
    await send(slackRequest(mention({ channel: DM_CHANNEL })));
    expect(flagReads).toBe(0);
    nothingStored();
    await send(
      slackRequest(
        mention({ channel: 'G0PRIVATE1' }, { event_id: 'Ev0PV52K22' }),
      ),
    );
    expect(events.rows.map((row) => row.channelId)).toEqual(['G0PRIVATE1']);
    expect(handled().map((line) => line.outcome)).toEqual([
      'ignored:event_type',
      'published',
    ]);
  });
});

describe('lifecycle', () => {
  const disabledReason = (): SlackBotInstallDisabledReason | null =>
    installs.rows.get(`${TEAM_A}/${APP}`)?.disabledReason ?? null;

  it('app_uninstalled disables the install with the flag off', async () => {
    flagImpl = () => Promise.resolve(false);
    const response = await send(
      slackRequest(envelope({ type: 'app_uninstalled' })),
    );
    expect(response.status).toBe(200);
    expect(disabledReason()).toBe('app_uninstalled');

    // A later revocation keeps the first reason.
    await send(
      slackRequest(
        envelope({ type: 'tokens_revoked', tokens: { bot: [BOT_USER] } }),
      ),
    );
    expect(disabledReason()).toBe('app_uninstalled');
    expect(events.rows).toHaveLength(0);
  });

  it('tokens_revoked disables only for the bot token', async () => {
    flagImpl = () => Promise.resolve(false);
    await send(
      slackRequest(
        envelope({ type: 'tokens_revoked', tokens: { oauth: [SENDER] } }),
      ),
    );
    expect(disabledReason()).toBeNull();
    await send(
      slackRequest(
        envelope({ type: 'tokens_revoked', tokens: { bot: [BOT_USER] } }),
      ),
    );
    expect(disabledReason()).toBe('tokens_revoked');
  });

  it('either event for an unknown install changes nothing', async () => {
    const unknownTeam = 'T0UNKNOWN1';
    for (const event of [
      { type: 'app_uninstalled' },
      { type: 'tokens_revoked', tokens: { bot: [BOT_USER] } },
    ]) {
      const response = await send(
        slackRequest(envelope(event, { team_id: unknownTeam })),
      );
      expect(response.status).toBe(200);
    }
    expect(installs.rows.size).toBe(2);
    expect(disabledReason()).toBeNull();
  });
});

describe('topic posts (CAN-9803)', () => {
  // Carol (SENDER) posts at the top level without tagging anyone. Aaron, Bea,
  // Dee, Eve and Fay linked Slack and shared what they work on.
  const AARON = 'U0AARON001';
  const BEA = 'U0BEA00001';
  const DEE = 'U0DEE00001';
  const EVE = 'U0EVE00001';
  const FAY = 'U0FAY00001';
  const PULL_REQUEST = '#12544';
  const QUESTION = 'anyone know why #12544 is red on main';
  const profile = (
    slackUserId: string,
    terms: readonly SlackInterestTerm[],
  ): SlackInterestProfileForMatch => ({
    slackUserId,
    terms: prepareInterestTerms(terms),
  });
  const AARON_PROFILE = profile(AARON, [
    { text: PULL_REQUEST, kind: 'id' },
    { text: 'canopy', kind: 'name' },
    { text: 'Answer untagged Slack posts', kind: 'phrase' },
  ]);
  const BEA_PROFILE = profile(BEA, [{ text: 'billing-service', kind: 'name' }]);
  const post = (
    overrides: Record<string, unknown> = {},
    envelopeOverrides: Record<string, unknown> = {},
  ): Record<string, unknown> =>
    envelope(
      {
        type: 'message',
        channel_type: 'channel',
        user: SENDER,
        text: QUESTION,
        ts: MESSAGE_TS,
        channel: CHANNEL,
        event_ts: MESSAGE_TS,
        ...overrides,
      },
      envelopeOverrides,
    );
  const outcomes = (): unknown[] =>
    logs
      .filter((line) => line.message === 'Slack event handled')
      .map((line) => (line.meta as { outcome?: unknown }).outcome);
  const matchedLogs = (): unknown[] =>
    logs
      .filter((line) => line.message === 'slack.topic.matched')
      .map((line) => line.meta);
  const scoped = (): void => {
    installs.rows.set(`${TEAM_A}/${APP}`, scopedInstallRow());
  };

  afterEach(() => {
    // Counts and timings only: never a term, a person, the channel or ts.
    const recorded = inspect(logs, { depth: 8 });
    for (const sentinel of [
      AARON,
      BEA,
      DEE,
      EVE,
      FAY,
      'U0OTHER',
      PULL_REQUEST,
      'canopy',
      'billing-service',
      CHANNEL,
      MESSAGE_TS,
    ]) {
      expect(recorded).not.toContain(sentinel);
    }
  });

  it("records a top-level post naming Aaron's open pull request for Aaron's agent, in a thread under the post", async () => {
    scoped();
    interestImpl = () => Promise.resolve([AARON_PROFILE, BEA_PROFILE]);
    expect((await send(slackRequest(post()))).status).toBe(200);
    // Linked people of the install's team, never the sender's own profile.
    expect(interestReads).toEqual([
      { teamId: TEAM_A, appId: APP, exceptSlackUserId: SENDER },
    ]);
    expect(events.rows).toHaveLength(1);
    expect(events.rows[0]).toMatchObject({
      eventType: 'topic',
      senderUserId: SENDER,
      owner: { userId: AARON, teamId: TEAM_A },
      ownerCandidates: [AARON],
      ownerCandidateWeights: [1],
      claim: 'ambient',
      messageTs: MESSAGE_TS,
      threadTs: MESSAGE_TS,
    });
    expect(events.rows[0]?.textEnc).not.toContain(QUESTION);
    expect(jobs.map((job) => job.eventType)).toEqual(['topic']);
    // The thread opens with the post and its sender, so someone else's
    // answer keeps every agent silent.
    expect(threadOpens).toEqual([
      {
        thread: {
          teamId: TEAM_A,
          appId: APP,
          channelId: CHANNEL,
          threadTs: MESSAGE_TS,
        },
        messageTs: MESSAGE_TS,
        senderUserId: SENDER,
      },
    ]);
    expect(routeReads).toEqual([]);
    expect(linkedReads).toEqual([]);
    expect(matchedLogs()).toEqual([
      expect.objectContaining({ profiles: 2, matched: 1, candidates: 1 }),
    ]);
    expect(outcomes()).toEqual(['published']);
  });

  it('a post that matches nobody stores no row and reaches no computer', async () => {
    scoped();
    interestImpl = () => Promise.resolve([AARON_PROFILE, BEA_PROFILE]);
    await send(slackRequest(post({ text: 'lunch at noon anyone?' })));
    expect(events.rows).toEqual([]);
    expect(jobs).toEqual([]);
    expect(threadOpens).toEqual([]);
    expect(memberReads).toEqual([]);
    expect(outcomes()).toEqual(['ignored:no_topic']);
  });

  it('weights an id 1.0, a name 0.6 and a phrase 0.3, and needs a sum of 1.0', async () => {
    scoped();
    interestImpl = () =>
      Promise.resolve([
        // A name and a phrase: 0.9, not a candidate.
        profile(BEA, [
          { text: 'canopy', kind: 'name' },
          { text: 'is red on main', kind: 'phrase' },
        ]),
        // Two names: 1.2.
        profile(DEE, [
          { text: 'canopy', kind: 'name' },
          { text: 'main', kind: 'name' },
        ]),
        // A phrase shorter than four characters never counts, and a name
        // repeated in the post counts once: 0.6.
        profile(EVE, [
          { text: 'red', kind: 'phrase' },
          { text: 'again', kind: 'name' },
        ]),
        // The pull request as a link counts as its number: 1.0.
        profile(FAY, [{ text: PULL_REQUEST, kind: 'id' }]),
      ]);
    await send(
      slackRequest(
        post({
          text: 'canopy is red on main, again and again: <https://github.com/o/r/pull/12544|link>',
        }),
      ),
    );
    expect(events.rows[0]).toMatchObject({
      ownerCandidates: [DEE, FAY],
      ownerCandidateWeights: [1.2, 1],
      owner: { userId: DEE, teamId: TEAM_A },
    });
  });

  it('ranks a post matching five people by match sum, and a fresh member list narrows them', async () => {
    scoped();
    const idOnly = (person: string): SlackInterestProfileForMatch =>
      profile(person, [{ text: PULL_REQUEST, kind: 'id' }]);
    interestImpl = () =>
      Promise.resolve([
        idOnly(BEA),
        profile(AARON, [
          { text: PULL_REQUEST, kind: 'id' },
          { text: 'main', kind: 'name' },
        ]),
        idOnly(DEE),
        idOnly(EVE),
        idOnly(FAY),
      ]);
    memberReadImpl = () =>
      Promise.resolve({
        kind: 'fresh',
        members: new Set([AARON, DEE, EVE, FAY]),
      });
    await send(slackRequest(post()));
    expect(memberReads).toHaveLength(1);
    expect(memberReads[0]?.ref).toEqual({
      teamId: TEAM_A,
      appId: APP,
      channelId: CHANNEL,
    });
    expect(memberReads[0]?.userIds[0]).toBe(AARON);
    expect([...(memberReads[0]?.userIds ?? [])].sort()).toEqual(
      [AARON, BEA, DEE, EVE, FAY].sort(),
    );
    // Highest sum first; equal sums in an order that differs per post, so
    // the same people don't carry every tie. Bea isn't a member.
    expect(events.rows[0]).toMatchObject({
      ownerCandidateWeights: [1.6, 1, 1, 1],
    });
    expect(events.rows[0]?.ownerCandidates?.[0]).toBe(AARON);
    expect([...(events.rows[0]?.ownerCandidates ?? [])].sort()).toEqual(
      [AARON, DEE, EVE, FAY].sort(),
    );
    // The same post orders its ties the same way on a retry.
    const first = events.rows[0]?.ownerCandidates;
    events = memoryEventStore();
    await send(slackRequest(post()));
    expect(events.rows[0]?.ownerCandidates).toEqual(first);
    expect(matchedLogs()[0]).toEqual(
      expect.objectContaining({ profiles: 5, matched: 5, candidates: 4 }),
    );
  });

  it('narrows to members before keeping the best 10, so non-members ranked above never crowd out a member', async () => {
    scoped();
    const others = Array.from(
      { length: 10 },
      (_, index) => `U0OTHER${String(index).padStart(3, '0')}`,
    );
    interestImpl = () =>
      Promise.resolve([
        ...others.map((person) =>
          profile(person, [
            { text: PULL_REQUEST, kind: 'id' },
            { text: 'main', kind: 'name' },
          ]),
        ),
        profile(AARON, [{ text: PULL_REQUEST, kind: 'id' }]),
      ]);
    memberReadImpl = () =>
      Promise.resolve({ kind: 'fresh', members: new Set([AARON]) });
    await send(slackRequest(post()));
    expect(memberReads[0]?.userIds).toHaveLength(11);
    expect(events.rows[0]).toMatchObject({
      ownerCandidates: [AARON],
      ownerCandidateWeights: [1],
    });
  });

  it('a stale member list keeps every candidate for the dispatch worker; nobody a member records nothing', async () => {
    scoped();
    interestImpl = () => Promise.resolve([AARON_PROFILE]);
    await send(slackRequest(post()));
    expect(events.rows[0]?.ownerCandidates).toEqual([AARON]);
    memberReadImpl = () =>
      Promise.resolve({ kind: 'fresh', members: new Set([BEA]) });
    await send(slackRequest(post({}, { event_id: 'Ev0PV52K43' })));
    expect(events.rows).toHaveLength(1);
    expect(outcomes()).toEqual(['published', 'ignored:no_topic']);
  });

  it('never reaches the prefilter in a Slack Connect channel, for an install without the membership scopes, or for a thread reply', async () => {
    interestImpl = () => Promise.resolve([AARON_PROFILE]);
    // Before the reinstall: nothing changes.
    await send(slackRequest(post()));
    scoped();
    await send(slackRequest(post({}, { is_ext_shared_channel: true })));
    await send(slackRequest(post({}, { is_ext_shared_channel: undefined })));
    expect(interestReads).toEqual([]);
    // A thread reply follows the thread rules instead.
    routeImpl = () => Promise.resolve({ kind: 'none' });
    await send(
      slackRequest(
        post({
          ts: '1763900100.000300',
          thread_ts: ROOT_TS,
          event_ts: '1763900100.000300',
        }),
      ),
    );
    expect(interestReads).toEqual([]);
    expect(routeReads).toHaveLength(1);
    expect(events.rows).toEqual([]);
  });

  it("a post that mentions the bot stays the sender's own, and one that tags someone takes the tagged path", async () => {
    scoped();
    interestImpl = () => Promise.resolve([AARON_PROFILE]);
    await send(slackRequest(post({ text: `<@${BOT_USER}> ${QUESTION}` })));
    linkedImpl = () => Promise.resolve([]);
    await send(slackRequest(post({ text: `<@${BEA}> ${QUESTION}` })));
    expect(interestReads).toEqual([]);
    expect(events.rows).toEqual([]);
    expect(outcomes()).toEqual([
      'ignored:mentions_bot',
      'ignored:mentions_other',
    ]);
  });

  it('a failed profile read drops the post with 200, logging no detail', async () => {
    scoped();
    interestImpl = () => Promise.reject(new Error(RAW_ERROR));
    expect((await send(slackRequest(post()))).status).toBe(200);
    expect(events.rows).toEqual([]);
    expect(outcomes()).toEqual(['ignored:no_topic']);
  });
});

describe('forwarding to staging (CAN-7905)', () => {
  interface ForwardCall {
    readonly url: string;
    readonly init: RequestInit;
    readonly body: Uint8Array | null;
    readonly headers: Headers;
  }

  let forwardCalls: ForwardCall[];
  let stagingImpl: (call: ForwardCall) => Promise<Response>;
  let fwd: SlackEventForwarder;

  const stagingResponse = (status: number): Promise<Response> =>
    Promise.resolve(
      new Response(STAGING_BODY, {
        status,
        headers: { 'x-staging-sentinel': 'staging', 'set-cookie': 'a=b' },
      }),
    );

  const urlOf = (input: string | URL | Request): string =>
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  const bytesOf = (call: ForwardCall): Buffer =>
    Buffer.from(call.body ?? new Uint8Array(0));

  const fakeFetch: typeof fetch = (input, init = {}) => {
    const call: ForwardCall = {
      url: urlOf(input),
      init,
      body: init.body instanceof Uint8Array ? init.body : null,
      headers: new Headers(init.headers),
    };
    forwardCalls.push(call);
    return stagingImpl(call);
  };

  const makeForwarder = (
    options: { timeoutMs?: number; fetch?: typeof fetch } = {},
  ): SlackEventForwarder =>
    createSlackEventForwarder({
      fetch: fakeFetch,
      now: () => clock,
      ...options,
    });

  const listed = (): Partial<SlackEventDeps> => ({
    forwardedTeamIds: () => new Set([TEAM_FWD]),
    forwardConfig: () => ({ teamIds: new Set([TEAM_FWD]), url: FORWARD_URL }),
    forwarder: fwd,
  });

  const sendListed = (
    request: Request,
    overrides: Partial<SlackEventDeps> = {},
  ): Promise<Response> => send(request, { ...listed(), ...overrides });

  const fwdMention = (
    overrides: Record<string, unknown> = {},
    envelopeOverrides: Record<string, unknown> = {},
  ): Record<string, unknown> =>
    mention(overrides, { team_id: TEAM_FWD, ...envelopeOverrides });

  const metaField = (meta: unknown, key: string): unknown =>
    typeof meta === 'object' && meta !== null
      ? Reflect.get(meta, key)
      : undefined;

  const handledLines = (): { level: string; meta: unknown }[] =>
    logs.filter(
      (line) =>
        line.message === 'Slack event handled' ||
        line.message === 'Slack event rejected',
    );
  const lastHandled = (): { level: string; meta: unknown } => {
    const lines = handledLines();
    return lines[lines.length - 1];
  };
  const lastOutcome = (): unknown => metaField(lastHandled().meta, 'outcome');

  function signBytes(bytes: Uint8Array, timestamp: number): string {
    return `v0=${createHmac('sha256', SIGNING_SECRET)
      .update(`v0:${timestamp}:`)
      .update(bytes)
      .digest('hex')}`;
  }

  /** A request over exact bytes, with only the headers given. */
  function rawRequest(
    bytes: Uint8Array<ArrayBuffer>,
    headers: Record<string, string>,
  ): Request {
    return new Request('https://example.test/api/v1/slack/events', {
      method: 'POST',
      headers,
      body: bytes,
    });
  }

  beforeEach(() => {
    forwardCalls = [];
    stagingImpl = () => stagingResponse(200);
    fwd = makeForwarder();
    installs.rows.set(`${TEAM_FWD}/${APP}`, installRow());
  });

  describe('bytes and signature', () => {
    it('forwards the exact signed bytes, including non-ASCII text', async () => {
      const body = JSON.stringify(fwdMention({ text: 'héllo ✋ 日本 🚀' }));
      const request = slackRequest(null, { body });
      const signature = request.headers.get('x-slack-signature');
      const response = await sendListed(request);
      expect(response.status).toBe(200);
      expect(forwardCalls).toHaveLength(1);
      expect(bytesOf(forwardCalls[0])).toEqual(Buffer.from(body, 'utf8'));
      expect(forwardCalls[0].headers.get('x-slack-signature')).toBe(signature);
      expect(lastOutcome()).toBe('forwarded');
    });

    it('a leading BOM verifies only against a signature over the BOM bytes', async () => {
      const json = JSON.stringify(fwdMention());
      const bytes = new Uint8Array([
        0xef,
        0xbb,
        0xbf,
        ...Buffer.from(json, 'utf8'),
      ]);
      const timestamp = nowSeconds();
      const headers = (signature: string): Record<string, string> => ({
        'content-type': 'application/json',
        'x-slack-request-timestamp': String(timestamp),
        'x-slack-signature': signature,
      });

      const overText = await sendListed(
        rawRequest(bytes, headers(sign(json, timestamp))),
      );
      expect(overText.status).toBe(401);
      expect(forwardCalls).toHaveLength(0);

      const overBytes = await sendListed(
        rawRequest(bytes, headers(signBytes(bytes, timestamp))),
      );
      expect(overBytes.status).toBe(200);
      expect(bytesOf(forwardCalls[0])).toEqual(Buffer.from(bytes));
    });

    it('verifySlackSignature gives the same answer for a string and its UTF-8 bytes', () => {
      const timestamp = String(nowSeconds());
      for (const text of ['plain', 'héllo ✋ 日本', '']) {
        const good = sign(text, Number(timestamp));
        const bad = `v0=${'b'.repeat(64)}`;
        for (const signature of [good, bad]) {
          const asString = verifySlackSignature({
            secret: SIGNING_SECRET,
            timestamp,
            signature,
            rawBody: text,
          });
          const asBytes = verifySlackSignature({
            secret: SIGNING_SECRET,
            timestamp,
            signature,
            rawBody: new TextEncoder().encode(text),
          });
          expect(asBytes).toBe(asString);
          expect(asString).toBe(signature === good);
        }
      }
    });

    it('end to end: the receiver verifies the forwarded bytes and records the mention', async () => {
      // The receiver is staging: no forward list, the same signing secret.
      fwd = makeForwarder({
        fetch: (input, init) =>
          receiveSlackEvent(new Request(urlOf(input), init), deps()),
      });
      const response = await sendListed(
        slackRequest(fwdMention({ text: `<@${BOT_USER}> ${TEXT} ✋` })),
      );
      expect(response.status).toBe(200);
      expect(events.rows).toHaveLength(1);
      expect(events.rows[0].teamId).toBe(TEAM_FWD);
      const lines = handledLines();
      expect(lines.map((line) => metaField(line.meta, 'outcome'))).toEqual([
        'published',
        'forwarded',
      ]);
      expect(metaField(lines[0].meta, 'forwarded')).toBe(true);
      expect(metaField(lines[1].meta, 'forwarded')).toBeUndefined();
    });
  });

  it('nothing unverified is forwarded', async () => {
    const bad = await sendListed(
      slackRequest(fwdMention(), { signature: `v0=${'a'.repeat(64)}` }),
    );
    const stale = await sendListed(
      slackRequest(fwdMention(), { timestamp: nowSeconds() - 301 }),
    );
    const oversized = await sendListed(
      slackRequest(fwdMention({ text: 'x'.repeat(300 * 1024) })),
    );
    expect([bad.status, stale.status, oversized.status]).toEqual([
      401, 401, 413,
    ]);
    expect(forwardCalls).toHaveLength(0);
  });

  describe('routing', () => {
    it('a forwarded event stores, reads and publishes nothing, with the flag off and an install present', async () => {
      flagImpl = () => Promise.resolve(false);
      for (const payload of [
        fwdMention(),
        envelope({ type: 'app_uninstalled' }, { team_id: TEAM_FWD }),
        envelope(
          { type: 'tokens_revoked', tokens: { bot: [BOT_USER] } },
          { team_id: TEAM_FWD },
        ),
      ]) {
        const response = await sendListed(slackRequest(payload));
        expect(response.status).toBe(200);
      }
      expect(forwardCalls).toHaveLength(3);
      expect(installReads).toBe(0);
      expect(flagReads).toBe(0);
      expect(events.rows).toHaveLength(0);
      expect(jobs).toHaveLength(0);
      expect(installs.rows.get(`${TEAM_FWD}/${APP}`)?.disabledAt).toBeNull();
    });

    it('app_rate_limited for the team is forwarded', async () => {
      const response = await sendListed(
        slackRequest({
          token: VERIFICATION_TOKEN,
          type: 'app_rate_limited',
          team_id: TEAM_FWD,
          minute_rate_limited: 1763900000,
          api_app_id: APP,
        }),
      );
      expect(response.status).toBe(200);
      expect(forwardCalls).toHaveLength(1);
      expect(metaField(lastHandled().meta, 'eventType')).toBeUndefined();
      expect(metaField(lastHandled().meta, 'appId')).toBe(APP);
    });

    it('url_verification is answered here, not forwarded', async () => {
      const response = await sendListed(
        slackRequest({
          token: VERIFICATION_TOKEN,
          type: 'url_verification',
          challenge: CHALLENGE,
          team_id: TEAM_FWD,
        }),
      );
      expect(await response.json()).toEqual({ challenge: CHALLENGE });
      expect(forwardCalls).toHaveLength(0);
    });

    it('other teams are handled as before and never forwarded', async () => {
      const response = await sendListed(slackRequest(mention()));
      expect(response.status).toBe(200);
      expect(events.rows).toHaveLength(1);
      expect(jobs).toHaveLength(1);
      expect(forwardCalls).toHaveLength(0);
    });

    it.each([
      ['missing', undefined],
      ['non-string', 42],
      ['malformed', 'not-a-team'],
    ])('a %s team_id is not forwarded', async (_label, teamId) => {
      const payload = mention();
      if (teamId === undefined) delete payload.team_id;
      else payload.team_id = teamId;
      const response = await sendListed(slackRequest(payload), {
        forwardedTeamIds: () => new Set([TEAM_FWD, 'not-a-team']),
      });
      expect(response.status).toBe(200);
      expect(forwardCalls).toHaveLength(0);
      expect(lastOutcome()).toBe('ignored:malformed');
    });

    it('a listed team ends at forward_off while forwarding is off, handled nowhere', async () => {
      const response = await sendListed(slackRequest(fwdMention()), {
        forwardConfig: () => null,
      });
      expect(response.status).toBe(200);
      expect(lastOutcome()).toBe('ignored:forward_off');
      expect(lastHandled().level).toBe('warn');
      expect(forwardCalls).toHaveLength(0);
      expect(installReads).toBe(0);
      expect(events.rows).toHaveLength(0);

      // The same from the environment: a list with an invalid URL.
      process.env.SLACK_EVENTS_FORWARD_TEAM_IDS = TEAM_FWD;
      process.env.SLACK_EVENTS_FORWARD_URL =
        'http://staging.example.test/agent/v1/slack/events';
      const fromEnv = await send(slackRequest(fwdMention()), {
        forwardedTeamIds: () => readSlackForwardedTeamIds(),
        forwardConfig: () => readSlackEventsForwardConfig(),
        forwarder: fwd,
      });
      expect(fromEnv.status).toBe(200);
      expect(lastOutcome()).toBe('ignored:forward_off');
      expect(installReads).toBe(0);
      expect(forwardCalls).toHaveLength(0);
    });

    it.each(['1', '0', '', 'anything'])(
      'the loop guard fires for marker value %p and forwards nothing',
      async (value) => {
        const response = await sendListed(
          slackRequest(fwdMention(), {
            headers: { 'x-canopy-slack-forwarded': value },
          }),
        );
        expect(response.status).toBe(200);
        expect(lastOutcome()).toBe('ignored:forward_loop');
        expect(lastHandled().level).toBe('warn');
        expect(forwardCalls).toHaveLength(0);
        expect(events.rows).toHaveLength(0);
        expect(installReads).toBe(0);
      },
    );
  });

  describe('request shape', () => {
    it('sends only the allowed headers, as a POST with no redirects or caching', async () => {
      await sendListed(
        slackRequest(fwdMention(), {
          headers: {
            cookie: 'session=sentinel',
            authorization: 'Bearer sentinel',
            'x-forwarded-for': '203.0.113.9',
            'user-agent': 'Slackbot 1.0',
          },
        }),
      );
      const call = forwardCalls[0];
      expect(call.url).toBe(FORWARD_URL);
      expect(call.init.method).toBe('POST');
      expect(call.init.redirect).toBe('error');
      expect(call.init.cache).toBe('no-store');
      expect(call.init.signal).toBeInstanceOf(AbortSignal);
      expect([...call.headers.keys()].sort()).toEqual([
        'content-type',
        'x-canopy-slack-forwarded',
        'x-slack-request-timestamp',
        'x-slack-signature',
      ]);
      expect(call.headers.get('x-canopy-slack-forwarded')).toBe('1');
      expect(call.headers.get('content-type')).toBe('application/json');
    });

    it('sends valid retry headers, drops malformed ones, and defaults content-type', async () => {
      const bytes = new Uint8Array(Buffer.from(JSON.stringify(fwdMention())));
      const timestamp = nowSeconds();
      const base = {
        'x-slack-request-timestamp': String(timestamp),
        'x-slack-signature': signBytes(bytes, timestamp),
      };
      await sendListed(
        rawRequest(bytes, {
          ...base,
          'x-slack-retry-num': '2',
          'x-slack-retry-reason': 'http_timeout',
        }),
      );
      await sendListed(
        rawRequest(bytes, {
          ...base,
          'x-slack-retry-num': '123',
          'x-slack-retry-reason': 'Bad Reason!',
        }),
      );
      const [valid, malformed] = forwardCalls;
      expect(valid.headers.get('x-slack-retry-num')).toBe('2');
      expect(valid.headers.get('x-slack-retry-reason')).toBe('http_timeout');
      expect(valid.headers.get('content-type')).toBe('application/json');
      expect(malformed.headers.has('x-slack-retry-num')).toBe(false);
      expect(malformed.headers.has('x-slack-retry-reason')).toBe(false);
    });
  });

  describe('results', () => {
    it.each([
      [200, 200, 'forwarded'],
      [202, 200, 'forwarded'],
      [401, 401, 'forward_failed:401'],
      [500, 500, 'forward_failed:500'],
      [302, 503, 'forward_failed:unreachable'],
    ])(
      'staging %i answers %i (%s) with no staging body or headers',
      async (stagingStatus, status, outcome) => {
        stagingImpl = () => stagingResponse(stagingStatus);
        const response = await sendListed(slackRequest(fwdMention()));
        expect(response.status).toBe(status);
        expect(await response.text()).toBe('');
        expect(response.headers.has('x-staging-sentinel')).toBe(false);
        expect(response.headers.has('set-cookie')).toBe(false);
        expect(lastOutcome()).toBe(outcome);
        expect(metaField(lastHandled().meta, 'forwardStatus')).toBe(
          stagingStatus,
        );
        expect(lastHandled().level).toBe(status === 200 ? 'info' : 'warn');
      },
    );

    it('unreachable, a redirect, or a synchronous throw answers 503', async () => {
      stagingImpl = () => Promise.reject(new TypeError('fetch failed'));
      expect((await sendListed(slackRequest(fwdMention()))).status).toBe(503);
      expect(lastOutcome()).toBe('forward_failed:unreachable');

      fwd = makeForwarder({
        fetch: () => {
          throw new TypeError('sentinel synchronous failure');
        },
      });
      expect((await sendListed(slackRequest(fwdMention()))).status).toBe(503);
      expect(lastOutcome()).toBe('forward_failed:unreachable');
      expect(metaField(lastHandled().meta, 'forwardStatus')).toBeUndefined();
    });

    it('a timeout answers 503', async () => {
      fwd = makeForwarder({
        timeoutMs: 5,
        fetch: (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal;
            if (!signal) return;
            signal.addEventListener('abort', () => {
              reject(signal.reason);
            });
          }),
      });
      const response = await sendListed(slackRequest(fwdMention()));
      expect(response.status).toBe(503);
      expect(lastOutcome()).toBe('forward_failed:timeout');
    });
  });

  describe('breaker', () => {
    const breakerLogs = (): string[] =>
      logs
        .map((line) => line.message)
        .filter((message) => message.startsWith('Slack event forward breaker'));

    it('opens after 10 minutes of failures, keeps forwarding, and closes on a success', async () => {
      stagingImpl = () => stagingResponse(503);
      const statuses: number[] = [];
      const step = async (eventId: string): Promise<void> => {
        const response = await sendListed(
          slackRequest(fwdMention({}, { event_id: eventId })),
        );
        statuses.push(response.status);
      };

      await step('Ev0BRK0001');
      advance(SLACK_EVENT_FORWARD_BREAKER_MS - 1);
      await step('Ev0BRK0002');
      expect(statuses).toEqual([503, 503]);
      expect(breakerLogs()).toEqual([]);

      advance(1);
      await step('Ev0BRK0003');
      expect(statuses[2]).toBe(200);
      expect(lastOutcome()).toBe('forward_dropped');
      expect(metaField(lastHandled().meta, 'forwardCause')).toBe(503);
      expect(breakerLogs()).toEqual(['Slack event forward breaker opened']);

      advance(60_000);
      await step('Ev0BRK0004');
      expect(statuses[3]).toBe(200);
      expect(forwardCalls).toHaveLength(4);
      expect(breakerLogs()).toHaveLength(1);

      stagingImpl = () => stagingResponse(200);
      await step('Ev0BRK0005');
      expect(lastOutcome()).toBe('forwarded');
      expect(breakerLogs()).toEqual([
        'Slack event forward breaker opened',
        'Slack event forward breaker closed',
      ]);

      stagingImpl = () => stagingResponse(503);
      await step('Ev0BRK0006');
      expect(statuses[5]).toBe(503);
      expect(breakerLogs()).toHaveLength(2);
    });

    it('a success between two failures resets the window', async () => {
      stagingImpl = () => stagingResponse(503);
      await sendListed(slackRequest(fwdMention()));
      advance(60_000);
      stagingImpl = () => stagingResponse(200);
      await sendListed(slackRequest(fwdMention()));
      advance(10 * 60_000);
      stagingImpl = () => stagingResponse(503);
      const response = await sendListed(slackRequest(fwdMention()));
      expect(response.status).toBe(503);
      expect(lastOutcome()).toBe('forward_failed:503');
    });

    it('a 4xx from staging counts as a failure', async () => {
      stagingImpl = () => stagingResponse(401);
      expect((await sendListed(slackRequest(fwdMention()))).status).toBe(401);
      advance(SLACK_EVENT_FORWARD_BREAKER_MS);
      const response = await sendListed(slackRequest(fwdMention()));
      expect(response.status).toBe(200);
      expect(lastOutcome()).toBe('forward_dropped');
      expect(metaField(lastHandled().meta, 'forwardCause')).toBe(401);
      expect(metaField(lastHandled().meta, 'forwardStatus')).toBe(401);
    });

    it('the loop guard and forwarding off never touch the breaker', async () => {
      stagingImpl = () => stagingResponse(503);
      await sendListed(slackRequest(fwdMention()));
      advance(SLACK_EVENT_FORWARD_BREAKER_MS);
      await sendListed(
        slackRequest(fwdMention(), {
          headers: { 'x-canopy-slack-forwarded': '1' },
        }),
      );
      await sendListed(slackRequest(fwdMention()), {
        forwardConfig: () => null,
      });
      expect(forwardCalls).toHaveLength(1);
      expect(breakerLogs()).toEqual([]);
    });
  });

  describe('config parsing', () => {
    const envWith = (
      teamIds: string | undefined,
      url: string | undefined,
    ): Record<string, string | undefined> => ({
      SLACK_EVENTS_FORWARD_TEAM_IDS: teamIds,
      SLACK_EVENTS_FORWARD_URL: url,
    });
    const configWarnings = (): { message: string; meta: unknown }[] =>
      logs.filter(
        (line) =>
          line.level === 'warn' &&
          line.message.startsWith('SLACK_EVENTS_FORWARD_'),
      );

    it.each([
      ['http', 'http://a.example.test/agent/v1/slack/events'],
      ['query', 'https://b.example.test/agent/v1/slack/events?x=1'],
      ['empty query', 'https://b2.example.test/agent/v1/slack/events?'],
      ['user info', 'https://u:p@c.example.test/agent/v1/slack/events'],
      ['wrong path', 'https://d.example.test/agent/v1/slack/other'],
      ['fragment', 'https://e.example.test/agent/v1/slack/events#x'],
      ['trailing slash', 'https://f.example.test/agent/v1/slack/events/'],
      ['not a URL', 'not a url g'],
    ])('rejects a forward URL with %s', (_label, url) => {
      expect(readSlackEventsForwardConfig(envWith(TEAM_FWD, url))).toBeNull();
    });

    it('accepts both events paths and normalizes to origin and path', () => {
      for (const path of ['/api/v1/slack/events', '/agent/v1/slack/events']) {
        const config = readSlackEventsForwardConfig(
          envWith(TEAM_FWD, ` https://H.example.test:443${path} `),
        );
        expect(config?.url).toBe(`https://h.example.test${path}`);
        expect([...(config?.teamIds ?? [])]).toEqual([TEAM_FWD]);
      }
      expect(readSlackEventsForwardConfig(envWith(TEAM_FWD, ''))).toBeNull();
      expect(
        readSlackEventsForwardConfig(envWith(TEAM_FWD, undefined)),
      ).toBeNull();
      expect(configWarnings()).toHaveLength(0);
    });

    it('trims entries, drops empty ones and skips invalid ones', () => {
      expect([
        ...readSlackForwardedTeamIds(
          envWith(
            ' T0TESTTRM1 ,, T0TESTTRM2,U0TESTUSR1,t0lower01,bad entry!',
            undefined,
          ),
        ),
      ]).toEqual(['T0TESTTRM1', 'T0TESTTRM2']);
      expect(
        readSlackEventsForwardConfig(envWith('U0ONLYUSR1, ,', FORWARD_URL)),
      ).toBeNull();
      expect(
        readSlackForwardedTeamIds(envWith(undefined, undefined)).size,
      ).toBe(0);
    });

    it('an invalid entry is skipped and the valid one still forwards', async () => {
      process.env.SLACK_EVENTS_FORWARD_TEAM_IDS = `${TEAM_FWD},bad-entry-zz`;
      process.env.SLACK_EVENTS_FORWARD_URL = FORWARD_URL;
      const response = await send(slackRequest(fwdMention()), {
        forwardedTeamIds: () => readSlackForwardedTeamIds(),
        forwardConfig: () => readSlackEventsForwardConfig(),
        forwarder: fwd,
      });
      expect(response.status).toBe(200);
      expect(lastOutcome()).toBe('forwarded');
      expect(forwardCalls[0].url).toBe(FORWARD_URL);
    });

    it('warns once per bad value, again for a changed value, without printing it', () => {
      const badList = 'T0TESTWRN1,sentinel-bad-entry-1';
      const changedList = 'T0TESTWRN1,sentinel-bad-entry-2';
      const badUrl = `http://${FORWARD_HOST}/sentinel-warn-path`;
      for (let i = 0; i < 3; i += 1) {
        readSlackEventsForwardConfig(envWith(badList, badUrl));
      }
      expect(configWarnings()).toHaveLength(2);
      readSlackForwardedTeamIds(envWith(changedList, undefined));
      expect(configWarnings()).toHaveLength(3);
      const recorded = inspect(configWarnings(), { depth: 8 });
      expect(recorded).not.toContain('sentinel-bad-entry');
      expect(recorded).not.toContain('T0TESTWRN1');
      expect(recorded).not.toContain('sentinel-warn-path');
      expect(metaField(configWarnings()[0].meta, 'skipped')).toBe(1);
    });
  });

  it('staging logs forwarded: true and handles a marked request normally', async () => {
    const response = await send(
      slackRequest(mention(), {
        headers: { 'x-canopy-slack-forwarded': '1' },
      }),
    );
    expect(response.status).toBe(200);
    expect(events.rows).toHaveLength(1);
    expect(jobs).toHaveLength(1);
    expect(metaField(lastHandled().meta, 'forwarded')).toBe(true);
    expect(forwardCalls).toHaveLength(0);
  });
});
