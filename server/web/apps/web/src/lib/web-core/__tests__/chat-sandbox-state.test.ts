jest.mock('server-only', () => ({}));
jest.mock('@/lib/auth', () => ({}));

interface Row {
  readonly workspaceId: string;
  readonly worktreeSandboxId: string | null;
  readonly workspaceSandboxId: string | null;
  sandboxState: string | null;
  at: Date | null;
}

const mockRows: Row[] = [];
const mockEvents: string[] = [];
let mockWritten = '';
let mockDatabaseDown = false;
const mockGetSandbox = jest.fn();

jest.mock('@/lib/agentic-core/core-facade', () => ({
  getCoreFacade: () => ({ getSandbox: mockGetSandbox }),
}));
jest.mock('@/lib/prisma', () => ({
  prisma: {
    $executeRaw: async (query: { text: string; values: unknown[] }) => {
      if (mockDatabaseDown) throw new Error('db down');
      const [state, at, workspaceId, sandboxId] = query.values;
      if (typeof state !== 'string' || !(at instanceof Date))
        throw new Error('unexpected write');
      mockWritten = query.text.replace(/\s+/g, ' ');
      mockEvents.push(state);
      const matching = mockRows.filter(
        (row) =>
          row.workspaceId === workspaceId &&
          (row.worktreeSandboxId ?? row.workspaceSandboxId) === sandboxId &&
          (row.at === null || row.at < at),
      );
      for (const row of matching)
        Object.assign(row, { sandboxState: state, at });
      return matching.length;
    },
    cloudChat: { findUnique: async () => mockRows[0] ?? null },
  },
}));

import {
  CORE_CHAT_EVENTS_AGENT_WORK_REVISION,
  CORE_CHAT_EVENTS_SANDBOX_REVISION,
  CORE_CHAT_EVENTS_SCHEMA_REVISION,
  CORE_STREAM_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import {
  WEB_CORE_CHAT_EVENT_HANDLERS,
  type ChatFeedBatch,
} from '@/lib/web-core/chat-events';
import { WEB_CORE_SCHEMA_REVISIONS } from '@/lib/web-core/manifest';
import {
  chatSandboxTarget,
  chatSnapshotSandbox,
  observeSandboxCall,
  recordChatSandboxState,
  refreshChatSandboxFromCore,
  resetChatSandboxStateForTests,
} from '@/lib/web-core/chat-sandbox-state';
import { webCoreTestSession } from './outcome';

const WORKSPACE = '6f1c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e5f';
const TARGET = {
  accountId: 'account-1',
  workspaceId: WORKSPACE,
  sandboxId: 'sandbox-1',
};
const NOW = new Date('2026-11-13T12:00:00.000Z');
const after = (ms: number) => new Date(NOW.getTime() + ms);

function chat(change: Partial<Row> = {}): Row {
  const row = {
    workspaceId: WORKSPACE,
    worktreeSandboxId: 'sandbox-1',
    workspaceSandboxId: null,
    sandboxState: null,
    at: null,
    ...change,
  };
  mockRows.push(row);
  return row;
}

beforeEach(() => {
  mockRows.length = 0;
  mockEvents.length = 0;
  mockDatabaseDown = false;
  mockGetSandbox.mockReset();
  resetChatSandboxStateForTests();
});

describe('whether a cloud chat’s sandbox is awake', () => {
  it.each([
    ['READY', null, 'ready'],
    ['READY', '2026-11-13T12:30:00.000Z', 'ready'],
    ['READY', '2026-11-13T11:59:59.000Z', 'asleep'],
    ['PENDING', null, 'waking'],
    ['MATERIALIZING', null, 'waking'],
    ['STARTING', null, 'waking'],
    ['STOPPING', null, 'asleep'],
    ['STOPPED', null, 'asleep'],
    ['FAILED', null, 'unknown'],
    ['DELETED', null, 'unknown'],
    ['SOMETHING_NEW', null, 'unknown'],
  ])(
    'follows Core’s record: %s until %s is %s',
    async (status, expiresAt, state) => {
      const row = chat();
      const read = async () => ({ status, expiresAt });
      expect(
        await refreshChatSandboxFromCore(TARGET, { read, now: () => NOW }),
      ).toBe(state);
      expect(row.sandboxState).toBe(state.toUpperCase());
    },
  );

  it.each([
    ['a wake', true, ['WAKING', 'call', 'READY']],
    ['a read, which wakes nothing', false, ['call', 'READY']],
  ])('is learned from %s that succeeds', async (_what, wakes, events) => {
    await observeSandboxCall(TARGET, wakes, async () =>
      mockEvents.push('call'),
    );
    expect(mockEvents).toEqual(events);
  });

  it.each([
    ['SANDBOX_SESSION_EXPIRED', ['ASLEEP']],
    ['SANDBOX_STOPPING', ['ASLEEP']],
    ['SANDBOX_MATERIALIZATION_FAILED', ['UNKNOWN']],
    ['SANDBOX_NOT_READY', ['ASLEEP']],
    ['PATH_OUTSIDE_WORKSPACE', []],
  ])(
    'is learned from a call refused with %s, which still gets its answer',
    async (code, events) => {
      mockGetSandbox.mockResolvedValue({ status: 'STOPPED', expiresAt: null });
      const refused = { ok: false, code };
      expect(
        await observeSandboxCall(
          TARGET,
          false,
          async () => refused,
          (answer) => answer.code,
        ),
      ).toBe(refused);
      expect(mockEvents).toEqual(events);

      mockEvents.length = 0;
      resetChatSandboxStateForTests();
      const error = Object.assign(new Error('refused'), { code });
      await expect(
        observeSandboxCall(TARGET, false, () => Promise.reject(error)),
      ).rejects.toBe(error);
      expect(mockEvents).toEqual(events);
    },
  );

  it('never fails the call when it cannot be saved', async () => {
    mockDatabaseDown = true;
    expect(await observeSandboxCall(TARGET, true, async () => 'ok')).toBe('ok');
  });

  it('is asked of Core at most every five seconds, and kept when Core is down', async () => {
    const row = chat();
    const read = jest
      .fn()
      .mockResolvedValueOnce({ status: 'READY', expiresAt: null })
      .mockRejectedValue(new Error('core down'));
    const at = (ms: number) =>
      refreshChatSandboxFromCore(TARGET, { read, now: () => after(ms) });
    expect(await at(0)).toBe('ready');
    expect(await at(4_999)).toBe('ready');
    expect(read).toHaveBeenCalledTimes(1);
    expect(await at(5_000)).toBeNull();
    expect(row.sandboxState).toBe('READY');
  });

  it('is in the opened chat, and unknown before it has a sandbox or a reading', async () => {
    mockGetSandbox.mockRejectedValue(new Error('core down'));
    const opened = {
      chatId: 'chat-1',
      accountId: 'account-1',
      workspaceId: WORKSPACE,
      workspaceCoreSandboxId: null,
      worktree: { coreSandboxId: 'sandbox-1' },
    };
    const row = chat();
    expect(await chatSnapshotSandbox(opened)).toEqual({ state: 'unknown' });
    row.sandboxState = 'WAKING';
    expect(await chatSnapshotSandbox(opened)).toEqual({ state: 'waking' });
    expect(
      await chatSnapshotSandbox({
        ...opened,
        worktree: { coreSandboxId: null },
      }),
    ).toEqual({ state: 'unknown' });
  });

  it.each([
    [
      'its worktree’s',
      { coreSandboxId: 'worktree-sandbox' },
      'worktree-sandbox',
    ],
    ['its project’s without a worktree', null, 'project-sandbox'],
    ['none before the worktree has one', { coreSandboxId: null }, undefined],
  ])('is about %s sandbox', (_whose, worktree, sandboxId) => {
    expect(
      chatSandboxTarget({
        accountId: 'account-1',
        workspaceId: WORKSPACE,
        workspaceCoreSandboxId: 'project-sandbox',
        worktree,
      })?.sandboxId,
    ).toBe(sandboxId);
  });
});

describe('saving a sandbox’s state', () => {
  it('changes only its own project’s live chats, and does not reorder them', async () => {
    const rows = [
      chat(),
      chat({ worktreeSandboxId: null, workspaceSandboxId: 'sandbox-1' }),
      chat({ worktreeSandboxId: 'sandbox-2' }),
      chat({ workspaceId: '00000000-0000-4000-8000-000000000000' }),
    ];
    await recordChatSandboxState(TARGET, 'ready', NOW);
    expect(rows.map((row) => row.sandboxState)).toEqual([
      'READY',
      'READY',
      null,
      null,
    ]);
    for (const guard of [
      '"external_id" = CAST($3 AS UUID)',
      '"provisioning_state" = \'READY\'',
      '"archived_at" IS NULL',
      '"purged_at" IS NULL',
      '(chat."cloud_worktree_id" IS NULL AND workspace."core_sandbox_id" = $4)',
      'worktree."id" = chat."cloud_worktree_id" AND worktree."core_sandbox_id" = $5',
      '(chat."sandbox_state_at" IS NULL OR chat."sandbox_state_at" < $6)',
    ])
      expect(mockWritten).toContain(guard);
    expect(mockWritten).not.toMatch(/updated_at|last_turn|unread|title/);
  });

  it('keeps the newest observation, however late an older one arrives', async () => {
    const row = chat();
    await recordChatSandboxState(TARGET, 'ready', NOW);
    await recordChatSandboxState(TARGET, 'ready', after(5_000));
    await recordChatSandboxState(TARGET, 'asleep', after(2_000));
    expect(row).toMatchObject({ sandboxState: 'READY', at: after(5_000) });
  });

  it('lets a wake win over a reading of Core that began before it', async () => {
    const row = chat();
    let now = NOW;
    await refreshChatSandboxFromCore(TARGET, {
      now: () => now,
      read: async () => {
        await recordChatSandboxState(TARGET, 'waking', after(500));
        now = after(1_000);
        return { status: 'STOPPED', expiresAt: null };
      },
    });
    expect(row).toMatchObject({ sandboxState: 'WAKING', at: after(500) });
  });
});

describe('telling an open app that a sandbox changed', () => {
  const batch: ChatFeedBatch = {
    revision: 1,
    chatId: 'chat-1',
    changed: ['sandbox_state'],
    coreMessageIds: [],
    interactionIds: [],
    occurredAt: NOW,
  };

  async function firstChanges(revision: number | undefined, sent = batch) {
    const meters: boolean[] = [];
    const frames = WEB_CORE_CHAT_EVENT_HANDLERS.frames(
      {
        authorize: async () => null,
        head: async () => 1,
        batches: async (_task, from) => (from >= 1 ? [] : [sent]),
        chats: async () =>
          new Map([
            [
              'chat-1',
              {
                title: 'A chat',
                modelId: null,
                createdAt: NOW,
                live: true,
                task: 'chat-1',
                sandbox: { state: 'asleep' },
              },
            ],
          ]),
        fold: async () => undefined,
        core: async (_session, _task, _ids, withMeters) => {
          meters.push(withMeters);
          return new Map();
        },
        questions: async () => new Map(),
        watch: () => ({
          next: () => new Promise<never>(() => undefined),
          close: () => undefined,
        }),
      },
      {
        session: webCoreTestSession(1),
        params: CORE_STREAM_DEFINITIONS['core.chat.events'].params.parse({
          scope: { projectId: 'workspace-1', worktreeId: 'chat-1' },
          cursor: null,
          ...(revision === undefined ? {} : { revision }),
        }),
        from: { daemonEpoch: 'web-core', sequence: 0 },
        signal: new AbortController().signal,
      },
    );
    const { value } = await frames.next();
    await frames.return(undefined);
    return { frame: value, meters };
  }

  const patched = (patch: object) => ({
    type: 'tab.metadata_patched',
    tabId: 'chat-1',
    patch,
  });
  const changed = {
    type: 'sandbox.changed',
    chatId: 'chat-1',
    sandbox: { state: 'asleep' },
  };

  it.each([
    ['one from before revisions', undefined, false, patched({})],
    ['an older one', CORE_CHAT_EVENTS_SCHEMA_REVISION, true, patched({})],
    ['a current one', CORE_CHAT_EVENTS_SANDBOX_REVISION, true, changed],
    ['a newer one', CORE_CHAT_EVENTS_AGENT_WORK_REVISION, true, changed],
  ])(
    'sends %s only what it understands, and nothing else about the chat',
    async (_app, revision, meters, change) => {
      const first = await firstChanges(revision);
      expect(first).toMatchObject({ frame: { kind: 'item' }, meters: [] });
      expect(first).toHaveProperty('frame.item.changes', [change]);
      expect(
        (
          await firstChanges(revision, {
            ...batch,
            changed: ['core_events'],
            coreMessageIds: ['a-1'],
          })
        ).meters,
      ).toEqual([meters]);
    },
  );

  it('still sends an older app the title that changed with it', async () => {
    const both: ChatFeedBatch = {
      ...batch,
      changed: ['title', 'sandbox_state'],
    };
    expect(await firstChanges(undefined, both)).toHaveProperty(
      'frame.item.changes',
      [patched({ title: 'A chat' })],
    );
  });

  it('is offered by the web core', () => {
    expect(
      WEB_CORE_SCHEMA_REVISIONS['core.chat.events'],
    ).toBeGreaterThanOrEqual(CORE_CHAT_EVENTS_SANDBOX_REVISION);
  });
});
