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
import { readSlackEventsForwardConfig } from '@/lib/slack/config';
import { createSlackEventForwarder } from '@/lib/slack/event-forward';
import { receiveSlackEvent, type SlackEventDeps } from '@/lib/slack/events';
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
const REPLY_TS = '1763900100.000300';
const AARON = 'U0AARON001';
const BEA = 'U0BEA00001';
const START = new Date('2026-11-23T12:00:00.000Z');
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
    insert: (record: SlackEventRecord): Promise<'inserted' | 'duplicate'> => {
      if (store.failInsert) return Promise.reject(new Error(RAW_ERROR));
      if (rows.some((row) => keyOf(row) === keyOf(record))) {
        return Promise.resolve('duplicate');
      }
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
    abandonStale: async () => 0,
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
let reactionStops: SlackFollowUpReactionStop[];
let linkedReads: SlackTaggedPeople[];
let threadOpens: {
  thread: SlackThreadKey;
  messageTs: string;
  senderUserId: string;
}[];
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
        return Promise.resolve();
      },
      stopByReaction: (input) => {
        reactionStops.push(input);
        return Promise.resolve();
      },
      linkedPeople: (tagged) => {
        linkedReads.push(tagged);
        return Promise.resolve(tagged.userIds);
      },
      openThread: (thread, messageTs, senderUserId) => {
        threadOpens.push({ thread, messageTs, senderUserId });
        return Promise.resolve();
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

const channelMessage = (
  overrides: Record<string, unknown> = {},
  envelopeOverrides: Record<string, unknown> = {},
): Record<string, unknown> =>
  envelope(
    {
      type: 'message',
      channel_type: 'channel',
      user: SENDER,
      text: TEXT,
      ts: MESSAGE_TS,
      channel: CHANNEL,
      event_ts: MESSAGE_TS,
      ...overrides,
    },
    envelopeOverrides,
  );

const threadReply = (
  overrides: Record<string, unknown> = {},
  envelopeOverrides: Record<string, unknown> = {},
): Record<string, unknown> =>
  channelMessage(
    { ts: REPLY_TS, thread_ts: ROOT_TS, event_ts: REPLY_TS, ...overrides },
    envelopeOverrides,
  );

const handled = () =>
  logs
    .filter((line) => line.message === 'Slack event handled')
    .map((line) => ({
      level: line.level,
      outcome: (line.meta as { outcome?: unknown }).outcome,
    }));
const outcomes = (): unknown[] => handled().map((line) => line.outcome);
const nothingStored = (): void => {
  expect(events.rows).toEqual([]);
  expect(jobs).toEqual([]);
};
const expectNotLogged = (...sentinels: string[]): void => {
  const recorded = inspect(logs, { depth: 8 });
  for (const sentinel of sentinels) expect(recorded).not.toContain(sentinel);
};
const scoped = (): void => {
  installs.rows.set(`${TEAM_A}/${APP}`, scopedInstallRow());
};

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
  reactionStops = [];
  linkedReads = [];
  threadOpens = [];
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

  it('records the same event id under another team as its own row', async () => {
    await send(slackRequest(mention()));
    await send(slackRequest(mention({}, { team_id: TEAM_B })));
    expect(events.rows.map((row) => row.teamId)).toEqual([TEAM_A, TEAM_B]);
    expect(jobs).toHaveLength(2);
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
  const OTHER_USER = 'U0OTHERUS1';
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
  afterEach(() => expectNotLogged(CHANNEL, REPLY_TS, ROOT_TS, OTHER_USER));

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
  const OWNER = 'U0OWNER001';
  const OWNER_TEAM = 'T0OWNTEAM1';
  const OTHER_EVENT = 'Ev0PV52K29';
  afterEach(() =>
    expectNotLogged(OWNER, OWNER_TEAM, CHANNEL, REPLY_TS, ROOT_TS),
  );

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

    it('answers replies for 24 hours after the last post, and none later or once stopped', () => {
      const lastPost = at(0);
      const inside = at(24 * 60);
      const outside = at(24 * 60, 1);
      const ownThread = { ...none, own: { open: true, anchor: lastPost } };
      const stopped = { ...none, own: { open: false, anchor: lastPost } };
      const aaronsThread = {
        ...none,
        ambientOwner: aaron,
        ambientAnchor: lastPost,
      };
      const followUp = { kind: 'follow_up' };
      const ambient = { kind: 'ambient', owner: aaron };
      const ignored = { kind: 'none' };
      for (const [read, eventTime, route] of [
        [ownThread, inside, followUp],
        [ownThread, outside, ignored],
        [stopped, at(1), ignored],
        [aaronsThread, inside, ambient],
        [aaronsThread, outside, ignored],
      ] as const) {
        expect(slackThreadReplyRouteOf(read, { ...reply, eventTime })).toEqual(
          route,
        );
      }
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
  });
});

describe('tagged people (CAN-9802)', () => {
  const OTHER_EVENT = 'Ev0PV52K40';
  const post = (
    overrides: Record<string, unknown> = {},
    envelopeOverrides: Record<string, unknown> = {},
  ): Record<string, unknown> =>
    channelMessage(
      { text: `<@${AARON}> ${TEXT}`, ...overrides },
      envelopeOverrides,
    );

  afterEach(() => expectNotLogged(AARON, BEA, CHANNEL, MESSAGE_TS, REPLY_TS));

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
      threadTs: MESSAGE_TS,
    });
    expect(events.rows[0]?.textEnc).not.toContain(TEXT);
    expect(jobs.map((job) => job.eventType)).toEqual(['tagged']);
    expect(humanNotes).toEqual([]);
    expect(routeReads).toEqual([]);
    expect(outcomes()).toEqual(['published']);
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
    await send(
      slackRequest(member('member_left_channel', {}, { event_time: earlier })),
    );
    await send(slackRequest(member('member_left_channel', { user: 7 })));
    await send(
      slackRequest(
        member('member_left_channel', {}, { event_time: 'yesterday' }),
      ),
    );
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
  const OTHER_BOT = 'U0OTHERBOT';
  const dm = (
    overrides: Record<string, unknown> = {},
    envelopeOverrides: Record<string, unknown> = {},
  ): Record<string, unknown> =>
    channelMessage(
      { channel_type: 'im', channel: DM_CHANNEL, ...overrides },
      envelopeOverrides,
    );

  afterEach(() => expectNotLogged(DM_CHANNEL, MESSAGE_TS, REPLY_TS, ROOT_TS));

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
});

describe('topic posts (CAN-9803)', () => {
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
    channelMessage({ text: QUESTION, ...overrides }, envelopeOverrides);

  afterEach(() =>
    expectNotLogged(
      AARON,
      BEA,
      PULL_REQUEST,
      'canopy',
      'billing-service',
      CHANNEL,
      MESSAGE_TS,
    ),
  );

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
    await send(slackRequest(post()));
    scoped();
    await send(slackRequest(post({}, { is_ext_shared_channel: true })));
    await send(slackRequest(post({}, { is_ext_shared_channel: undefined })));
    expect(interestReads).toEqual([]);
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
});

describe('forwarding to staging (CAN-7905)', () => {
  interface ForwardCall {
    readonly url: string;
    readonly init: RequestInit;
    readonly body: Uint8Array | null;
    readonly headers: Headers;
  }

  let forwardCalls: ForwardCall[];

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
    return Promise.resolve(new Response(STAGING_BODY, { status: 200 }));
  };

  const listed = (): Partial<SlackEventDeps> => ({
    forwardedTeamIds: () => new Set([TEAM_FWD]),
    forwardConfig: () => ({ teamIds: new Set([TEAM_FWD]), url: FORWARD_URL }),
    forwarder: createSlackEventForwarder({
      fetch: fakeFetch,
      now: () => clock,
    }),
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
  const lastOutcome = (): unknown => outcomes().at(-1);

  beforeEach(() => {
    forwardCalls = [];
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

  describe('config parsing', () => {
    const envWith = (
      teamIds: string | undefined,
      url: string | undefined,
    ): Record<string, string | undefined> => ({
      SLACK_EVENTS_FORWARD_TEAM_IDS: teamIds,
      SLACK_EVENTS_FORWARD_URL: url,
    });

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
  });

  describe('routing', () => {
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

    it.each(['1'])(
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
  });
});
