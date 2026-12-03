import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

// core.chat.delete on the web core (CAN-6109 PR 4): close a cloud tab by
// archiving it, or discard a task's root chat to the Trash, as the REST chat
// DELETE does with mode=archive and mode=delete.

/** The chat row the owner's project lookup finds; null finds none. */
let mockRow: {
  externalId: string;
  taskChatExternalId: string | null;
  archivedAt: Date | null;
  expiresAt: Date | null;
} | null = null;
const mockPlainReads: unknown[] = [];
const mockTxReads: unknown[] = [];
/** The transaction the discard's receipt commits in. */
const mockTransaction = {
  cloudChat: {
    findFirst: async (query: unknown) => {
      mockTxReads.push(query);
      return mockRow;
    },
  },
};
jest.mock('@/lib/prisma', () => ({
  prisma: {
    cloudChat: {
      findFirst: async (query: unknown) => {
        mockPlainReads.push(query);
        return mockRow;
      },
    },
  },
}));
jest.mock('@/lib/auth', () => ({}));
jest.mock('@/lib/agent-actions/cloud-agent-backend', () => ({}));
jest.mock('@/lib/cloud/cloud-chat-actor', () => ({
  CloudChatActorInputError: class extends Error {},
}));
const mockReceipts = new Map<string, { kind: string; result: unknown }>();
jest.mock('@/lib/web-core/idempotency', () => ({
  withIdempotency: async (
    _session: unknown,
    _operation: unknown,
    key: string,
    _params: unknown,
    run: () => Promise<unknown>,
  ) => {
    const stored = mockReceipts.get(key);
    if (stored) return stored.result;
    const result = await run();
    mockReceipts.set(key, { kind: 'plain', result });
    return result;
  },
  withTransactionalIdempotency: async (
    _session: unknown,
    _operation: unknown,
    key: string,
    _params: unknown,
    run: (tx: unknown) => Promise<unknown>,
  ) => {
    const stored = mockReceipts.get(key);
    if (stored) return stored.result;
    const result = await run(mockTransaction);
    mockReceipts.set(key, { kind: 'transactional', result });
    return result;
  },
}));
const mockWrites: unknown[] = [];
/** The next discard's refusal, thrown once. */
let mockRefusal: Error | null = null;
/** Records a write, with the transaction and project it was made under. */
async function mockWrite(
  tx: unknown,
  write: Record<string, unknown>,
  scope: unknown,
): Promise<boolean> {
  const refusal = mockRefusal;
  mockRefusal = null;
  if (refusal) throw refusal;
  mockWrites.push({ inReceipt: tx === mockTransaction, ...write, scope });
  return true;
}
jest.mock('@/lib/cloud/cloud-lifecycle-service', () => ({
  ...jest.requireActual('@/lib/cloud/cloud-lifecycle-service'),
  setChatLifecycleIn: (
    tx: unknown,
    userId: number,
    chatId: string,
    state: string,
    scope: unknown,
  ) => mockWrite(tx, { userId, chatId, state }, scope),
}));
/** Each post-close delegate cleanup: its user, chat and scope. */
const mockStops: unknown[][] = [];
jest.mock('@/lib/cloud/cloud-managed-delegation', () => ({
  ...jest.requireActual('@/lib/cloud/cloud-managed-delegation'),
  stopDelegatesOfRetiredChat: async (...args: unknown[]) => {
    mockStops.push(args);
  },
}));
jest.mock('@/lib/cloud/cloud-service', () => ({
  ...jest.requireActual('@/lib/cloud/cloud-service'),
  closeChatTabIn: (
    tx: unknown,
    userId: number,
    chatId: string,
    scope: unknown,
  ) => mockWrite(tx, { userId, chatId, closed: true }, scope),
}));

import { CORE_INSTRUCTION_DEFINITIONS } from '@canopy/protocol/canopy-core';
import { CloudLifecycleConflictError } from '@/lib/cloud/cloud-errors';
import { WEB_CORE_CHAT_HANDLERS } from '../chat';
import { outcome, webCoreTestSession } from './outcome';

const PROJECT = '00000000-0000-4000-8000-0000000000a1';
const TASK = '00000000-0000-4000-8000-0000000000b1';
const TAB = '00000000-0000-4000-8000-0000000000b2';

const root = (overrides: Partial<NonNullable<typeof mockRow>> = {}) => ({
  externalId: TASK,
  taskChatExternalId: null,
  archivedAt: null,
  expiresAt: null,
  ...overrides,
});

function remove(
  action: Record<string, unknown>,
  key: string,
  extra: Record<string, unknown> = {},
  session = webCoreTestSession(7),
) {
  const handler = WEB_CORE_CHAT_HANDLERS['core.chat.delete'];
  if (!handler) throw new Error('core.chat.delete is not registered');
  return outcome(
    handler.handle({
      session,
      params: {
        projectId: PROJECT,
        worktreeId: TASK,
        commandId: key,
        action: { type: 'chat.close_tab', tabId: TASK, ...action },
        _meta: { idempotencyKey: key },
        ...extra,
      },
    }),
  );
}

beforeEach(() => {
  mockRow = null;
  mockPlainReads.length = 0;
  mockTxReads.length = 0;
  mockWrites.length = 0;
  mockReceipts.clear();
  mockRefusal = null;
  mockStops.length = 0;
});

describe('core.chat.delete on the web core (CAN-6109)', () => {
  it('discards a task to the Trash in the receipt transaction, once per key', async () => {
    mockRow = root();
    const first = await remove({ mode: 'discard' }, 'discard-1');
    expect(first).toEqual({
      ok: true,
      result: {
        commandId: 'discard-1',
        revision: 0,
        outcome: 'applied',
        entityId: TASK,
      },
    });
    // The chat row is read through the transaction the receipt commits in.
    expect(mockTxReads).toHaveLength(1);
    expect(mockPlainReads).toEqual([]);
    // Under its lock the write checks the chat is still in the named project.
    expect(mockWrites).toEqual([
      {
        inReceipt: true,
        userId: 7,
        chatId: TASK,
        state: 'deleted',
        scope: { workspaceExternalId: PROJECT },
      },
    ]);
    // Restored since: the same key answers its receipt and never discards again.
    expect(await remove({ mode: 'discard' }, 'discard-1')).toEqual(first);
    expect(mockWrites).toHaveLength(1);
  });

  it('answers a task already in the Trash as already applied, without a write', async () => {
    mockRow = root({ archivedAt: new Date(1), expiresAt: new Date(2) });
    expect(await remove({ mode: 'discard' }, 'discard-again')).toMatchObject({
      ok: true,
      result: { outcome: 'already_applied', entityId: TASK },
    });
    expect(mockWrites).toEqual([]);
  });

  it("refuses a tab's discard before any write: a tab goes to the Trash with its task", async () => {
    mockRow = root({ externalId: TAB, taskChatExternalId: TASK });
    expect(
      await remove({ tabId: TAB, mode: 'discard' }, 'discard-tab'),
    ).toMatchObject({
      ok: false,
      error: {
        kind: 'failed_precondition',
        code: 'core.chat.invalidState',
        details: { reason: 'tab_discard_unsupported' },
      },
    });
    expect(mockWrites).toEqual([]);
  });

  it("answers the lifecycle service's refusal as an invalid state", async () => {
    mockRow = root();
    mockRefusal = new CloudLifecycleConflictError('Restore the project first.');
    expect(await remove({ mode: 'discard' }, 'discard-refused')).toMatchObject({
      ok: false,
      error: { kind: 'failed_precondition', code: 'core.chat.invalidState' },
    });
  });

  it("handler guard: refuses a guest's discard before any read, as the REST DELETE's Trash gate does, and lets a guest's archive through (the connection refuses guests before any handler today)", async () => {
    mockRow = root();
    const signedIn = webCoreTestSession(7);
    const guest = {
      ...signedIn,
      user: { ...signedIn.user, isAnonymous: true },
    };
    expect(
      await remove({ mode: 'discard' }, 'guest-discard', {}, guest),
    ).toMatchObject({ ok: false, error: { kind: 'unauthenticated' } });
    expect(mockTxReads).toEqual([]);
    expect(mockWrites).toEqual([]);
    expect(
      await remove({ mode: 'archive' }, 'guest-archive', {}, guest),
    ).toMatchObject({
      ok: true,
      result: { outcome: 'applied', entityId: TASK },
    });
    expect(mockWrites).toMatchObject([{ chatId: TASK, state: 'archived' }]);
  });

  it('archives a task, or closes a tab, in the receipt transaction, once per key', async () => {
    mockRow = root();
    const archived = await remove({ mode: 'archive' }, 'archive-1');
    expect(archived).toMatchObject({
      ok: true,
      result: { outcome: 'applied', entityId: TASK },
    });
    expect(await remove({ mode: 'archive' }, 'archive-1')).toEqual(archived);
    mockRow = root({ externalId: TAB, taskChatExternalId: TASK });
    expect(
      await remove({ tabId: TAB, mode: 'archive' }, 'close-tab'),
    ).toMatchObject({ ok: true, result: { outcome: 'applied' } });
    mockRow = root({ archivedAt: new Date(1) });
    expect(await remove({ mode: 'archive' }, 'archive-again')).toMatchObject({
      ok: true,
      result: { outcome: 'already_applied' },
    });
    // Each commits with its receipt, in the named project.
    expect(mockWrites).toEqual([
      {
        inReceipt: true,
        userId: 7,
        chatId: TASK,
        state: 'archived',
        scope: { workspaceExternalId: PROJECT },
      },
      {
        inReceipt: true,
        userId: 7,
        chatId: TAB,
        closed: true,
        scope: { workspaceExternalId: PROJECT },
      },
    ]);
    expect(mockPlainReads).toEqual([]);
  });

  it("closes a task's first chat alone when the close is tab-scoped, as the REST DELETE's scope=tab does (CAN-6924)", async () => {
    const params = (action: Record<string, unknown>, revision?: 2) =>
      CORE_INSTRUCTION_DEFINITIONS['core.chat.delete'].params.safeParse({
        projectId: PROJECT,
        worktreeId: TASK,
        commandId: 'tab-scope',
        action: { type: 'chat.close_tab', tabId: TASK, ...action },
        _meta: { idempotencyKey: 'tab-scope' },
        ...(revision === undefined ? {} : { revision }),
      }).success;
    // Revision 2's, and only an archive.
    expect(params({ mode: 'archive', scope: 'tab' })).toBe(false);
    expect(params({ mode: 'discard', scope: 'tab' }, 2)).toBe(false);
    expect(params({ mode: 'archive', scope: 'tab' }, 2)).toBe(true);
    mockRow = root();
    expect(
      await remove({ mode: 'archive', scope: 'tab' }, 'tab-scope', {
        revision: 2,
      }),
    ).toMatchObject({
      ok: true,
      result: { outcome: 'applied', entityId: TASK },
    });
    // The tab close, which promotes a remaining tab, not the task's archive.
    expect(mockWrites).toEqual([
      {
        inReceipt: true,
        userId: 7,
        chatId: TASK,
        closed: true,
        scope: { workspaceExternalId: PROJECT },
      },
    ]);
  });

  it('closes the other tabs a concurrent close still names under the task it promoted away from', async () => {
    // The task's first tab closed first and promoted SUCCESSOR to lead the
    // task: its siblings now point at SUCCESSOR, and SUCCESSOR at nothing.
    // Closes already in flight still name TASK, as REST's scope=tab, which
    // names the chat alone, still closes them.
    const SUCCESSOR = '00000000-0000-4000-8000-0000000000b3';
    const tabClose = (tabId: string, key: string) =>
      remove({ tabId, mode: 'archive', scope: 'tab' }, key, { revision: 2 });
    mockRow = root({ externalId: TAB, taskChatExternalId: SUCCESSOR });
    expect(await tabClose(TAB, 'sibling')).toMatchObject({
      ok: true,
      result: { outcome: 'applied', entityId: TAB },
    });
    mockRow = root({ externalId: SUCCESSOR });
    expect(await tabClose(SUCCESSOR, 'successor')).toMatchObject({
      ok: true,
      result: { outcome: 'applied', entityId: SUCCESSOR },
    });
    expect(mockWrites).toEqual(
      [TAB, SUCCESSOR].map((chatId) => ({
        inReceipt: true,
        userId: 7,
        chatId,
        closed: true,
        scope: { workspaceExternalId: PROJECT },
      })),
    );
    // A close that is not tab-scoped still names the chat's own task.
    mockRow = root({ externalId: TAB, taskChatExternalId: SUCCESSOR });
    expect(
      await remove({ tabId: TAB, mode: 'archive' }, 'unscoped'),
    ).toMatchObject({ ok: false, error: { kind: 'not_found' } });
    expect(mockWrites).toHaveLength(2);
  });

  it("cleans up a replayed tab-scoped close at the chat's scope, as its first run did", async () => {
    mockRow = root();
    for (let run = 0; run < 2; run += 1)
      expect(
        await remove({ mode: 'archive', scope: 'tab' }, 'tab-replay', {
          revision: 2,
        }),
      ).toMatchObject({ ok: true, result: { outcome: 'applied' } });
    // The replay answers the stored receipt without its transaction, and its
    // cleanup still stops only the closed chat's delegates.
    expect(mockWrites).toHaveLength(1);
    expect(mockStops).toEqual([
      [7, TASK, 'chat'],
      [7, TASK, 'chat'],
    ]);
  });

  it('refuses what cloud chats do not serve, before any read or write', async () => {
    mockRow = root();
    const cases: readonly [
      Record<string, unknown>,
      Record<string, unknown>,
      string,
    ][] = [
      [{ mode: 'discard_empty' }, {}, 'action.mode'],
      [
        { mode: 'discard', replacementTabId: TAB },
        {},
        'action.replacementTabId',
      ],
      [{ mode: 'discard' }, { expectedRevision: 3 }, 'expectedRevision'],
    ];
    for (const [action, extra, field] of cases)
      expect(await remove(action, `refused-${field}`, extra)).toMatchObject({
        ok: false,
        error: {
          kind: 'capability_unavailable',
          details: { unsupported: [field] },
        },
      });
    const handler = WEB_CORE_CHAT_HANDLERS['core.chat.delete'];
    if (!handler) throw new Error('core.chat.delete is not registered');
    expect(
      await outcome(
        handler.handle({
          session: webCoreTestSession(7),
          params: {
            projectId: PROJECT,
            worktreeId: TASK,
            commandId: 'many',
            action: {
              type: 'chat.close_tabs',
              targets: [{ tabId: TASK, mode: 'discard' }],
            },
            _meta: { idempotencyKey: 'many' },
          },
        }),
      ),
    ).toMatchObject({
      ok: false,
      error: {
        kind: 'capability_unavailable',
        details: { unsupported: ['action.type'] },
      },
    });
    expect(mockPlainReads).toEqual([]);
    expect(mockTxReads).toEqual([]);
    expect(mockWrites).toEqual([]);
  });

  it("the web never calls the desktop's cloud task delete: its own Delete stays on the REST chat route (CAN-7052)", () => {
    // The shared cowork store's deleteTask and the desktop's deleteCloudTask
    // are desktop-only until the sidebar Delete lands there; no web module
    // names either.
    const root = path.resolve(__dirname, '../../..');
    const sourceFiles = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory())
          return /^(__|node_modules$|generated$)/.test(entry.name)
            ? []
            : sourceFiles(full);
        return /\.(ts|tsx|mjs|js)$/.test(entry.name) ? [full] : [];
      });
    expect(
      sourceFiles(root)
        .filter((file) =>
          /\b(deleteTask|deleteCloudTask)\b/.test(readFileSync(file, 'utf8')),
        )
        .map((file) => path.relative(root, file)),
    ).toEqual([]);
  });
});
