// A cloud chat's turn-end side effects run on the server (CAN-6105): usage
// sync, the pending branch rename and the watcher wake, whether or not a
// browser reads the chat's stream. Drives the real claim, Core check and
// sweep over an in-memory `cloud_chats` marker, a Core session double and a
// ledger keyed as `syncChatUsage` keys its debits (`agentic-core:<id>`).

interface FakeChat {
  externalId: string;
  coreAgentSessionId: string;
  turnEffectsPendingAt: Date | null;
  /** Bits of the effects already settled for the pending send. */
  turnEffectsSettled: number;
  updatedAt: Date;
}

const mockState = {
  chats: [] as FakeChat[],
  /** Core's priced messages per session; a sync debits each once. */
  priced: new Map<string, string[]>(),
  /** The ledger: one row per usage request id. */
  ledger: new Set<string>(),
  /** Whether Core reports a turn in flight, per session. */
  live: new Map<string, boolean>(),
  /** A session as Core serves it, in place of the live flag's. */
  sessions: new Map<string, Record<string, unknown>>(),
  /** Runs inside the Core read, before it answers. */
  duringCoreRead: null as null | (() => void),
  coreReadError: null as null | Error,
  /** Only the session detail read fails; the messages stay readable. */
  sessionReadError: null as null | Error,
  hangCoreRead: false,
  syncError: null as null | Error,
  /** The sync returns without finishing: Core unreadable, or not priced yet. */
  syncIncomplete: false,
  renameError: null as null | Error,
  hangRename: false,
  wakeError: null as null | Error,
  /** Runs the real rename attempt, whose worktree read fails with this. */
  worktreeReadError: null as null | Error,
  renames: [] as string[],
  wakes: [] as string[],
};

function sameInstant(left: Date | null, right: Date | null): boolean {
  return left === null || right === null
    ? left === right
    : left.getTime() === right.getTime();
}

jest.mock('@/lib/prisma', () => ({
  prisma: {
    cloudChat: {
      findUnique: async ({ where }: { where: { externalId: string } }) => {
        const chat = mockState.chats.find(
          (each) => each.externalId === where.externalId,
        );
        return chat === undefined
          ? null
          : {
              turnEffectsPendingAt: chat.turnEffectsPendingAt,
              turnEffectsSettled: chat.turnEffectsSettled,
              coreAgentSessionId: chat.coreAgentSessionId,
              workspace: { account: { coreContextAccountId: 'account-1' } },
            };
      },
      // As Prisma does: `@updatedAt` moves on every model update.
      updateMany: async ({
        where,
        data,
      }: {
        where: { externalId: string; turnEffectsPendingAt?: Date | null };
        data: { turnEffectsPendingAt: Date | null };
      }) => {
        const chat = mockState.chats.find(
          (each) =>
            each.externalId === where.externalId &&
            (!('turnEffectsPendingAt' in where) ||
              sameInstant(
                each.turnEffectsPendingAt,
                where.turnEffectsPendingAt ?? null,
              )),
        );
        if (chat === undefined) return { count: 0 };
        chat.turnEffectsPendingAt = data.turnEffectsPendingAt;
        chat.updatedAt = new Date();
        return { count: 1 };
      },
      findMany: async ({
        where,
        take,
      }: {
        where: { turnEffectsPendingAt: { lte: Date } };
        take: number;
      }) =>
        mockState.chats
          .filter(
            (chat) =>
              chat.turnEffectsPendingAt !== null &&
              chat.turnEffectsPendingAt <= where.turnEffectsPendingAt.lte,
          )
          .slice(0, take)
          .map((chat) => ({ externalId: chat.externalId })),
    },
    cloudWorktree: {
      findUnique: async () => {
        if (mockState.worktreeReadError !== null)
          throw mockState.worktreeReadError;
        return null;
      },
    },
    // The marker's raw writes, read as SQL: SET the marker (a value or NULL)
    // and maybe the settled bits, WHERE the chat and maybe the marker's
    // current value (or IS NULL). Placeholders bind in order. No `updated_at`.
    $executeRaw: async (
      strings: TemplateStringsArray,
      ...values: (string | number)[]
    ): Promise<number> => {
      const sql = strings.join('?');
      const queue = [...values];
      const take = (): string | number | undefined => queue.shift();
      const setNull = sql.includes('SET "turn_effects_pending_at" = NULL');
      const setTo = setNull ? null : new Date(String(take()));
      const settledTo = /"turn_effects_settled" = \?/.test(sql)
        ? Number(take())
        : /"turn_effects_settled" = 0/.test(sql)
          ? 0
          : undefined;
      const chatId = take();
      const whereIsNull = sql.includes('"turn_effects_pending_at" IS NULL');
      const whereValue = /AND "turn_effects_pending_at" = \?/.test(sql)
        ? new Date(String(take()))
        : undefined;
      const chat = mockState.chats.find(
        (each) =>
          each.externalId === chatId &&
          (whereIsNull
            ? each.turnEffectsPendingAt === null
            : whereValue === undefined ||
              sameInstant(each.turnEffectsPendingAt, whereValue)),
      );
      if (chat === undefined) return 0;
      chat.turnEffectsPendingAt = setTo;
      if (settledTo !== undefined) chat.turnEffectsSettled = settledTo;
      return 1;
    },
  },
}));

jest.mock('@/lib/agentic-core/core-facade', () => {
  class CoreApiError extends Error {
    constructor(
      readonly status: number,
      message: string,
    ) {
      super(message);
    }
  }
  return {
    CoreApiError,
    getCoreFacade: () => ({
      getAgentSession: async (_accountId: string, sessionId: string) => {
        mockState.duringCoreRead?.();
        // The server stops here: the call never answers.
        if (mockState.hangCoreRead) return new Promise(() => {});
        if (mockState.coreReadError !== null) throw mockState.coreReadError;
        if (mockState.sessionReadError !== null)
          throw mockState.sessionReadError;
        const served = mockState.sessions.get(sessionId);
        if (served !== undefined) return { id: sessionId, ...served };
        // Core names the turn it runs (CAN-6623).
        return mockState.live.get(sessionId) === true
          ? {
              id: sessionId,
              status: 'RUNNING',
              activeTurnId: `conversation-turn:${sessionId}:generation:1`,
            }
          : { id: sessionId, status: 'OPEN' };
      },
    }),
  };
});

jest.mock('@/lib/cloud/cloud-billing', () => ({
  syncChatUsage: async (chatExternalId: string) => {
    if (mockState.syncError !== null) throw mockState.syncError;
    const chat = mockState.chats.find(
      (each) => each.externalId === chatExternalId,
    );
    if (mockState.syncIncomplete) return { incomplete: true };
    // As `syncChatUsage` reads Core: a session Core no longer has bills
    // nothing and is done; any other read failure is incomplete.
    const readError = mockState.coreReadError;
    if (readError !== null)
      return 'status' in readError && readError.status === 404
        ? {}
        : { incomplete: true };
    for (const id of mockState.priced.get(chat?.coreAgentSessionId ?? '') ?? [])
      mockState.ledger.add(`agentic-core:${id}`);
    return {};
  },
}));

jest.mock('@/lib/cloud/cloud-worktree-branch-rename', () => ({
  attemptPendingBranchRename: async (chatExternalId: string) => {
    mockState.renames.push(chatExternalId);
    if (mockState.worktreeReadError !== null)
      return jest
        .requireActual<
          typeof import('@/lib/cloud/cloud-worktree-branch-rename')
        >('@/lib/cloud/cloud-worktree-branch-rename')
        .attemptPendingBranchRename(chatExternalId);
    if (mockState.hangRename) return new Promise(() => {});
    if (mockState.renameError !== null) throw mockState.renameError;
  },
}));

jest.mock('@/lib/agent-actions/cloud-watchers/service', () => ({
  ...jest.requireActual('@/lib/agent-actions/cloud-watchers/service'),
  expediteCloudAgentWatchersForChat: async (chatExternalId: string) => {
    mockState.wakes.push(chatExternalId);
    if (mockState.wakeError !== null) throw mockState.wakeError;
    return 1;
  },
}));

jest.mock('@/lib/logger', () => {
  const quiet = (): object =>
    new Proxy({}, { get: (_t, key) => (key === 'child' ? quiet : () => {}) });
  return { loggerFor: quiet, logger: quiet() };
});

import {
  markTurnEffectsPending,
  runChatTurnEndEffects,
  runTurnEndEffectsSweep,
  withTurnEffectsMarked,
} from '../cloud-turn-end-effects';

const SENT = new Date('2026-11-11T12:00:00.000Z');
const SWEPT = new Date('2026-11-11T12:01:00.000Z');

function chat(externalId: string, pending: Date | null = SENT): FakeChat {
  const row = {
    externalId,
    coreAgentSessionId: `session-${externalId}`,
    turnEffectsPendingAt: pending,
    turnEffectsSettled: 0,
    updatedAt: new Date('2026-11-11T11:00:00.000Z'),
  };
  mockState.chats.push(row);
  mockState.priced.set(row.coreAgentSessionId, [`message-${externalId}`]);
  return row;
}

beforeEach(() => {
  mockState.chats = [];
  mockState.priced = new Map();
  mockState.ledger = new Set();
  mockState.live = new Map();
  mockState.sessions = new Map();
  mockState.duringCoreRead = null;
  mockState.coreReadError = null;
  mockState.sessionReadError = null;
  mockState.hangCoreRead = false;
  mockState.syncError = null;
  mockState.syncIncomplete = false;
  mockState.renameError = null;
  mockState.hangRename = false;
  mockState.wakeError = null;
  mockState.worktreeReadError = null;
  mockState.renames = [];
  mockState.wakes = [];
});

describe('cloud chat turn-end effects on the server (CAN-6105)', () => {
  it('a send marks the chat, and the sweep bills its idle turn once, renames, wakes and clears the marker', async () => {
    const row = chat('a', null);
    await markTurnEffectsPending('a', SENT);
    expect(row.turnEffectsPendingAt).toEqual(SENT);

    const swept = await runTurnEndEffectsSweep({ now: SWEPT });

    expect(swept).toEqual({ claimed: 1, ran: 1, running: 0, failed: 0 });
    expect([...mockState.ledger]).toEqual(['agentic-core:message-a']);
    expect(mockState.renames).toEqual(['a']);
    expect(mockState.wakes).toEqual(['a']);
    expect(row.turnEffectsPendingAt).toBeNull();
  });

  it('keeps the marker and writes nothing while a turn is still running', async () => {
    const row = chat('a');
    mockState.live.set(row.coreAgentSessionId, true);

    const swept = await runTurnEndEffectsSweep({ now: SWEPT });

    expect(swept).toEqual({ claimed: 1, ran: 0, running: 1, failed: 0 });
    expect(mockState.ledger.size).toBe(0);
    expect(mockState.renames).toEqual([]);
    expect(row.turnEffectsPendingAt).toEqual(SENT);
  });

  it('skips a marker younger than the settle delay', async () => {
    chat('a', new Date(SWEPT.getTime() - 5_000));

    const swept = await runTurnEndEffectsSweep({ now: SWEPT });

    expect(swept.claimed).toBe(0);
    expect(mockState.ledger.size).toBe(0);
  });

  it('runs the effects once for concurrent callers', async () => {
    chat('a');

    const outcomes = await Promise.all([
      runChatTurnEndEffects('a', { source: 'sweep' }),
      runChatTurnEndEffects('a', { source: 'sweep' }),
    ]);

    expect([...outcomes].sort()).toEqual(['ran', 'unclaimed']);
    expect(mockState.ledger.size).toBe(1);
    expect(mockState.renames).toEqual(['a']);
  });

  it('a sweep and a status event at the same moment rename and wake once', async () => {
    chat('a');

    const outcomes = await Promise.all([
      runChatTurnEndEffects('a', { source: 'sweep', now: SWEPT }),
      runChatTurnEndEffects('a', { source: 'status', now: SWEPT }),
    ]);

    expect(mockState.renames).toEqual(['a']);
    expect(mockState.wakes).toEqual(['a']);
    expect(mockState.ledger.size).toBe(1);
    expect([...outcomes].sort()).toEqual(['ran', 'unclaimed']);
  });

  it('a stream finish while another caller holds the claim only bills', async () => {
    chat('a');

    const outcomes = await Promise.all([
      runChatTurnEndEffects('a', { source: 'sweep', now: SWEPT }),
      runChatTurnEndEffects('a', { source: 'stream', now: SWEPT }),
    ]);

    expect(mockState.renames).toEqual(['a']);
    expect(mockState.wakes).toEqual(['a']);
    expect(mockState.ledger.size).toBe(1);
    expect([...outcomes].sort()).toEqual(['ran', 'unclaimed']);
  });

  it('a stream finish while the turn still runs bills, puts the marker back, and neither renames nor wakes', async () => {
    const row = chat('a');
    mockState.live.set(row.coreAgentSessionId, true);

    expect(
      await runChatTurnEndEffects('a', { source: 'stream', now: SWEPT }),
    ).toBe('running');

    expect(mockState.ledger.size).toBe(1);
    expect(mockState.renames).toEqual([]);
    expect(mockState.wakes).toEqual([]);
    expect(row.turnEffectsPendingAt).toEqual(SENT);
  });

  it('a stream finish still bills when the Core idle check fails, and leaves the rename and wake to the sweep', async () => {
    const row = chat('a');
    mockState.sessionReadError = new Error('session detail unavailable');

    expect(
      await runChatTurnEndEffects('a', { source: 'stream', now: SWEPT }),
    ).toBe('failed');

    expect(mockState.ledger.size).toBe(1);
    expect(mockState.renames).toEqual([]);
    expect(mockState.wakes).toEqual([]);
    expect(row.turnEffectsPendingAt).toEqual(SENT);
  });

  it('a stream finish and the sweep together write one ledger row', async () => {
    const row = chat('a');

    expect(await runChatTurnEndEffects('a', { source: 'stream' })).toBe('ran');
    const swept = await runTurnEndEffectsSweep({ now: SWEPT });

    expect(swept.claimed).toBe(0);
    expect([...mockState.ledger]).toEqual(['agentic-core:message-a']);
    expect(row.turnEffectsPendingAt).toBeNull();
  });

  it("a viewer's stream bills without taking the marker, so the sweep still renames", async () => {
    const row = chat('a');

    await runChatTurnEndEffects('a', { source: 'stream', rename: false });

    expect(mockState.renames).toEqual([]);
    expect(row.turnEffectsPendingAt).toEqual(SENT);
    await runTurnEndEffectsSweep({ now: SWEPT });
    expect(mockState.renames).toEqual(['a']);
    expect(mockState.ledger.size).toBe(1);
  });

  it('a status event runs the effects of an idle chat with no marker, as for a turn Core started', async () => {
    chat('a', null);

    expect(await runChatTurnEndEffects('a', { source: 'status' })).toBe('ran');
    expect(mockState.ledger.size).toBe(1);

    mockState.live.set('session-a', true);
    mockState.ledger = new Set();
    expect(await runChatTurnEndEffects('a', { source: 'status' })).toBe(
      'running',
    );
    expect(mockState.ledger.size).toBe(0);
  });

  it("an owner's stream finish for a v1 turn Core started (no marker, no status event) renames and wakes once", async () => {
    const row = chat('a', null);

    expect(
      await runChatTurnEndEffects('a', { source: 'stream', now: SWEPT }),
    ).toBe('ran');
    expect(
      await runChatTurnEndEffects('a', {
        source: 'stream',
        rename: false,
        now: SWEPT,
      }),
    ).toBe('unclaimed');

    expect(mockState.ledger.size).toBe(1);
    expect(mockState.renames).toEqual(['a']);
    expect(mockState.wakes).toEqual(['a']);
    expect(row.turnEffectsPendingAt).toBeNull();
  });

  it('never restores over a newer send: the restore writes only while the column is null', async () => {
    const row = chat('a');
    const newer = new Date(SENT.getTime() + 40_000);
    mockState.live.set(row.coreAgentSessionId, true);
    mockState.duringCoreRead = () => {
      row.turnEffectsPendingAt = newer;
    };

    expect(await runChatTurnEndEffects('a', { source: 'sweep' })).toBe(
      'running',
    );
    expect(row.turnEffectsPendingAt).toEqual(newer);

    mockState.live.set(row.coreAgentSessionId, false);
    mockState.duringCoreRead = () => {
      row.turnEffectsPendingAt = new Date(newer.getTime() + 1);
    };
    mockState.syncError = new Error('ledger unavailable');
    expect(await runChatTurnEndEffects('a', { source: 'sweep' })).toBe(
      'failed',
    );
    expect(row.turnEffectsPendingAt).toEqual(new Date(newer.getTime() + 1));
  });

  it('any error after the claim puts the marker back', async () => {
    const row = chat('a');
    mockState.coreReadError = new Error('core unavailable');

    expect(await runChatTurnEndEffects('a', { source: 'sweep' })).toBe(
      'failed',
    );
    expect(row.turnEffectsPendingAt).toEqual(SENT);

    mockState.coreReadError = null;
    mockState.syncError = new Error('ledger unavailable');
    const swept = await runTurnEndEffectsSweep({ now: SWEPT });
    expect(swept).toEqual({ claimed: 1, ran: 0, running: 0, failed: 1 });
    expect(row.turnEffectsPendingAt).toEqual(SENT);

    mockState.syncError = null;
    await runTurnEndEffectsSweep({ now: SWEPT });
    expect(row.turnEffectsPendingAt).toBeNull();
    expect(mockState.ledger.size).toBe(1);
  });

  it('marker writes leave updatedAt alone, so item-group order moves only as it does today', async () => {
    const row = chat('a', null);
    const updatedAt = row.updatedAt;

    await markTurnEffectsPending('a', SENT);
    mockState.live.set(row.coreAgentSessionId, true);
    await runTurnEndEffectsSweep({ now: SWEPT });
    expect(row.turnEffectsPendingAt).toEqual(SENT);
    mockState.live.set(row.coreAgentSessionId, false);
    await runTurnEndEffectsSweep({ now: SWEPT });

    expect(row.turnEffectsPendingAt).toBeNull();
    expect(row.updatedAt).toBe(updatedAt);
  });

  it('a billing error still renames and wakes, and puts the marker back', async () => {
    const row = chat('a');
    mockState.syncError = new Error('ledger unavailable');

    expect(await runChatTurnEndEffects('a', { source: 'sweep' })).toBe(
      'failed',
    );

    expect(mockState.renames).toEqual(['a']);
    expect(mockState.wakes).toEqual(['a']);
    expect(row.turnEffectsPendingAt).toEqual(SENT);
  });

  it('a usage sync that could not finish puts the marker back for the next sweep', async () => {
    const row = chat('a');
    mockState.syncIncomplete = true;

    const swept = await runTurnEndEffectsSweep({ now: SWEPT });

    expect(swept).toEqual({ claimed: 1, ran: 0, running: 0, failed: 1 });
    expect(row.turnEffectsPendingAt).toEqual(SENT);
    mockState.syncIncomplete = false;
    await runTurnEndEffectsSweep({ now: SWEPT });
    expect(row.turnEffectsPendingAt).toBeNull();
    expect(mockState.ledger.size).toBe(1);
  });

  it('a retried marker re-bills but neither renames nor wakes again', async () => {
    const row = chat('a');
    mockState.syncIncomplete = true;

    await runTurnEndEffectsSweep({ now: SWEPT });
    await runTurnEndEffectsSweep({ now: SWEPT });
    expect(row.turnEffectsPendingAt).toEqual(SENT);
    mockState.syncIncomplete = false;
    await runTurnEndEffectsSweep({ now: SWEPT });

    expect(mockState.ledger.size).toBe(1);
    expect(mockState.renames).toEqual(['a']);
    expect(mockState.wakes).toEqual(['a']);
    expect(row.turnEffectsPendingAt).toBeNull();
  });

  it('a failed rename or wake retries once on the next sweep, then gives up', async () => {
    const row = chat('a');
    mockState.wakeError = new Error('watchers unavailable');

    expect((await runTurnEndEffectsSweep({ now: SWEPT })).failed).toBe(1);
    expect(row.turnEffectsPendingAt).toEqual(SENT);
    await runTurnEndEffectsSweep({ now: SWEPT });
    const third = await runTurnEndEffectsSweep({ now: SWEPT });

    expect(mockState.wakes).toEqual(['a', 'a']);
    expect(mockState.renames).toEqual(['a']);
    expect(mockState.ledger.size).toBe(1);
    expect(row.turnEffectsPendingAt).toBeNull();
    expect(third.claimed).toBe(0);
  });

  it('a new send after a retried marker runs every effect again', async () => {
    const row = chat('a');
    mockState.syncIncomplete = true;
    await runTurnEndEffectsSweep({ now: SWEPT });
    mockState.syncIncomplete = false;

    await markTurnEffectsPending('a', SENT);
    await runTurnEndEffectsSweep({ now: SWEPT });

    expect(mockState.renames).toEqual(['a', 'a']);
    expect(mockState.wakes).toEqual(['a', 'a']);
    expect(row.turnEffectsPendingAt).toBeNull();
  });

  it('a claim cut off by a server restart is picked up again once its lease runs out', async () => {
    const row = chat('a');
    mockState.hangCoreRead = true;
    void runChatTurnEndEffects('a', { source: 'sweep', now: SWEPT });
    await new Promise((resolve) => setImmediate(resolve));
    mockState.hangCoreRead = false;

    expect(row.turnEffectsPendingAt).not.toBeNull();
    expect((await runTurnEndEffectsSweep({ now: SWEPT })).claimed).toBe(0);
    const later = new Date(SWEPT.getTime() + 2 * 60_000);
    expect((await runTurnEndEffectsSweep({ now: later })).ran).toBe(1);

    expect(mockState.ledger.size).toBe(1);
    expect(row.turnEffectsPendingAt).toBeNull();
  });

  it('a status event with no marker whose billing could not finish leaves a marker for the sweep', async () => {
    const row = chat('a', null);
    mockState.syncIncomplete = true;

    expect(
      await runChatTurnEndEffects('a', { source: 'status', now: SWEPT }),
    ).toBe('failed');
    expect(row.turnEffectsPendingAt).not.toBeNull();
    mockState.syncIncomplete = false;
    const later = new Date(SWEPT.getTime() + 2 * 60_000);
    expect((await runTurnEndEffectsSweep({ now: later })).ran).toBe(1);

    expect(mockState.ledger.size).toBe(1);
    expect(mockState.renames).toEqual(['a']);
    expect(row.turnEffectsPendingAt).toBeNull();
  });

  it('a stalled rename gives up at its bound, so one chat cannot outlast the sweep', async () => {
    jest.useFakeTimers({
      doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'],
    });
    try {
      const row = chat('a');
      mockState.hangRename = true;

      const outcome = runChatTurnEndEffects('a', {
        source: 'sweep',
        now: SWEPT,
      });
      await jest.advanceTimersByTimeAsync(20_000);

      expect(await outcome).toBe('failed');
      expect(mockState.ledger.size).toBe(1);
      expect(mockState.wakes).toEqual(['a']);
      expect(row.turnEffectsPendingAt).toEqual(SENT);
    } finally {
      jest.useRealTimers();
    }
  });

  it('a rename whose worktree read fails is retried on the next sweep, not recorded as done', async () => {
    const id = '0f6c8c3e-2b7d-4d8e-9a51-6a1f6f9b2c11';
    const row = chat(id);
    mockState.worktreeReadError = new Error('database unavailable');

    expect(
      await runChatTurnEndEffects(id, { source: 'sweep', now: SWEPT }),
    ).toBe('failed');
    expect(row.turnEffectsPendingAt).toEqual(SENT);
    expect(row.turnEffectsSettled & 1).toBe(0);

    mockState.worktreeReadError = null;
    expect((await runTurnEndEffectsSweep({ now: SWEPT })).ran).toBe(1);
    expect(mockState.renames).toEqual([id, id]);
    expect(mockState.wakes).toEqual([id]);
    expect(row.turnEffectsPendingAt).toBeNull();
  });

  it('a send whose answer Core lost after accepting it is marked again for the sweep', async () => {
    const row = chat('a', null);
    const lost = new Error('Core answer lost');

    await expect(
      withTurnEffectsMarked('a', async () => {
        // Slow preparation: a sweep settles the pre-dispatch marker first.
        await runTurnEndEffectsSweep({
          now: new Date(Date.now() + 60_000),
        });
        expect(row.turnEffectsPendingAt).toBeNull();
        throw lost;
      }),
    ).rejects.toBe(lost);

    expect(row.turnEffectsPendingAt).not.toBeNull();
  });

  it('runs the effects once the turn ends, though Core still holds its session RUNNING (CAN-6623)', async () => {
    const row = chat('a');
    // Core keeps a session RUNNING for minutes after its last turn ends.
    mockState.sessions.set(row.coreAgentSessionId, { status: 'RUNNING' });

    expect(await runChatTurnEndEffects('a', { source: 'sweep' })).toBe('ran');
    expect(mockState.renames).toEqual(['a']);
    expect(mockState.wakes).toEqual(['a']);
    expect(row.turnEffectsPendingAt).toBeNull();
  });

  it('waits while Core starts a queued turn that names no turn yet (CAN-6623)', async () => {
    const row = chat('a');
    mockState.sessions.set(row.coreAgentSessionId, { status: 'STARTING' });

    expect(await runChatTurnEndEffects('a', { source: 'sweep' })).toBe(
      'running',
    );
    expect(mockState.renames).toEqual([]);
    expect(row.turnEffectsPendingAt).toEqual(SENT);
  });

  it('a session Core no longer has is not running: the effects still settle', async () => {
    const row = chat('a');
    const { CoreApiError } = jest.requireMock<{
      CoreApiError: new (status: number, message: string) => Error;
    }>('@/lib/agentic-core/core-facade');
    mockState.coreReadError = new CoreApiError(404, 'gone');

    expect(await runChatTurnEndEffects('a', { source: 'sweep' })).toBe('ran');
    expect(row.turnEffectsPendingAt).toBeNull();
  });
});

describe('a cloud chat runs only on turn evidence (CAN-6623)', () => {
  // The agent actions' chat state reads the same rule as the effects above.
  it('reads a session Core holds RUNNING with no active turn as not running', () => {
    const { isCoreTurnRunning } = jest.requireActual<
      typeof import('@/lib/agent-actions/cloud-watchers/service')
    >('@/lib/agent-actions/cloud-watchers/service');
    const session = (fields: Record<string, unknown>) =>
      ({ id: 'session-a', ...fields }) as never;
    expect(isCoreTurnRunning(session({ status: 'RUNNING' }))).toBe(false);
    expect(isCoreTurnRunning(session({ status: 'CANCELLING' }))).toBe(false);
    expect(
      isCoreTurnRunning(session({ status: 'RUNNING', activeTurnId: 'turn-1' })),
    ).toBe(true);
    for (const status of ['QUEUED', 'STARTING', 'CONTINUE_REQUESTED'])
      expect(isCoreTurnRunning(session({ status }))).toBe(true);
    expect(isCoreTurnRunning(session({ status: 'OPEN' }))).toBe(false);
  });
});
