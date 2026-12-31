import {
  CORE_ARCHIVE_COMMAND_INSTRUCTION_DEFINITIONS,
  CORE_ARCHIVE_CONTAINER_LIST_SCHEMA_REVISION,
  CORE_ARCHIVE_DELETE_INSTRUCTION_DEFINITIONS,
  CORE_ARCHIVE_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import {
  CloudLifecycleConflictError,
  CloudNotFoundError,
} from '@/lib/cloud/cloud-errors';
import { CloudWorktreeError } from '@/lib/cloud/cloud-worktree-errors';
import {
  deleteWebCoreArchive,
  listWebCoreArchive,
  restoreWebCoreArchive,
  updateWebCoreArchive,
  type WebCoreArchiveDeps,
  type WebCoreArchiveTx,
} from '@/lib/web-core/archive';
import { outcome, webCoreTestSession } from './outcome';

jest.mock('server-only', () => ({}));

const SESSION = webCoreTestSession(7);
const PROJECT = '00000000-0000-4000-8000-0000000000a1';
const OTHER = '00000000-0000-4000-8000-0000000000a2';
const OLD_PROJECT = '00000000-0000-4000-8000-0000000000a3';
const TASK = '00000000-0000-4000-8000-0000000000b1';
const OLD_TASK = '00000000-0000-4000-8000-0000000000b2';
const WORKTREE = '00000000-0000-4000-8000-0000000000c1';
const ARCHIVED = Date.UTC(2026, 10, 1);
const EXPIRES = Date.UTC(2026, 10, 8);

const item = (
  externalId: string,
  title: string,
  inOld: boolean,
  state: 'archived' | 'deleted',
  revision: number,
) => ({
  externalId,
  title,
  workspaceExternalId: inOld ? OLD_PROJECT : PROJECT,
  workspaceName: inOld ? 'Old site' : 'Website',
  state,
  archivedAtMs: ARCHIVED,
  expiresAtMs: state === 'archived' ? null : EXPIRES,
  revision,
});
type Item = ReturnType<typeof item>;

function cloud() {
  const items: Record<'workspace' | 'chat' | 'worktree', Item[]> = {
    workspace: [item(OLD_PROJECT, 'Old site', true, 'deleted', 9)],
    chat: [
      item(TASK, 'Draft notes', false, 'archived', 2),
      item(OLD_TASK, '', true, 'deleted', 1),
    ],
    worktree: [item(WORKTREE, 'feature/x', false, 'deleted', 4)],
  };
  const receipts = new Map<string, unknown>();
  const writes: string[] = [];
  const checked: string[] = [];
  let inReceipt = false;
  let write: () => boolean = () => true;
  const TX = { receipt: 'open' };
  const retained = () => ({
    workspaces: items.workspace,
    chats: items.chat,
    worktrees: items.worktree.map(({ revision, ...rest }) => ({
      ...rest,
      lifecycleRevision: revision,
      worktreeState: 'ARCHIVED' as const,
      checkpointUnavailable: false,
      stateError: null,
    })),
  });
  const change = (
    [tx, userId, target, expected]: [
      unknown,
      number,
      { kind: keyof typeof items; externalId: string },
      number,
    ],
    to: 'active' | 'purged' | 'archived' | 'deleted',
  ): boolean => {
    if (tx !== TX || userId !== SESSION.user.id) throw new Error('not yours');
    if (!write()) return false;
    const kept = items[target.kind].filter(
      (each) =>
        each.externalId !== target.externalId || each.revision !== expected,
    );
    const [found] = items[target.kind].filter((each) => !kept.includes(each));
    writes.push(`${target.kind} ${found.title} ${to}`);
    if (to === 'archived' || to === 'deleted')
      kept.push({
        ...found,
        state: to,
        expiresAtMs: to === 'deleted' ? EXPIRES : null,
        revision: expected + 1,
      });
    items[target.kind] = kept;
    return true;
  };
  const deps: WebCoreArchiveDeps = {
    listRetained: async () => {
      if (inReceipt) throw new Error('read outside the receipt');
      return retained();
    },
    listRetainedIn: async (tx: unknown) => {
      if (tx !== TX) throw new Error('read outside the receipt');
      return retained();
    },
    setRetainedIn: async (tx, user, target, next, expected) =>
      change([tx, user, target, expected], next),
    restoreIn: async (...args) => change(args, 'active'),
    purgeIn: async (...args) => change(args, 'purged'),
    verifyRestoredWorktree: async (_user, id) => void checked.push(id),
    withTransactionalIdempotency: async (_who, operation, key, _asked, run) => {
      if (receipts.has(key)) return operation.result.parse(receipts.get(key));
      inReceipt = true;
      try {
        const result = await Reflect.apply(run, undefined, [TX]);
        receipts.set(key, result);
        return result;
      } finally {
        inReceipt = false;
      }
    },
  };
  let keys = 0;
  const meta = (key = `key-${(keys += 1)}`) => ({ idempotencyKey: key });
  return {
    writes,
    checked,
    onWrite: (next: () => boolean) => void (write = next),
    list: async (params: Parameters<typeof listWebCoreArchive>[1] = {}) =>
      CORE_ARCHIVE_QUERY_DEFINITIONS[
        'core.archive.container.list'
      ].result.parse(await listWebCoreArchive(SESSION, params, deps)),
    lock: async (
      id: string,
      locked: boolean,
      over: { expectedRevision?: number; workspaceId?: string } = {},
      key?: string,
    ) =>
      outcome(
        updateWebCoreArchive(
          SESSION,
          {
            workspaceId: PROJECT,
            archiveId: id,
            locked,
            ...over,
            _meta: meta(key),
          },
          deps,
        ),
      ),
    restore: async (
      archiveId: string,
      expectedRevision: number,
      over: Partial<Parameters<typeof restoreWebCoreArchive>[1]> = {},
      key?: string,
    ) =>
      outcome(
        restoreWebCoreArchive(
          SESSION,
          {
            archiveId,
            expectedRevision,
            destinationScope: { workspaceId: PROJECT },
            conflictPolicy: 'fail',
            ...over,
            _meta: meta(key),
          },
          deps,
        ).then((answer) =>
          CORE_ARCHIVE_COMMAND_INSTRUCTION_DEFINITIONS[
            'core.archive.container.restore'
          ].result.parse(answer),
        ),
      ),
    remove: async (
      archiveId: string,
      expectedRevision: number,
      key?: string,
      workspaceId = PROJECT,
    ) =>
      outcome(
        deleteWebCoreArchive(
          SESSION,
          { workspaceId, archiveId, expectedRevision, _meta: meta(key) },
          deps,
        ).then((answer) =>
          CORE_ARCHIVE_DELETE_INSTRUCTION_DEFINITIONS[
            'core.archive.container.delete'
          ].result.parse(answer),
        ),
      ),
  };
}

const idIn = async (web: ReturnType<typeof cloud>, name: string) => {
  const { containers } = await web.list();
  const found = containers.find((container) => container.name === name);
  if (!found) throw new Error(`no ${name}`);
  return found.archiveId;
};
const refusal = (kind: string, code?: string) => ({
  ok: false,
  error: { kind, ...(code && { code: `core.archive.${code}` }) },
});
const CONFLICT = refusal('conflict', 'revisionConflict');
const NOT_FOUND = refusal('not_found', 'container.notFound');

describe('the archive list', () => {
  it('shows archived items and the Trash with where they came from and when they go', async () => {
    const { workspaceId, containers } = await cloud().list();
    expect(workspaceId).toBeNull();
    const archivedAt = new Date(ARCHIVED).toISOString();
    const trashed = {
      locked: false,
      lockedAt: null,
      archivedAt,
      expiresAt: new Date(EXPIRES).toISOString(),
    };
    expect(containers).toMatchObject([
      {
        kind: 'workspace',
        name: 'Old site',
        workspaceId: OLD_PROJECT,
        workspaceName: 'Old site',
        revision: 9,
        ...trashed,
        scope: { workspaceId: OLD_PROJECT },
      },
      {
        kind: 'work-entry',
        name: 'Draft notes',
        workspaceId: PROJECT,
        workspaceName: 'Website',
        revision: 2,
        locked: true,
        lockedAt: archivedAt,
        expiresAt: null,
        scope: { workspaceId: PROJECT, chatId: TASK },
      },
      { kind: 'work-entry', scope: { chatId: OLD_TASK } },
      {
        kind: 'worktree',
        name: 'feature/x',
        revision: 4,
        ...trashed,
        checkpointUnavailable: false,
        scope: { workspaceId: PROJECT, worktreeId: WORKTREE },
      },
    ]);
    expect(new Set(containers.map((each) => each.archiveId)).size).toBe(4);
  });

  it('leaves naming an untitled task to clients that can', async () => {
    const { list } = cloud();
    const revision = CORE_ARCHIVE_CONTAINER_LIST_SCHEMA_REVISION;
    expect((await list()).containers[2].name).toBe('Untitled chat');
    expect((await list({ revision })).containers[2].name).toBe('');
  });

  it('shows one project when asked for it', async () => {
    const { list } = cloud();
    const one = await list({ workspaceId: PROJECT });
    expect(one.workspaceId).toBe(PROJECT);
    expect(one.containers.map((each) => each.name)).toEqual([
      'Draft notes',
      'feature/x',
    ]);
    expect((await list({ workspaceId: OTHER })).containers).toEqual([]);
    expect(await outcome(list({ workspaceId: 'x' }))).toMatchObject(
      refusal('invalid_argument', 'workspace.invalid'),
    );
  });
});

describe('moving between Archived and the Trash', () => {
  it('moves each kind of item once, and a repeated request answers the same', async () => {
    const web = cloud();
    const task = await idIn(web, 'Draft notes');
    const first = await web.lock(task, false, {}, 'once');
    expect(first).toMatchObject({
      ok: true,
      result: {
        container: {
          archiveId: task,
          locked: false,
          lockedAt: null,
          expiresAt: new Date(EXPIRES).toISOString(),
        },
      },
    });
    expect(await web.lock(task, false, {}, 'once')).toEqual(first);
    await web.lock(await idIn(web, 'feature/x'), true, { expectedRevision: 4 });
    await web.lock(await idIn(web, 'Old site'), true, {
      workspaceId: OLD_PROJECT,
    });
    expect(web.writes).toEqual([
      'chat Draft notes deleted',
      'worktree feature/x archived',
      'workspace Old site archived',
    ]);
  });

  it('changes nothing for an item already there, unless the caller saw an older one', async () => {
    const web = cloud();
    const worktree = await idIn(web, 'feature/x');
    for (const expectedRevision of [undefined, 4])
      expect(
        await web.lock(worktree, false, { expectedRevision }),
      ).toMatchObject({ ok: true, result: { container: { revision: 4 } } });
    expect(
      await web.lock(worktree, false, { expectedRevision: 3 }),
    ).toMatchObject(CONFLICT);
    expect(web.writes).toEqual([]);
  });
});

it('restores each kind in its own project once, and checks a restored worktree', async () => {
  const web = cloud();
  const worktree = await idIn(web, 'feature/x');
  const restored = [
    await web.restore(await idIn(web, 'Draft notes'), 2),
    await web.restore(worktree, 4, {}, 'once'),
    await web.restore(await idIn(web, 'Old site'), 9, {
      destinationScope: { workspaceId: OLD_PROJECT },
    }),
  ];
  expect(restored).toMatchObject(
    [
      { workspaceId: PROJECT, chatId: TASK },
      { workspaceId: PROJECT, worktreeId: WORKTREE },
      { workspaceId: OLD_PROJECT },
    ].map((restoredScope) => ({
      ok: true,
      result: {
        operation: {
          kind: 'core.archive.container.restore',
          status: 'completed',
        },
        restoredScope,
      },
    })),
  );
  const operations = restored.map(
    (each) => each.ok && each.result.operation.operationId,
  );
  expect(new Set(operations).size).toBe(3);
  expect(await web.restore(worktree, 4, {}, 'once')).toEqual(restored[1]);
  expect(web.writes).toEqual([
    'chat Draft notes active',
    'worktree feature/x active',
    'workspace Old site active',
  ]);
  expect(web.checked).toEqual([WORKTREE]);
});

it('restores nothing into another place, over a name clash, or before its project', async () => {
  const web = cloud();
  const task = await idIn(web, 'Draft notes');
  const unavailable = refusal('capability_unavailable');
  const attempts: [Parameters<typeof web.restore>, object][] = [
    [[task, 2, { conflictPolicy: 'rename' }], unavailable],
    [[task, 2, { destinationScope: { workspaceId: OTHER } }], unavailable],
    [
      [task, 2, { destinationScope: { workspaceId: PROJECT, chatId: TASK } }],
      unavailable,
    ],
    [[task, 2, { destinationScope: {} }], unavailable],
    [[TASK, 2], refusal('not_found')],
    [[task, 1], CONFLICT],
    [
      [
        await idIn(web, 'Untitled chat'),
        1,
        { destinationScope: { workspaceId: OLD_PROJECT } },
      ],
      refusal('failed_precondition'),
    ],
  ];
  for (const [attempt, refused] of attempts)
    expect(await web.restore(...attempt)).toMatchObject(refused);
  expect(web.writes).toEqual([]);
});

it('deletes for good once, only from the Trash and only as the caller saw it', async () => {
  const web = cloud();
  const worktree = await idIn(web, 'feature/x');
  expect(await web.remove(await idIn(web, 'Draft notes'), 2)).toMatchObject(
    refusal('failed_precondition', 'locked'),
  );
  expect(await web.remove(worktree, 3)).toMatchObject(CONFLICT);
  expect(web.writes).toEqual([]);
  const first = await web.remove(worktree, 4, 'once');
  expect(first).toEqual({
    ok: true,
    result: { archiveId: worktree, deleted: true, revision: 4 },
  });
  expect(await web.remove(worktree, 4, 'once')).toEqual(first);
  expect(web.writes).toEqual(['worktree feature/x purged']);
});

it('finds nothing under an unlisted id or another project', async () => {
  const web = cloud();
  const task = await idIn(web, 'Draft notes');
  const worktree = await idIn(web, 'feature/x');
  for (const id of [TASK, 'work-entry:x', task.replace(TASK, OTHER)])
    expect(await web.lock(id, false)).toMatchObject(NOT_FOUND);
  expect(await web.lock(task, false, { workspaceId: OTHER })).toMatchObject(
    NOT_FOUND,
  );
  expect(await web.remove(WORKTREE, 4)).toMatchObject(NOT_FOUND);
  expect(await web.remove(worktree, 4, undefined, OTHER)).toMatchObject(
    NOT_FOUND,
  );
  expect(web.writes).toEqual([]);
});

it.each<[string, Error, object]>([
  [
    'its worktree changed',
    new CloudWorktreeError('cloud-worktree-changed'),
    CONFLICT,
  ],
  ['its state changed', new CloudLifecycleConflictError('changed'), CONFLICT],
  ['it is gone', new CloudNotFoundError('gone'), refusal('not_found')],
])('says so when %s before the write', async (_what, error, refused) => {
  const web = cloud();
  const worktree = await idIn(web, 'feature/x');
  web.onWrite(() => {
    throw error;
  });
  expect(await web.lock(worktree, true)).toMatchObject(refused);
  expect(await web.remove(worktree, 4)).toMatchObject(refused);
  expect(await web.restore(worktree, 4)).toMatchObject(refused);
});

it('never claims a move or deletion that another change beat', async () => {
  const web = cloud();
  const worktree = await idIn(web, 'feature/x');
  web.onWrite(() => false);
  expect(await web.lock(worktree, true)).toMatchObject(CONFLICT);
  expect(await web.remove(worktree, 4)).toMatchObject(CONFLICT);
});
