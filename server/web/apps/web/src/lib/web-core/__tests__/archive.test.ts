import {
  CORE_ARCHIVE_COMMAND_INSTRUCTION_DEFINITIONS,
  CORE_ARCHIVE_DELETE_INSTRUCTION_DEFINITIONS,
  CORE_ARCHIVE_CONTAINER_LIST_SCHEMA_REVISION,
  CORE_ARCHIVE_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import {
  CloudLifecycleConflictError,
  CloudNotFoundError,
} from '@/lib/cloud/cloud-errors';
import type { CloudRetainedItems } from '@/lib/cloud/cloud-lifecycle-service';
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
const RETAINED_PROJECT = '00000000-0000-4000-8000-0000000000a3';
const TASK = '00000000-0000-4000-8000-0000000000b1';
const WORKTREE = '00000000-0000-4000-8000-0000000000c1';
const ARCHIVED_AT = Date.UTC(2026, 10, 1);
const EXPIRES_AT = Date.UTC(2026, 10, 8);

/** One locked task, one Trash worktree, one retained project. */
function retained(): CloudRetainedItems {
  return {
    workspaces: [
      {
        externalId: RETAINED_PROJECT,
        title: 'Old site',
        workspaceExternalId: RETAINED_PROJECT,
        workspaceName: 'Old site',
        state: 'deleted',
        archivedAtMs: ARCHIVED_AT,
        expiresAtMs: EXPIRES_AT,
        revision: 9,
      },
    ],
    chats: [
      {
        externalId: TASK,
        title: 'Draft notes',
        workspaceExternalId: PROJECT,
        workspaceName: 'Website',
        state: 'archived',
        archivedAtMs: ARCHIVED_AT,
        expiresAtMs: null,
        revision: 2,
      },
    ],
    worktrees: [
      {
        externalId: WORKTREE,
        title: 'feature/x',
        workspaceExternalId: PROJECT,
        workspaceName: 'Website',
        state: 'deleted',
        archivedAtMs: ARCHIVED_AT,
        expiresAtMs: EXPIRES_AT,
        lifecycleRevision: 4,
        worktreeState: 'ARCHIVED',
        checkpointUnavailable: false,
        stateError: null,
      },
    ],
  };
}

/** The transaction the receipt commits in; every read and write must use it. */
const TX = { receipt: 'transaction' } as unknown as WebCoreArchiveTx;

interface Fake {
  readonly deps: WebCoreArchiveDeps;
  readonly writes: unknown[];
  readonly verified: string[];
  items: CloudRetainedItems;
}

/** Cloud services over `retained()`, and a keyed store that replays by key. */
function fake(): Fake {
  const writes: unknown[] = [];
  const verified: string[] = [];
  const committed = new Map<string, unknown>();
  const inReceipt = (tx: WebCoreArchiveTx): void => {
    if (tx !== TX) throw new Error('read or write outside the receipt');
  };
  const state: Fake = {
    writes,
    verified,
    items: retained(),
    deps: {
      listRetained: async () => state.items,
      listRetainedIn: async (tx) => {
        inReceipt(tx);
        return state.items;
      },
      restoreIn: async (tx, userId, target, expectedRevision) => {
        inReceipt(tx);
        writes.push({ restore: target, userId, expectedRevision });
      },
      purgeIn: async (tx, userId, target, expectedRevision) => {
        inReceipt(tx);
        writes.push({ purge: target, userId, expectedRevision });
        return true;
      },
      verifyRestoredWorktree: async (_userId, worktreeId) => {
        verified.push(worktreeId);
      },
      withTransactionalIdempotency: async (
        _session,
        operation,
        key,
        _params,
        run,
      ) => {
        if (committed.has(key))
          return operation.result.parse(committed.get(key));
        const result = await run(TX);
        committed.set(key, result);
        return result;
      },
      setRetainedIn: async (tx, userId, target, next, expectedRevision) => {
        inReceipt(tx);
        writes.push({ set: target, userId, next, expectedRevision });
        return true;
      },
    },
  };
  return state;
}

const listed = async (deps: WebCoreArchiveDeps, workspaceId?: string) =>
  CORE_ARCHIVE_QUERY_DEFINITIONS['core.archive.container.list'].result.parse(
    await listWebCoreArchive(
      SESSION,
      workspaceId === undefined ? {} : { workspaceId },
      deps,
    ),
  );

const meta = (key: string) => ({ idempotencyKey: key });

describe('core.archive on the web core (CAN-6109)', () => {
  it("lists every retained item of the caller's projects as archive containers", async () => {
    const { deps } = fake();
    const all = await listed(deps);
    expect(all.workspaceId).toBeNull();
    expect(all.containers).toEqual([
      expect.objectContaining({
        kind: 'workspace',
        workspaceId: RETAINED_PROJECT,
        workspaceName: 'Old site',
        name: 'Old site',
        revision: 9,
        locked: false,
        lockedAt: null,
        archivedAt: new Date(ARCHIVED_AT).toISOString(),
        expiresAt: new Date(EXPIRES_AT).toISOString(),
        // The item's own ids, so a client never parses the archive id.
        scope: { workspaceId: RETAINED_PROJECT },
      }),
      expect.objectContaining({
        kind: 'work-entry',
        workspaceId: PROJECT,
        workspaceName: 'Website',
        name: 'Draft notes',
        revision: 2,
        // Archived: kept indefinitely.
        locked: true,
        lockedAt: new Date(ARCHIVED_AT).toISOString(),
        expiresAt: null,
        scope: { workspaceId: PROJECT, chatId: TASK },
      }),
      expect.objectContaining({
        kind: 'worktree',
        workspaceId: PROJECT,
        name: 'feature/x',
        revision: 4,
        locked: false,
        expiresAt: new Date(EXPIRES_AT).toISOString(),
        checkpointUnavailable: false,
        scope: { workspaceId: PROJECT, worktreeId: WORKTREE },
      }),
    ]);
    // Every archive id is distinct, and none is a bare cloud id.
    const ids = all.containers.map((container) => container.archiveId);
    expect(new Set(ids).size).toBe(3);
    expect(ids).not.toContain(TASK);
  });

  // CAN-6792: an untitled task. Only a caller that asks for revision 2 gets
  // its empty name; one that doesn't still reads the old placeholder.
  it('names an untitled task "Untitled chat" unless the caller asks for revision 2', async () => {
    const cloud = fake();
    cloud.items = {
      ...cloud.items,
      chats: cloud.items.chats.map((chat) => ({ ...chat, title: '' })),
    };
    const { deps } = cloud;
    const task = async (
      revision?: typeof CORE_ARCHIVE_CONTAINER_LIST_SCHEMA_REVISION,
    ) =>
      CORE_ARCHIVE_QUERY_DEFINITIONS['core.archive.container.list'].result
        .parse(
          await listWebCoreArchive(
            SESSION,
            revision === undefined ? {} : { revision },
            deps,
          ),
        )
        .containers.find((container) => container.kind === 'work-entry');
    expect((await task())?.name).toBe('Untitled chat');
    expect(
      (await task(CORE_ARCHIVE_CONTAINER_LIST_SCHEMA_REVISION))?.name,
    ).toBe('');
  });

  it('lists one project when named, and refuses a malformed project id', async () => {
    const { deps } = fake();
    const one = await listed(deps, PROJECT);
    expect(one.workspaceId).toBe(PROJECT);
    expect(one.containers.map((container) => container.kind)).toEqual([
      'work-entry',
      'worktree',
    ]);
    expect((await listed(deps, OTHER)).containers).toEqual([]);
    expect(
      await outcome(listWebCoreArchive(SESSION, { workspaceId: 'x' }, deps)),
    ).toMatchObject({
      ok: false,
      error: {
        kind: 'invalid_argument',
        code: 'core.archive.workspace.invalid',
      },
    });
  });

  it('locks into Archived and unlocks into the Trash, comparing the listed revision', async () => {
    const fakeCloud = fake();
    const { deps, writes } = fakeCloud;
    const containers = (await listed(deps)).containers;
    const id = (kind: string): string => {
      const found = containers.find((container) => container.kind === kind);
      if (!found) throw new Error(`no ${kind}`);
      return found.archiveId;
    };
    await updateWebCoreArchive(
      SESSION,
      {
        workspaceId: PROJECT,
        archiveId: id('work-entry'),
        locked: false,
        _meta: meta('unlock-task'),
      },
      deps,
    );
    await updateWebCoreArchive(
      SESSION,
      {
        workspaceId: PROJECT,
        archiveId: id('worktree'),
        locked: true,
        expectedRevision: 4,
        _meta: meta('lock-worktree'),
      },
      deps,
    );
    await updateWebCoreArchive(
      SESSION,
      {
        workspaceId: RETAINED_PROJECT,
        archiveId: id('workspace'),
        locked: true,
        _meta: meta('lock-project'),
      },
      deps,
    );
    // Without a caller revision, the listed one fences the write, so an item
    // restored in between is never archived again.
    expect(writes).toEqual([
      {
        set: { kind: 'chat', externalId: TASK },
        userId: 7,
        next: 'deleted',
        expectedRevision: 2,
      },
      {
        set: { kind: 'worktree', externalId: WORKTREE },
        userId: 7,
        next: 'archived',
        expectedRevision: 4,
      },
      {
        set: { kind: 'workspace', externalId: RETAINED_PROJECT },
        userId: 7,
        next: 'archived',
        expectedRevision: 9,
      },
    ]);
  });

  it('answers the container after the change, and a repeat of the key replays it', async () => {
    const fakeCloud = fake();
    const { writes } = fakeCloud;
    const task = (await listed(fakeCloud.deps)).containers[1];
    if (!task) throw new Error('no task');
    const params = {
      workspaceId: PROJECT,
      archiveId: task.archiveId,
      locked: false,
      _meta: meta('unlock'),
    };
    const deps: WebCoreArchiveDeps = {
      ...fakeCloud.deps,
      setRetainedIn: async (_tx, _userId, target, next, expectedRevision) => {
        writes.push({ target, next, expectedRevision });
        fakeCloud.items = {
          ...fakeCloud.items,
          chats: fakeCloud.items.chats.map((chat) => ({
            ...chat,
            state: 'deleted',
            expiresAtMs: EXPIRES_AT,
          })),
        };
        return true;
      },
    };
    const first = await updateWebCoreArchive(SESSION, params, deps);
    expect(first.container).toMatchObject({
      archiveId: task.archiveId,
      locked: false,
      lockedAt: null,
      expiresAt: new Date(EXPIRES_AT).toISOString(),
    });
    expect(await updateWebCoreArchive(SESSION, params, deps)).toEqual(first);
    expect(writes).toHaveLength(1);
  });

  it('answers a conflict when another change lands between its read and its write', async () => {
    const fakeCloud = fake();
    const task = (await listed(fakeCloud.deps)).containers[1];
    if (!task) throw new Error('no task');
    // Another tab unlocks the Archived task (revision 2 → 3) after this
    // call reads it: under the lock it is already in the Trash, so the
    // lifecycle service writes nothing.
    const deps: WebCoreArchiveDeps = {
      ...fakeCloud.deps,
      setRetainedIn: async () => {
        fakeCloud.items = {
          ...fakeCloud.items,
          chats: fakeCloud.items.chats.map((chat) => ({
            ...chat,
            state: 'deleted',
            expiresAtMs: EXPIRES_AT,
            revision: 3,
          })),
        };
        return false;
      },
    };
    // The page's permanent delete would go on at revision 3, one it never saw.
    expect(
      await outcome(
        updateWebCoreArchive(
          SESSION,
          {
            workspaceId: PROJECT,
            archiveId: task.archiveId,
            locked: false,
            expectedRevision: 2,
            _meta: meta('raced'),
          },
          deps,
        ),
      ),
    ).toMatchObject({
      ok: false,
      error: { kind: 'conflict', code: 'core.archive.revisionConflict' },
    });
  });

  it('refuses a container it does not list, or of another project, before any write', async () => {
    const { deps, writes } = fake();
    const task = (await listed(deps)).containers[1];
    if (!task) throw new Error('no task');
    const notFound = {
      ok: false,
      error: { kind: 'not_found', code: 'core.archive.container.notFound' },
    };
    for (const params of [
      { workspaceId: OTHER, archiveId: task.archiveId },
      { workspaceId: PROJECT, archiveId: TASK },
      { workspaceId: PROJECT, archiveId: 'work-entry:not-a-uuid' },
      // An active item is not in the archive: update never archives it.
      {
        workspaceId: PROJECT,
        archiveId: task.archiveId.replace(TASK, OTHER),
      },
    ])
      expect(
        await outcome(
          updateWebCoreArchive(
            SESSION,
            { ...params, locked: true, _meta: meta(params.archiveId) },
            deps,
          ),
        ),
      ).toMatchObject(notFound);
    expect(writes).toEqual([]);
  });

  it('answers an item already in the asked state without a write, unless the caller saw an older revision', async () => {
    const { deps, writes } = fake();
    // The Trash worktree, now at revision 4.
    const worktree = (await listed(deps)).containers[2];
    if (!worktree) throw new Error('no worktree');
    const unlock = (key: string, expectedRevision?: number) =>
      updateWebCoreArchive(
        SESSION,
        {
          workspaceId: PROJECT,
          archiveId: worktree.archiveId,
          locked: false,
          ...(expectedRevision === undefined ? {} : { expectedRevision }),
          _meta: meta(key),
        },
        deps,
      );
    expect((await unlock('unchecked')).container).toEqual(worktree);
    expect((await unlock('current', 4)).container).toEqual(worktree);
    // A stale row: listed Archived at revision 3, since moved to the Trash
    // elsewhere. Its unlock is a conflict, so the page's permanent delete
    // (unlock, then delete at the revision answered) never runs.
    expect(await outcome(unlock('stale', 3))).toMatchObject({
      ok: false,
      error: { kind: 'conflict', code: 'core.archive.revisionConflict' },
    });
    expect(writes).toEqual([]);
  });

  it('answers a stale revision as a revision conflict and a vanished item as not found', async () => {
    const { deps } = fake();
    const refusing = (error: Error): WebCoreArchiveDeps => ({
      ...deps,
      setRetainedIn: async () => {
        throw error;
      },
    });
    const worktree = (await listed(deps)).containers[2];
    if (!worktree) throw new Error('no worktree');
    const params = (key: string) => ({
      workspaceId: PROJECT,
      archiveId: worktree.archiveId,
      locked: true,
      _meta: meta(key),
    });
    expect(
      await outcome(
        updateWebCoreArchive(
          SESSION,
          { ...params('stale'), expectedRevision: 3 },
          deps,
        ),
      ),
    ).toMatchObject({
      ok: false,
      error: { kind: 'conflict', code: 'core.archive.revisionConflict' },
    });
    expect(
      await outcome(
        updateWebCoreArchive(
          SESSION,
          params('changed'),
          refusing(new CloudWorktreeError('cloud-worktree-changed')),
        ),
      ),
    ).toMatchObject({
      ok: false,
      error: { kind: 'conflict', code: 'core.archive.revisionConflict' },
    });
    expect(
      await outcome(
        updateWebCoreArchive(
          SESSION,
          params('conflict'),
          refusing(new CloudLifecycleConflictError('worktree changed')),
        ),
      ),
    ).toMatchObject({
      ok: false,
      error: { kind: 'conflict', code: 'core.archive.revisionConflict' },
    });
    expect(
      await outcome(
        updateWebCoreArchive(
          SESSION,
          params('gone'),
          refusing(new CloudNotFoundError('worktree not found')),
        ),
      ),
    ).toMatchObject({
      ok: false,
      error: { kind: 'not_found', code: 'core.archive.container.notFound' },
    });
  });
});

const restoreResult =
  CORE_ARCHIVE_COMMAND_INSTRUCTION_DEFINITIONS['core.archive.container.restore']
    .result;
const deleteResult =
  CORE_ARCHIVE_DELETE_INSTRUCTION_DEFINITIONS['core.archive.container.delete']
    .result;

/** The listed container of `kind`, from the account-wide list. */
async function containerOf(deps: WebCoreArchiveDeps, kind: string) {
  const found = (await listed(deps)).containers.find(
    (container) => container.kind === kind,
  );
  if (!found) throw new Error(`no ${kind}`);
  return found;
}

/** Fails the test if a read leaves the receipt transaction. */
const txOnly = (deps: WebCoreArchiveDeps): WebCoreArchiveDeps => ({
  ...deps,
  listRetained: async () => {
    throw new Error('read outside the receipt transaction');
  },
});

describe('core.archive restore and delete on the web core (CAN-6109)', () => {
  it('restores each kind in place in the receipt transaction, comparing its revision', async () => {
    const cloud = fake();
    const task = await containerOf(cloud.deps, 'work-entry');
    const worktree = await containerOf(cloud.deps, 'worktree');
    const project = await containerOf(cloud.deps, 'workspace');
    const deps = txOnly(cloud.deps);
    const restore = (
      archiveId: string,
      workspaceId: string,
      expectedRevision: number,
      key: string,
    ) =>
      restoreWebCoreArchive(
        SESSION,
        {
          archiveId,
          expectedRevision,
          destinationScope: { workspaceId },
          conflictPolicy: 'fail',
          _meta: meta(key),
        },
        deps,
      ).then((answer) => restoreResult.parse(answer));
    const restoredTask = await restore(task.archiveId, PROJECT, 2, 'r-task');
    const restoredWorktree = await restore(
      worktree.archiveId,
      PROJECT,
      4,
      'r-worktree',
    );
    const restoredProject = await restore(
      project.archiveId,
      RETAINED_PROJECT,
      9,
      'r-project',
    );
    expect(cloud.writes).toEqual([
      {
        restore: { kind: 'chat', externalId: TASK },
        userId: 7,
        expectedRevision: 2,
      },
      {
        restore: { kind: 'worktree', externalId: WORKTREE },
        userId: 7,
        expectedRevision: 4,
      },
      {
        restore: { kind: 'workspace', externalId: RETAINED_PROJECT },
        userId: 7,
        expectedRevision: 9,
      },
    ]);
    expect(restoredTask).toMatchObject({
      operation: {
        kind: 'core.archive.container.restore',
        status: 'completed',
      },
      restoredScope: { workspaceId: PROJECT, chatId: TASK },
    });
    expect(restoredWorktree.restoredScope).toEqual({
      workspaceId: PROJECT,
      worktreeId: WORKTREE,
    });
    expect(restoredProject.restoredScope).toEqual({
      workspaceId: RETAINED_PROJECT,
    });
    // A derived id: stable for the key, distinct across keys.
    expect(restoredTask.operation.operationId).not.toBe(
      restoredWorktree.operation.operationId,
    );
    // The sandbox check runs after the restore commits, for a worktree only.
    expect(cloud.verified).toEqual([WORKTREE]);
  });

  it('replays a restore by its key without restoring or checking again', async () => {
    const cloud = fake();
    const worktree = await containerOf(cloud.deps, 'worktree');
    const params = {
      archiveId: worktree.archiveId,
      expectedRevision: 4,
      destinationScope: { workspaceId: PROJECT },
      conflictPolicy: 'fail' as const,
      _meta: meta('restore-once'),
    };
    const first = await restoreWebCoreArchive(SESSION, params, cloud.deps);
    // Gone from the archive once restored: only the receipt can answer.
    cloud.items = { ...cloud.items, worktrees: [] };
    expect(await restoreWebCoreArchive(SESSION, params, cloud.deps)).toEqual(
      first,
    );
    expect(cloud.writes).toHaveLength(1);
    expect(cloud.verified).toEqual([WORKTREE]);
  });

  it('refuses a restore it cannot do in place, before any write', async () => {
    const cloud = fake();
    const task = await containerOf(cloud.deps, 'work-entry');
    // A task beneath the retained project: the project comes back first.
    cloud.items = {
      ...cloud.items,
      chats: [
        ...cloud.items.chats,
        {
          externalId: OTHER,
          title: 'Under the old site',
          workspaceExternalId: RETAINED_PROJECT,
          workspaceName: 'Old site',
          state: 'deleted',
          archivedAtMs: ARCHIVED_AT,
          expiresAtMs: EXPIRES_AT,
          revision: 1,
        },
      ],
    };
    const child = (await listed(cloud.deps)).containers.find(
      (container) => container.name === 'Under the old site',
    );
    if (!child) throw new Error('no child');
    const base = {
      archiveId: task.archiveId,
      expectedRevision: 2,
      destinationScope: { workspaceId: PROJECT },
      conflictPolicy: 'fail' as const,
    };
    const cases = [
      [
        { ...base, conflictPolicy: 'rename' as const },
        { kind: 'capability_unavailable' },
      ],
      [
        { ...base, destinationScope: { workspaceId: OTHER } },
        { kind: 'capability_unavailable' },
      ],
      [
        { ...base, destinationScope: { workspaceId: PROJECT, chatId: TASK } },
        { kind: 'capability_unavailable' },
      ],
      [{ ...base, destinationScope: {} }, { kind: 'capability_unavailable' }],
      [{ ...base, archiveId: TASK }, { kind: 'not_found' }],
      [
        { ...base, expectedRevision: 1 },
        { kind: 'conflict', code: 'core.archive.revisionConflict' },
      ],
      [
        {
          ...base,
          archiveId: child.archiveId,
          expectedRevision: 1,
          destinationScope: { workspaceId: RETAINED_PROJECT },
        },
        { kind: 'failed_precondition' },
      ],
    ] as const;
    for (const [params, error] of cases)
      expect(
        await outcome(
          restoreWebCoreArchive(
            SESSION,
            { ...params, _meta: meta(JSON.stringify(params)) },
            cloud.deps,
          ),
        ),
      ).toMatchObject({ ok: false, error });
    expect(cloud.writes).toEqual([]);
    // Purged between the read and its lock: the same code-free not found,
    // since the restore declares no container code.
    const raced = await outcome(
      restoreWebCoreArchive(
        SESSION,
        { ...base, _meta: meta('raced') },
        {
          ...cloud.deps,
          restoreIn: async () => {
            throw new CloudNotFoundError('chat not found');
          },
        },
      ),
    );
    expect(raced).toMatchObject({ ok: false, error: { kind: 'not_found' } });
    expect(raced.ok ? null : raced.error.code).toBeUndefined();
  });

  it('deletes a Trash item in the receipt transaction, and a same-key retry never purges again', async () => {
    const cloud = fake();
    const worktree = await containerOf(cloud.deps, 'worktree');
    const deps = txOnly(cloud.deps);
    const params = {
      workspaceId: PROJECT,
      archiveId: worktree.archiveId,
      expectedRevision: 4,
      _meta: meta('purge'),
    };
    const first = deleteResult.parse(
      await deleteWebCoreArchive(SESSION, params, deps),
    );
    expect(first).toEqual({
      archiveId: worktree.archiveId,
      deleted: true,
      revision: 4,
    });
    expect(cloud.writes).toEqual([
      {
        purge: { kind: 'worktree', externalId: WORKTREE },
        userId: 7,
        expectedRevision: 4,
      },
    ]);
    // Restored and deleted again since: the same key still answers the
    // first delete and never purges the item now in the Trash.
    expect(await deleteWebCoreArchive(SESSION, params, deps)).toEqual(first);
    expect(cloud.writes).toHaveLength(1);
  });

  it('refuses to delete a locked, stale, changed or unlisted container', async () => {
    const cloud = fake();
    const task = await containerOf(cloud.deps, 'work-entry');
    const worktree = await containerOf(cloud.deps, 'worktree');
    const del = (
      archiveId: string,
      expectedRevision: number,
      key: string,
      deps = cloud.deps,
    ) =>
      outcome(
        deleteWebCoreArchive(
          SESSION,
          {
            workspaceId: PROJECT,
            archiveId,
            expectedRevision,
            _meta: meta(key),
          },
          deps,
        ),
      );
    expect(await del(task.archiveId, 2, 'locked')).toMatchObject({
      ok: false,
      error: { kind: 'failed_precondition', code: 'core.archive.locked' },
    });
    expect(await del(worktree.archiveId, 3, 'stale')).toMatchObject({
      ok: false,
      error: { kind: 'conflict', code: 'core.archive.revisionConflict' },
    });
    expect(await del(TASK, 2, 'unlisted')).toMatchObject({
      ok: false,
      error: { kind: 'not_found', code: 'core.archive.container.notFound' },
    });
    expect(cloud.writes).toEqual([]);
    // Changed under the lock after the read: nothing purged, reread.
    expect(
      await del(worktree.archiveId, 4, 'changed', {
        ...cloud.deps,
        purgeIn: async () => false,
      }),
    ).toMatchObject({
      ok: false,
      error: { kind: 'conflict', code: 'core.archive.revisionConflict' },
    });
    expect(
      await del(worktree.archiveId, 4, 'raced', {
        ...cloud.deps,
        purgeIn: async () => {
          throw new CloudLifecycleConflictError('worktree changed');
        },
      }),
    ).toMatchObject({
      ok: false,
      error: { kind: 'conflict', code: 'core.archive.revisionConflict' },
    });
  });
});
