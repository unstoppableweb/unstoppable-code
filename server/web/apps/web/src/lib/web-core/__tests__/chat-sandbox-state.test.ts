jest.mock('server-only', () => ({}));
jest.mock('@/lib/auth', () => ({}));
const mockExecuteRaw = jest.fn();
const mockFindUnique = jest.fn();
jest.mock('@/lib/prisma', () => ({
  prisma: {
    $executeRaw: (...args: unknown[]) => mockExecuteRaw(...args),
    cloudChat: {
      findUnique: (...args: unknown[]) => mockFindUnique(...args),
    },
  },
}));

import type { Prisma } from '../../../../generated/client';
import {
  CORE_CHAT_EVENTS_AGENT_WORK_REVISION,
  CORE_CHAT_EVENTS_SANDBOX_REVISION,
  CORE_CHAT_EVENTS_SCHEMA_REVISION,
  CORE_STREAM_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import {
  chatFeedChanges,
  WEB_CORE_CHAT_EVENT_HANDLERS,
  type ChatFeedBatch,
  type ChatFeedSource,
} from '@/lib/web-core/chat-events';
import { WEB_CORE_SCHEMA_REVISIONS } from '@/lib/web-core/manifest';
import {
  chatSandboxTarget,
  chatSnapshotSandbox,
  observeSandboxCall,
  recordChatSandboxState,
  refreshChatSandboxFromCore,
  resetChatSandboxStateForTests,
  sandboxStateFromCoreRecord,
  sandboxStateFromRefusal,
  type ChatSandboxState,
  type ChatSandboxTarget,
} from '@/lib/web-core/chat-sandbox-state';

/*
 * A cloud chat's sandbox state (CAN-6766): how Core's record and the web
 * core's own observations map to asleep, waking, ready or unknown, and the
 * three guards on the stored state: a write moves no ordering, unread or
 * activity column; an observation older than the stored one is dropped;
 * one statement per sandbox writes its live chats only.
 */

const TARGET: ChatSandboxTarget = {
  accountId: 'account-1',
  workspaceId: '6f1c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e5f',
  sandboxId: 'sandbox-1',
};
const NOW = new Date('2026-11-13T12:00:00.000Z');

/** The statements written, as SQL text with their bound values. */
function statements(): { readonly text: string; readonly values: unknown[] }[] {
  return mockExecuteRaw.mock.calls.map(([query]: [Prisma.Sql]) => ({
    text: query.text.replace(/\s+/g, ' '),
    values: query.values,
  }));
}

/** The states written, in order. */
function written(): string[] {
  return statements().map(({ values }) => String(values[0]));
}

/**
 * A chat row as the statement sees it. Evaluates the one statement
 * `recordChatSandboxState` writes, by the role of each bound value, so the
 * cases below read as row outcomes; the statement's own text is asserted
 * separately.
 */
interface Row {
  readonly workspaceId: string;
  readonly worktreeSandboxId: string | null;
  readonly workspaceSandboxId: string | null;
  readonly live: boolean;
  state: string | null;
  at: Date | null;
  updatedAt: Date;
}

function applyTo(rows: Row[]): void {
  mockExecuteRaw.mockImplementation((query: Prisma.Sql) => {
    const [state, at, workspaceId, sandboxId] = query.values as [
      string,
      Date,
      string,
      string,
    ];
    let changed = 0;
    for (const row of rows) {
      const onSandbox =
        row.worktreeSandboxId === null
          ? row.workspaceSandboxId === sandboxId
          : row.worktreeSandboxId === sandboxId;
      if (
        row.workspaceId === workspaceId &&
        row.live &&
        onSandbox &&
        (row.at === null || row.at < at)
      ) {
        row.state = state;
        row.at = at;
        changed += 1;
      }
    }
    return Promise.resolve(changed);
  });
}

beforeEach(() => {
  mockExecuteRaw.mockReset().mockResolvedValue(1);
  mockFindUnique.mockReset();
  resetChatSandboxStateForTests();
});

describe('Core sandbox record → state (CAN-6766)', () => {
  it.each([
    ['READY', 'ready'],
    ['PENDING', 'waking'],
    ['MATERIALIZING', 'waking'],
    ['STARTING', 'waking'],
    ['STOPPING', 'asleep'],
    ['STOPPED', 'asleep'],
    ['FAILED', 'unknown'],
    ['DELETING', 'unknown'],
    ['DELETED', 'unknown'],
    ['SOMETHING_NEW', 'unknown'],
  ])('%s reads %s', (status, state) => {
    expect(sandboxStateFromCoreRecord({ status, expiresAt: null }, NOW)).toBe(
      state,
    );
  });

  it('a READY record whose session deadline passed reads asleep; one still in its session reads ready', () => {
    expect(
      sandboxStateFromCoreRecord(
        { status: 'READY', expiresAt: '2026-11-13T11:59:59.000Z' },
        NOW,
      ),
    ).toBe('asleep');
    expect(
      sandboxStateFromCoreRecord(
        { status: 'READY', expiresAt: '2026-11-13T12:30:00.000Z' },
        NOW,
      ),
    ).toBe('ready');
  });
});

describe('not-awake refusal → state (CAN-6766)', () => {
  it.each([
    ['SANDBOX_STOPPING', 'asleep'],
    ['SANDBOX_SESSION_EXPIRED', 'asleep'],
    ['SANDBOX_MATERIALIZATION_FAILED', 'unknown'],
    ['SANDBOX_NOT_READY', 'read_record'],
    ['PATH_OUTSIDE_WORKSPACE', null],
    [undefined, null],
  ])('%s → %s', (code, state) => {
    expect(sandboxStateFromRefusal(code)).toBe(state);
  });
});

describe("a chat's sandbox (CAN-6766)", () => {
  it("is its worktree's for a repository chat, its project's for a Cowork chat, and none before it exists", () => {
    const chat = {
      accountId: 'account-1',
      workspaceId: TARGET.workspaceId,
      workspaceCoreSandboxId: 'project-sandbox',
    };
    expect(
      chatSandboxTarget({ ...chat, worktree: { coreSandboxId: 'wt-sandbox' } })
        ?.sandboxId,
    ).toBe('wt-sandbox');
    expect(chatSandboxTarget({ ...chat, worktree: null })?.sandboxId).toBe(
      'project-sandbox',
    );
    expect(
      chatSandboxTarget({ ...chat, worktree: { coreSandboxId: null } }),
    ).toBeNull();
  });
});

describe('observations (CAN-6766)', () => {
  it('a wake marks the sandbox waking before the call and ready once it succeeds', async () => {
    const order: string[] = [];
    mockExecuteRaw.mockImplementation((query: Prisma.Sql) => {
      order.push(String(query.values[0]));
      return Promise.resolve(1);
    });
    await observeSandboxCall(TARGET, true, () => {
      order.push('call');
      return Promise.resolve({ ok: true });
    });
    expect(order).toEqual(['WAKING', 'call', 'READY']);
  });

  it('a read that does not wake marks nothing before it, and ready once it succeeds', async () => {
    await observeSandboxCall(TARGET, false, () => Promise.resolve('listing'));
    expect(written()).toEqual(['READY']);
  });

  it.each([
    ['SANDBOX_SESSION_EXPIRED', ['ASLEEP']],
    ['SANDBOX_STOPPING', ['ASLEEP']],
    ['PATH_OUTSIDE_WORKSPACE', []],
  ])(
    'a refusal answered %s writes %j and is returned unchanged',
    async (code, states) => {
      const refused = { ok: false, code };
      const result = await observeSandboxCall(
        TARGET,
        false,
        () => Promise.resolve(refused),
        (each) => each.code,
      );
      expect(result).toBe(refused);
      expect(written()).toEqual(states);
    },
  );

  it("a SANDBOX_NOT_READY refusal reads Core's record instead, without waking it", async () => {
    const read = jest
      .fn()
      .mockResolvedValue({ status: 'STOPPED', expiresAt: null });
    await refreshChatSandboxFromCore(TARGET, { read, now: () => NOW });
    expect(read).toHaveBeenCalledWith('account-1', 'sandbox-1');
    expect(written()).toEqual(['ASLEEP']);
  });

  it("a thrown not-awake error marks the state and rethrows; the write's failure never fails the call", async () => {
    const error = Object.assign(new Error('expired'), {
      code: 'SANDBOX_SESSION_EXPIRED',
    });
    await expect(
      observeSandboxCall(TARGET, false, () => Promise.reject(error)),
    ).rejects.toBe(error);
    expect(written()).toEqual(['ASLEEP']);
    mockExecuteRaw.mockReset().mockRejectedValue(new Error('db down'));
    await expect(
      observeSandboxCall(TARGET, true, () => Promise.resolve('ok')),
    ).resolves.toBe('ok');
  });

  it('record reads are reused for five seconds per sandbox, and a failed read leaves the stored state', async () => {
    const read = jest
      .fn()
      .mockResolvedValue({ status: 'READY', expiresAt: null });
    let now = NOW.getTime();
    const clock = { read, now: () => new Date(now) };
    await refreshChatSandboxFromCore(TARGET, clock);
    now += 4_000;
    await refreshChatSandboxFromCore(TARGET, clock);
    expect(read).toHaveBeenCalledTimes(1);
    now += 2_000;
    read.mockRejectedValueOnce(new Error('core down'));
    await expect(refreshChatSandboxFromCore(TARGET, clock)).resolves.toBe(null);
    expect(read).toHaveBeenCalledTimes(2);
    expect(written()).toEqual(['READY']);
  });

  it("the snapshot reports the chat's stored state after reading the record, unknown when never written or no sandbox exists", async () => {
    const chat = {
      chatId: 'chat-1',
      accountId: 'account-1',
      workspaceId: TARGET.workspaceId,
      workspaceCoreSandboxId: null,
      worktree: { coreSandboxId: 'sandbox-9' },
    };
    mockFindUnique.mockResolvedValueOnce({ sandboxState: 'WAKING' });
    await expect(chatSnapshotSandbox(chat)).resolves.toEqual({
      state: 'waking',
    });
    mockFindUnique.mockResolvedValueOnce({ sandboxState: null });
    resetChatSandboxStateForTests();
    await expect(chatSnapshotSandbox(chat)).resolves.toEqual({
      state: 'unknown',
    });
    await expect(
      chatSnapshotSandbox({ ...chat, worktree: { coreSandboxId: null } }),
    ).resolves.toEqual({ state: 'unknown' });
  });
});

describe('guard 1: a sandbox state write moves no ordering, unread or activity field (CAN-6766)', () => {
  it('writes sandbox_state and sandbox_state_at only, never updated_at', async () => {
    await recordChatSandboxState(TARGET, 'ready', NOW);
    const [{ text }] = statements();
    const set = /SET (.*) FROM /.exec(text)?.[1] ?? '';
    expect(
      set
        .split(/,(?![^(]*\))/)
        .map((each) => /"([a-z_]+)"\s*=/.exec(each)?.[1]),
    ).toEqual(['sandbox_state', 'sandbox_state_at']);
    expect(text).not.toMatch(/updated_at|last_turn|unread|title/);
  });

  it("the chat's feed batch for it sends sandbox.changed alone to a revision 3 subscription: no tab upsert, reorder, metadata or unread patch, and no transcript reread", () => {
    const batch: ChatFeedBatch = {
      revision: 7,
      chatId: 'chat-1',
      changed: ['sandbox_state'],
      coreMessageIds: [],
      interactionIds: [],
      occurredAt: NOW,
    };
    const chat = {
      title: 'A chat',
      modelId: null,
      createdAt: NOW,
      live: true,
      task: 'task-1',
      sandbox: { state: 'waking' as const },
    };
    expect(
      chatFeedChanges('task-1', batch, chat, undefined, undefined, true),
    ).toEqual([
      {
        type: 'sandbox.changed',
        chatId: 'chat-1',
        sandbox: { state: 'waking' },
      },
    ]);
  });

  it('a subscription before revision 3, which rejects sandbox.changed, gets an empty patch that changes nothing and keeps its revisions contiguous', () => {
    const batch: ChatFeedBatch = {
      revision: 7,
      chatId: 'chat-1',
      changed: ['sandbox_state'],
      coreMessageIds: [],
      interactionIds: [],
      occurredAt: NOW,
    };
    const chat = {
      title: 'A chat',
      modelId: null,
      createdAt: NOW,
      live: true,
      task: 'task-1',
      sandbox: { state: 'waking' as const },
    };
    expect(chatFeedChanges('task-1', batch, chat)).toEqual([
      { type: 'tab.metadata_patched', tabId: 'chat-1', patch: {} },
    ]);
    // A batch that changes something else as well sends only that.
    expect(
      chatFeedChanges(
        'task-1',
        { ...batch, changed: ['title', 'sandbox_state'] },
        chat,
      ),
    ).toEqual([
      {
        type: 'tab.metadata_patched',
        tabId: 'chat-1',
        patch: { title: 'A chat' },
      },
    ]);
  });

  it('a stored row keeps its updated_at through every state', async () => {
    const updatedAt = new Date('2026-11-01T00:00:00.000Z');
    const row: Row = {
      workspaceId: TARGET.workspaceId,
      worktreeSandboxId: 'sandbox-1',
      workspaceSandboxId: null,
      live: true,
      state: null,
      at: null,
      updatedAt,
    };
    applyTo([row]);
    const states: ChatSandboxState[] = ['asleep', 'waking', 'ready'];
    for (const [index, state] of states.entries())
      await recordChatSandboxState(
        TARGET,
        state,
        new Date(NOW.getTime() + index * 1_000),
      );
    expect(row.state).toBe('READY');
    expect(row.updatedAt).toBe(updatedAt);
  });
});

describe('core.chat.events revision 3 (CAN-6766)', () => {
  const session = { user: { id: 1 }, brandId: 'canopy' } as never;
  const batch: ChatFeedBatch = {
    revision: 1,
    chatId: 'chat-1',
    changed: ['sandbox_state'],
    coreMessageIds: [],
    interactionIds: [],
    occurredAt: NOW,
  };
  const feedWith = (
    batches: readonly ChatFeedBatch[],
    asked: boolean[],
  ): ChatFeedSource => ({
    authorize: async () => undefined,
    head: async () => 1,
    batches: async (_task, after) => (after >= 1 ? [] : batches),
    chats: async () =>
      new Map([
        [
          'chat-1',
          {
            title: 'Chat',
            modelId: null,
            createdAt: NOW,
            live: true,
            task: 'chat-1',
            sandbox: { state: 'asleep' as const },
          },
        ],
      ]),
    fold: async () => undefined,
    core: async (_session, _task, _ids, withMeters) => {
      asked.push(withMeters);
      return new Map();
    },
    questions: async () => new Map(),
    watch: () => ({
      next: () => new Promise<never>(() => undefined),
      close: () => undefined,
    }),
  });
  const firstFrame = async (
    feed: ChatFeedSource,
    revision: number | undefined,
  ): Promise<unknown> => {
    const frames = WEB_CORE_CHAT_EVENT_HANDLERS.frames(feed, {
      session,
      params: CORE_STREAM_DEFINITIONS['core.chat.events'].params.parse({
        scope: { projectId: 'workspace-1', worktreeId: 'chat-1' },
        cursor: null,
        ...(revision === undefined ? {} : { revision }),
      }),
      from: { daemonEpoch: 'web-core', sequence: 0 },
      signal: new AbortController().signal,
    });
    const first = await frames.next();
    await frames.return(undefined);
    return first.value;
  };

  it('the web core advertises it', () => {
    // A later revision keeps it (revision 5, CAN-6746).
    expect(
      WEB_CORE_SCHEMA_REVISIONS['core.chat.events'],
    ).toBeGreaterThanOrEqual(CORE_CHAT_EVENTS_SANDBOX_REVISION);
  });

  it.each([
    [undefined, false, { type: 'tab.metadata_patched', patch: {} }],
    [
      CORE_CHAT_EVENTS_SCHEMA_REVISION,
      true,
      { type: 'tab.metadata_patched', patch: {} },
    ],
    [
      CORE_CHAT_EVENTS_SANDBOX_REVISION,
      true,
      { type: 'sandbox.changed', sandbox: { state: 'asleep' } },
    ],
    [
      CORE_CHAT_EVENTS_AGENT_WORK_REVISION,
      true,
      { type: 'sandbox.changed', sandbox: { state: 'asleep' } },
    ],
  ])(
    'a subscription at revision %s reads meters: %s, and a sandbox change as %j',
    async (revision, meters, change) => {
      const asked: boolean[] = [];
      await expect(
        firstFrame(feedWith([batch], asked), revision),
      ).resolves.toMatchObject({
        kind: 'item',
        item: { changes: [expect.objectContaining(change)] },
      });
      await firstFrame(
        feedWith(
          [{ ...batch, changed: ['core_events'], coreMessageIds: ['a-1'] }],
          asked,
        ),
        revision,
      );
      expect(asked).toEqual([meters]);
    },
  );
});

describe('guard 2: compare-and-set by sandbox_state_at (CAN-6766)', () => {
  it('applies a write only to chats whose stored observation is older', async () => {
    const at = new Date(NOW.getTime() + 1);
    await recordChatSandboxState(TARGET, 'asleep', at);
    const [{ text, values }] = statements();
    expect(text).toContain(
      '(chat."sandbox_state_at" IS NULL OR chat."sandbox_state_at" < $6)',
    );
    expect(values[5]).toBe(at);
    expect(values[1]).toBe(at);
  });

  it('an older observation that arrives after a newer one is dropped', async () => {
    const row: Row = {
      workspaceId: TARGET.workspaceId,
      worktreeSandboxId: 'sandbox-1',
      workspaceSandboxId: null,
      live: true,
      state: null,
      at: null,
      updatedAt: NOW,
    };
    applyTo([row]);
    const older = new Date(NOW.getTime() - 2_000);
    await expect(recordChatSandboxState(TARGET, 'ready', NOW)).resolves.toBe(1);
    await expect(recordChatSandboxState(TARGET, 'asleep', older)).resolves.toBe(
      0,
    );
    expect(row).toMatchObject({ state: 'READY', at: NOW });
  });

  it('a record read is stamped with the time it started, so a wake observed while it was in flight wins', async () => {
    const row: Row = {
      workspaceId: TARGET.workspaceId,
      worktreeSandboxId: 'sandbox-1',
      workspaceSandboxId: null,
      live: true,
      state: null,
      at: null,
      updatedAt: NOW,
    };
    applyTo([row]);
    let now = NOW.getTime();
    let answer: (record: { status: string; expiresAt: null }) => void = () =>
      undefined;
    const read = jest.fn(
      () =>
        new Promise<{ status: string; expiresAt: null }>((resolve) => {
          answer = resolve;
        }),
    );
    const refreshing = refreshChatSandboxFromCore(TARGET, {
      read,
      now: () => new Date(now),
    });
    now += 500;
    await recordChatSandboxState(TARGET, 'waking', new Date(now));
    now += 500;
    answer({ status: 'STOPPED', expiresAt: null });
    await refreshing;
    expect(row.state).toBe('WAKING');
  });

  it('the same state seen again still moves its timestamp, so an older observation cannot pass it', async () => {
    const row: Row = {
      workspaceId: TARGET.workspaceId,
      worktreeSandboxId: 'sandbox-1',
      workspaceSandboxId: null,
      live: true,
      state: null,
      at: null,
      updatedAt: NOW,
    };
    applyTo([row]);
    await recordChatSandboxState(TARGET, 'ready', NOW);
    await expect(
      recordChatSandboxState(TARGET, 'ready', new Date(NOW.getTime() + 5_000)),
    ).resolves.toBe(1);
    // An asleep observed between the two arrives last and is dropped.
    await expect(
      recordChatSandboxState(TARGET, 'asleep', new Date(NOW.getTime() + 2_000)),
    ).resolves.toBe(0);
    expect(row).toMatchObject({
      state: 'READY',
      at: new Date(NOW.getTime() + 5_000),
    });
  });
});

describe('guard 3: one statement per sandbox, live chats only (CAN-6766)', () => {
  it('writes every chat of the sandbox in one statement, by its current worktree or project sandbox', async () => {
    await recordChatSandboxState(TARGET, 'waking', NOW);
    expect(mockExecuteRaw).toHaveBeenCalledTimes(1);
    const [{ text }] = statements();
    expect(text).toMatch(/^ UPDATE "cloud_chats" AS chat /);
    for (const predicate of [
      'chat."provisioning_state" = \'READY\'',
      'chat."archived_at" IS NULL',
      'chat."purged_at" IS NULL',
      'workspace."external_id" = CAST($3 AS UUID)',
      '(chat."cloud_worktree_id" IS NULL AND workspace."core_sandbox_id" = $4)',
      'worktree."id" = chat."cloud_worktree_id" AND worktree."core_sandbox_id" = $5',
    ])
      expect(text).toContain(predicate);
  });

  it("changes the sandbox's live chats only: not an archived, purged or provisioning chat, another sandbox's, or another project's", async () => {
    const base = {
      workspaceId: TARGET.workspaceId,
      workspaceSandboxId: null,
      live: true,
      state: null,
      at: null,
      updatedAt: NOW,
    };
    const rows: Row[] = [
      { ...base, worktreeSandboxId: 'sandbox-1' },
      { ...base, worktreeSandboxId: null, workspaceSandboxId: 'sandbox-1' },
      { ...base, worktreeSandboxId: 'sandbox-1', live: false },
      { ...base, worktreeSandboxId: 'sandbox-2' },
      { ...base, worktreeSandboxId: null, workspaceSandboxId: 'sandbox-2' },
      {
        ...base,
        worktreeSandboxId: 'sandbox-1',
        workspaceId: '00000000-0000-4000-8000-000000000000',
      },
    ];
    applyTo(rows);
    await expect(recordChatSandboxState(TARGET, 'ready', NOW)).resolves.toBe(2);
    expect(rows.map((row) => row.state)).toEqual([
      'READY',
      'READY',
      null,
      null,
      null,
      null,
    ]);
    expect(mockExecuteRaw).toHaveBeenCalledTimes(1);
  });
});
