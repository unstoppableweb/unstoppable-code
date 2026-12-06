/**
 * Golden: Slack's move to the shared channel tables (CAN-9008).
 *
 * Pins: the table switch reads the old `slack_*` tables unless
 * `canopy-web-slack-channel-tables` says otherwise, and a slow, failed or
 * unconfigured flag read answers the old tables; every Slack write runs in
 * one transaction that first takes the row's advisory lock, writes the
 * authority's table and then mirrors the row into the other set, in both
 * directions; keyed stores read the mode per call; Slack's keys encode
 * reversibly onto the channel columns and nothing else decodes as Slack's;
 * the channel sweeper never sweeps Slack's rows (Slack's own sweeper does,
 * mirrored); the backfill walks its steps in order in bounded batches,
 * reports a resumable cursor, starts only the first step after `afterId`
 * and stops removing orphans when a batch comes back short; and the
 * operator command runs only a verification without `--apply`, refuses
 * unknown flags, answers 2 when the sets differ, and prints counts and
 * numeric ids only.
 *
 * What it does not prove: the SQL against Postgres (the generated client is
 * mocked here). It was run against an isolated Postgres in scratch runs:
 * every store operation in both modes, a flip mid-conversation, and the
 * backfill racing live writes; see the PR.
 */

import { inspect } from 'node:util';
import type { Prisma } from '../../../../../generated/client';

const mockVariation = jest.fn<Promise<boolean>, [string, unknown]>();
/** LaunchDarkly's evaluation reason; `ERROR:…` when it couldn't evaluate. */
const mockReason = { value: 'FALLTHROUGH' };
jest.mock('@/lib/feature-flags/server', () => ({
  serverOnlyVariation: (key: string, context: unknown) =>
    mockVariation(key, context),
  serverOnlyVariationDetail: async (key: string, context: unknown) => {
    const value = await mockVariation(key, context);
    const reason = mockReason.value;
    return {
      value,
      failed:
        reason === 'client_unavailable' ||
        reason.startsWith('ERROR') ||
        reason.startsWith('threw:'),
    };
  },
}));

interface Recorded {
  readonly kind: string;
  readonly detail: string;
}
const mockCalls: Recorded[] = [];
/** How many of the next transactions Postgres aborts as deadlocked. */
const mockDeadlocks = { left: 0 };

function sqlText(query: unknown): string {
  if (
    typeof query === 'object' &&
    query !== null &&
    'strings' in query &&
    Array.isArray(query.strings)
  ) {
    return query.strings.join('?').replace(/\s+/g, ' ').trim();
  }
  return String(query);
}

function mockModel(name: string) {
  const record =
    (op: string, result: unknown) =>
    async (args: unknown): Promise<unknown> => {
      mockCalls.push({ kind: `${name}.${op}`, detail: inspect(args) });
      return result;
    };
  return {
    updateMany: record('updateMany', { count: 1 }),
    deleteMany: record('deleteMany', { count: 1 }),
    createMany: record('createMany', { count: 1 }),
    count: record('count', 1),
  };
}

const mockTx = {
  $executeRaw: async (query: unknown): Promise<number> => {
    mockCalls.push({ kind: 'sql', detail: sqlText(query) });
    return 1;
  },
  $queryRaw: async (query: unknown): Promise<unknown[]> => {
    mockCalls.push({ kind: 'query', detail: sqlText(query) });
    return [];
  },
  slackEvent: mockModel('slackEvent'),
  channelEvent: mockModel('channelEvent'),
  channelSetupNotice: mockModel('channelSetupNotice'),
};

jest.mock('@/lib/prisma', () => ({
  prisma: {
    ...mockTx,
    $transaction: async (fn: (tx: typeof mockTx) => Promise<unknown>) => {
      mockCalls.push({ kind: 'begin', detail: '' });
      if (mockDeadlocks.left > 0) {
        mockDeadlocks.left -= 1;
        mockCalls.push({ kind: 'rollback', detail: '' });
        throw Object.assign(new Error('deadlock detected'), { code: 'P2034' });
      }
      const result = await fn(mockTx);
      mockCalls.push({ kind: 'commit', detail: '' });
      return result;
    },
  },
}));

import {
  backfillSlackChannelTables,
  type SlackBackfillDb,
  type SlackBackfillTx,
  type SlackBackfillProgress,
} from '../backfill';
import { runSlackChannelTablesCli } from '../cli';
import {
  channelEventTypeOfSlack,
  slackChannelEventKey,
  slackEventKeyOf,
  slackEventTypeOfChannel,
  slackLinkIdentity,
  slackLinkIdentityParts,
  slackRealm,
  slackRealmParts,
} from '../keys';
import { readSlackTableMode, resetSlackTableModeForTests } from '../mode';
import { MODE_SLACK_EVENT_STORE } from '../stores';
import { PRISMA_CHANNEL_EVENT_STORE } from '@/lib/messaging-channels/stores/prisma-channel-stores';

// Made-up fixtures; never real Slack ids.
const KEY = {
  teamId: 'T0TESTAAAA',
  appId: 'A0TESTAPP1',
  eventId: 'Ev0TEST001',
};

beforeEach(() => {
  mockCalls.length = 0;
  mockDeadlocks.left = 0;
  mockVariation.mockReset();
  mockReason.value = 'FALLTHROUGH';
  resetSlackTableModeForTests();
});

describe('the table switch', () => {
  it('names the old tables by default and on a failure before any answer', async () => {
    mockVariation.mockResolvedValue(true);
    mockReason.value = 'ERROR:CLIENT_NOT_READY';
    await expect(readSlackTableMode()).resolves.toBe('slack');
    mockReason.value = 'FALLTHROUGH';
    mockVariation.mockRejectedValue(new Error('ld down'));
    await expect(readSlackTableMode()).resolves.toBe('slack');
    mockVariation.mockImplementation(
      () => new Promise<boolean>((resolve) => setTimeout(resolve, 500, true)),
    );
    await expect(readSlackTableMode({ timeoutMs: 5 })).resolves.toBe('slack');
    mockVariation.mockResolvedValue(false);
    await expect(readSlackTableMode()).resolves.toBe('slack');
    mockVariation.mockResolvedValue(true);
    await expect(readSlackTableMode()).resolves.toBe('channel');
  });

  it('keeps the last answer through a slow or failed read, so a brownout never flaps', async () => {
    mockVariation.mockResolvedValue(true);
    await expect(readSlackTableMode()).resolves.toBe('channel');
    // LaunchDarkly unreachable: the SDK answers its fallback (false) with an
    // ERROR reason, which is not an answer.
    mockVariation.mockResolvedValue(false);
    for (const reason of [
      'ERROR:CLIENT_NOT_READY',
      'client_unavailable',
      'threw:boom',
    ]) {
      mockReason.value = reason;
      await expect(readSlackTableMode()).resolves.toBe('channel');
    }
    mockReason.value = 'FALLTHROUGH';
    await expect(readSlackTableMode()).resolves.toBe('slack');
    mockVariation.mockResolvedValue(true);
    await expect(readSlackTableMode()).resolves.toBe('channel');
    mockVariation.mockRejectedValue(new Error('ld down'));
    await expect(readSlackTableMode()).resolves.toBe('channel');
    mockVariation.mockImplementation(
      () => new Promise<boolean>((resolve) => setTimeout(resolve, 500, false)),
    );
    await expect(readSlackTableMode({ timeoutMs: 5 })).resolves.toBe('channel');
  });

  it('reads one service-wide flag, not a per-person or per-workspace one', async () => {
    mockVariation.mockResolvedValue(false);
    await readSlackTableMode();
    expect(mockVariation).toHaveBeenCalledWith(
      'canopy-web-slack-channel-tables',
      { kind: 'user', key: 'slack-channel-tables', anonymous: true },
    );
  });
});

describe('the dual-write', () => {
  function steps(): string[] {
    return mockCalls.map((call) =>
      call.kind === 'sql'
        ? call.detail.startsWith('SELECT pg_advisory_xact_lock')
          ? 'lock'
          : (/INSERT INTO "(\w+)"/.exec(call.detail)?.[1] ?? 'sql')
        : call.kind,
    );
  }

  it('writes the old tables and mirrors into the channel tables, in one locked transaction', async () => {
    mockVariation.mockResolvedValue(false);
    await MODE_SLACK_EVENT_STORE.markPublished(KEY, new Date(0));
    expect(steps()).toEqual([
      'begin',
      'lock',
      'slackEvent.updateMany',
      'channel_events',
      'commit',
    ]);
  });

  it('with the flag on, writes the channel tables and mirrors back into the old ones', async () => {
    mockVariation.mockResolvedValue(true);
    await MODE_SLACK_EVENT_STORE.markPublished(KEY, new Date(0));
    expect(steps()).toEqual([
      'begin',
      'lock',
      'channelEvent.updateMany',
      'slack_events',
      'commit',
    ]);
    const write = mockCalls.find(
      (call) => call.kind === 'channelEvent.updateMany',
    );
    expect(write?.detail).toContain("channel: 'slack'");
    expect(write?.detail).toContain(`realm: '${KEY.teamId}:${KEY.appId}'`);
  });

  it('runs a write Postgres aborted as deadlocked again, and gives up after five tries', async () => {
    mockVariation.mockResolvedValue(false);
    mockDeadlocks.left = 2;
    await MODE_SLACK_EVENT_STORE.markPublished(KEY, new Date(0));
    expect(steps()).toEqual([
      'begin',
      'rollback',
      'begin',
      'rollback',
      'begin',
      'lock',
      'slackEvent.updateMany',
      'channel_events',
      'commit',
    ]);
    mockCalls.length = 0;
    mockDeadlocks.left = 5;
    await expect(
      MODE_SLACK_EVENT_STORE.markPublished(KEY, new Date(0)),
    ).rejects.toThrow('deadlock detected');
    expect(mockCalls.filter((call) => call.kind === 'begin')).toHaveLength(5);
  });

  it('reads the mode per call for keyed stores', async () => {
    mockVariation.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await MODE_SLACK_EVENT_STORE.markPublished(KEY, new Date(0));
    await MODE_SLACK_EVENT_STORE.markPublished(KEY, new Date(0));
    const writes = mockCalls
      .map((call) => call.kind)
      .filter((kind) => kind.endsWith('.updateMany'));
    expect(writes).toEqual([
      'slackEvent.updateMany',
      'channelEvent.updateMany',
    ]);
  });

  it("keeps the channel sweeper off Slack's rows", async () => {
    await PRISMA_CHANNEL_EVENT_STORE.abandonStale(new Date(0), new Date(0), 5);
    await PRISMA_CHANNEL_EVENT_STORE.clearText(new Date(0), 5);
    await PRISMA_CHANNEL_EVENT_STORE.deleteExpired(new Date(0), 5);
    await PRISMA_CHANNEL_EVENT_STORE.pruneNotices(new Date(0), 5);
    const sweeps = mockCalls.filter((call) => call.kind !== 'sql');
    expect(sweeps).toHaveLength(4);
    for (const sweep of sweeps) {
      expect(sweep.detail).toContain("channel: { not: 'slack' }");
    }
  });
});

describe("Slack's keys on the channel tables", () => {
  it('encode reversibly, and nothing else decodes as Slack', () => {
    expect(slackRealm('T1', 'A1')).toBe('T1:A1');
    expect(slackRealmParts('T1:A1')).toEqual({ teamId: 'T1', appId: 'A1' });
    expect(slackRealmParts('bot-123')).toBeNull();
    expect(slackRealmParts('T1:A1:X')).toBeNull();
    expect(slackLinkIdentityParts(slackLinkIdentity('T2', 'U1'))).toEqual({
      userTeamId: 'T2',
      slackUserId: 'U1',
    });
    expect(slackLinkIdentityParts('U1')).toBeNull();
    const channelKey = slackChannelEventKey(KEY);
    expect(channelKey).toEqual({
      channel: 'slack',
      realm: 'T0TESTAAAA:A0TESTAPP1',
      eventKey: 'Ev0TEST001',
    });
    expect(slackEventKeyOf(channelKey)).toEqual(KEY);
    expect(slackEventKeyOf({ ...channelKey, channel: 'telegram' })).toBeNull();
  });

  it('store event types in the channel vocabulary', () => {
    for (const type of ['app_mention', 'message', 'direct_message']) {
      expect(slackEventTypeOfChannel(channelEventTypeOfSlack(type))).toBe(type);
    }
    expect(channelEventTypeOfSlack('app_mention')).toBe('mention');
    expect(channelEventTypeOfSlack('message')).toBe('follow_up');
  });
});

/** A database whose tables hold `ids` per source table, recording batches. */
function fakeBackfillDb(
  rows: { readonly [table: string]: number[] },
  wouldDelete = 0,
) {
  const batches: string[] = [];
  const locks: string[][] = [];
  let orphanRounds = 0;
  const db: SlackBackfillDb & { $disconnect(): Promise<void> } = {
    $queryRaw: async <T>(query: Prisma.Sql): Promise<T> => {
      const text = sqlText(query);
      const table = /FROM "(\w+)"/.exec(text)?.[1] ?? '';
      if (text.includes('AS "n"')) return [{ n: BigInt(wouldDelete) }] as T;
      if (text.includes('"user_id" FROM "slack_link_attempts"')) {
        return [{ user_id: 7 }, { user_id: 8 }, { user_id: 9 }] as T;
      }
      if (text.includes('count(a."id")')) {
        return [
          {
            slack_rows: BigInt(0),
            channel_rows: BigInt(0),
            missing_in_channel: BigInt(0),
            missing_in_slack: BigInt(0),
            differing: BigInt(0),
          },
        ] as T;
      }
      if (text.includes('ORDER BY coalesce')) return [] as T;
      const after = BigInt(String(query.values[0]));
      const limit = Number(query.values[query.values.length - 1]);
      const ids = (rows[table] ?? [])
        .filter((id) => BigInt(id) > after)
        .slice(0, limit)
        .map((id) => ({ id: BigInt(id) }));
      return ids as T;
    },
    $transaction: async <T>(
      fn: (tx: SlackBackfillTx) => Promise<T>,
    ): Promise<T> => {
      const statements: string[] = [];
      const taken: string[] = [];
      const result = await fn({
        // An event batch reads its keys (event `E<id>` of team T1, app A1),
        // then their lock values in order (here, the keys themselves).
        $queryRaw: async <R>(query: Prisma.Sql): Promise<R> => {
          const ids = query.values[0];
          if (sqlText(query).includes('hashtext(key)')) {
            const keys = Array.isArray(ids) ? ids.map(String) : [];
            return [...new Set(keys)].sort().map((h) => ({ h })) as R;
          }
          return (Array.isArray(ids) ? ids : []).map((id) => ({
            team: 'T1',
            app: 'A1',
            event: `E${String(id)}`,
          })) as R;
        },
        $executeRaw: async (query) => {
          const text = sqlText(query);
          if (text.startsWith('SELECT pg_advisory_xact_lock')) {
            taken.push(String(query.values[1]));
            return 0;
          }
          statements.push(text);
          if (text.startsWith('DELETE FROM "channel_events" WHERE "id" IN')) {
            orphanRounds += 1;
            return orphanRounds === 1 ? 2 : 1;
          }
          return 0;
        },
      });
      batches.push(
        statements
          .map((text) => /INSERT INTO "(\w+)"|DELETE FROM "(\w+)"/.exec(text))
          .map((match) => match?.[1] ?? `-${match?.[2] ?? ''}`)
          .join(','),
      );
      locks.push(taken);
      return result;
    },
    $disconnect: async () => {},
  };
  return { db, batches, locks };
}

describe('the backfill', () => {
  it('walks every step in order, in bounded batches, with a resumable cursor', async () => {
    const { db, batches, locks } = fakeBackfillDb({
      slack_account_links: [1, 2, 3],
      slack_events: [10, 11, 12, 13, 14],
      slack_mention_dispatches: [5],
      slack_setup_notices: [],
    });
    const progress: SlackBackfillProgress[] = [];
    const result = await backfillSlackChannelTables(db, {
      from: 'slack',
      maxDeletes: 100,
      batchSize: 2,
      onBatch: (step) => progress.push(step),
    });
    expect(result.copied).toEqual({
      links: 3,
      events: 5,
      dispatches: 1,
      notices: 0,
      attempts: 3,
      orphans: 3,
    });
    expect(
      progress.filter(
        (step) => step.step !== 'orphans' && step.step !== 'attempts',
      ),
    ).toEqual([
      { step: 'links', rows: 2, cursor: '2' },
      { step: 'links', rows: 1, cursor: '3' },
      { step: 'events', rows: 2, cursor: '11' },
      { step: 'events', rows: 2, cursor: '13' },
      { step: 'events', rows: 1, cursor: '14' },
      { step: 'dispatches', rows: 1, cursor: '5' },
    ]);
    // A dispatch batch copies its events, links, the row and its updates.
    expect(batches).toContain(
      'channel_events,channel_account_links,channel_dispatches,channel_dispatch_updates',
    );
    // An events or dispatch batch takes each event's lock first, in order;
    // a links batch takes none.
    expect(locks[0]).toEqual([]);
    expect(locks[2]).toEqual(['event:T1:A1:E10', 'event:T1:A1:E11']);
    expect(
      locks.every((taken) => taken.join() === [...taken].sort().join()),
    ).toBe(true);
    // Orphan removal stops once a round comes back short of a batch.
    expect(
      batches.filter((batch) => batch.startsWith('-channel_events')),
    ).toHaveLength(2);
  });

  it('refuses a deleting step that would delete more than allowed, before deleting', async () => {
    const { db, batches } = fakeBackfillDb({}, 5000);
    await expect(
      backfillSlackChannelTables(db, {
        from: 'channel',
        maxDeletes: 100,
        batchSize: 10,
        steps: ['orphans'],
      }),
    ).rejects.toMatchObject({
      name: 'SlackBackfillRefusal',
      step: 'orphans',
      wouldDelete: 5000,
    });
    expect(batches).toEqual([]);
    const small = fakeBackfillDb({}, 3);
    await expect(
      backfillSlackChannelTables(small.db, {
        from: 'slack',
        maxDeletes: 100,
        batchSize: 10,
        steps: ['attempts'],
      }),
    ).resolves.toBeDefined();
  });

  it('starts only the first step after the resume id', async () => {
    const { db } = fakeBackfillDb({
      slack_events: [10, 11, 12],
      slack_mention_dispatches: [1, 2],
    });
    const result = await backfillSlackChannelTables(db, {
      from: 'slack',
      maxDeletes: 100,
      batchSize: 10,
      steps: ['events', 'dispatches'],
      afterId: BigInt(11),
    });
    expect(result.copied.events).toBe(1);
    expect(result.copied.dispatches).toBe(2);
  });

  it('copies from the channel tables only rows marked as Slack', async () => {
    const seen: string[] = [];
    const { db } = fakeBackfillDb({ channel_events: [1] });
    const recording: SlackBackfillDb = {
      ...db,
      $queryRaw: async <T>(query: Prisma.Sql): Promise<T> => {
        seen.push(sqlText(query));
        return db.$queryRaw<T>(query);
      },
    };
    await backfillSlackChannelTables(recording, {
      from: 'channel',
      maxDeletes: 100,
      batchSize: 10,
      steps: ['events'],
    });
    expect(seen[0]).toContain('FROM "channel_events"');
    expect(seen[0]).toContain(`"channel" = 'slack'`);
  });
});

describe('the operator command', () => {
  function io() {
    const out: string[] = [];
    const err: string[] = [];
    const { db, batches } = fakeBackfillDb({ slack_events: [1, 2] });
    return {
      out,
      err,
      batches,
      io: {
        createDatabase: () => db,
        stdout: { write: (line: string) => out.push(line) },
        stderr: { write: (line: string) => err.push(line) },
      },
    };
  }

  it('only verifies without --apply', async () => {
    const run = io();
    await expect(
      runSlackChannelTablesCli('backfill', [], run.io),
    ).resolves.toBe(0);
    expect(run.batches).toEqual([]);
    expect(run.out.at(-1)).toBe('{"event":"verified","allMatch":true}\n');
  });

  it('refuses unknown flags and --apply on verify', async () => {
    const run = io();
    await expect(
      runSlackChannelTablesCli('backfill', ['--batch-size=0'], run.io),
    ).resolves.toBe(64);
    await expect(
      runSlackChannelTablesCli('verify', ['--apply'], run.io),
    ).resolves.toBe(64);
    await expect(
      runSlackChannelTablesCli('backfill', ['--flag=maybe'], run.io),
    ).resolves.toBe(64);
    // --apply needs the operator to say which tables the flag names.
    await expect(
      runSlackChannelTablesCli('backfill', ['--apply'], run.io),
    ).resolves.toBe(64);
    expect(run.batches).toEqual([]);
  });

  it('applies the backfill with --apply and prints counts and cursors only', async () => {
    const run = io();
    await expect(
      runSlackChannelTablesCli(
        'backfill',
        ['--apply', '--flag=off', '--steps=events', '--batch-size=1'],
        run.io,
      ),
    ).resolves.toBe(0);
    expect(run.out).toEqual([
      '{"event":"batch","step":"events","rows":1,"cursor":"1"}\n',
      '{"event":"batch","step":"events","rows":1,"cursor":"2"}\n',
      '{"event":"backfilled","from":"slack","copied":{"links":0,"events":2,"dispatches":0,"notices":0,"attempts":0,"orphans":0}}\n',
    ]);
  });

  it('copies from the channel tables when the operator says the flag is on', async () => {
    const run = io();
    await expect(
      runSlackChannelTablesCli(
        'backfill',
        ['--apply', '--flag=on', '--steps=events'],
        run.io,
      ),
    ).resolves.toBe(0);
    expect(run.out.at(-1)).toContain('"from":"channel"');
  });

  it('answers 3 and deletes nothing when a step would delete more than --max-deletes', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const { db, batches } = fakeBackfillDb({}, 101);
    await expect(
      runSlackChannelTablesCli('backfill', ['--apply', '--flag=on'], {
        createDatabase: () => db,
        stdout: { write: (line: string) => out.push(line) },
        stderr: { write: (line: string) => err.push(line) },
      }),
    ).resolves.toBe(3);
    expect(batches.some((batch) => batch.startsWith('-'))).toBe(false);
    expect(err).toEqual([
      '{"event":"refused","step":"attempts","wouldDelete":101,"maxDeletes":100}\n',
    ]);
  });

  it('answers 2 when a table differs', async () => {
    const run = io();
    const differing: SlackBackfillDb & { $disconnect(): Promise<void> } = {
      ...run.io.createDatabase(),
      $queryRaw: async <T>(query: Prisma.Sql): Promise<T> =>
        (sqlText(query).includes('count(a."id")')
          ? [
              {
                slack_rows: BigInt(2),
                channel_rows: BigInt(1),
                missing_in_channel: BigInt(1),
                missing_in_slack: BigInt(0),
                differing: BigInt(0),
              },
            ]
          : [
              {
                kind: 'missing_in_channel',
                slack_id: '2',
                channel_id: null,
                columns: [],
              },
            ]) as T,
    };
    await expect(
      runSlackChannelTablesCli('verify', ['--tables=events'], {
        ...run.io,
        createDatabase: () => differing,
      }),
    ).resolves.toBe(2);
    expect(JSON.parse(run.out[0] ?? '{}')).toEqual({
      event: 'table',
      matches: false,
      table: 'events',
      slackRows: 2,
      channelRows: 1,
      missingInChannel: 1,
      missingInSlack: 0,
      differing: 0,
      sample: [
        {
          kind: 'missing_in_channel',
          slackId: '2',
          channelId: null,
          columns: [],
        },
      ],
    });
  });
});
