import { CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS } from '@canopy/protocol/canopy-core';
import { CloudLifecycleConflictError } from '@/lib/cloud/cloud-errors';
import { CloudWorktreeError } from '@/lib/cloud/cloud-worktree-errors';
import {
  deleteWebCoreWorkspace,
  type WebCoreWorkspaceLifecycleDeps,
} from '@/lib/web-core/workspace-lifecycle';
import { outcome, webCoreTestSession } from './outcome';

jest.mock('server-only', () => ({}));

// core.workspace.delete on the web core (CAN-6109 PR 5): delete moves a
// project to the Trash, and archive mode keeps it Archived, each as one
// lifecycle transition fenced by the project's revision.

const SESSION = webCoreTestSession(7);
const PROJECT = '00000000-0000-4000-8000-0000000000a1';
const deleteResult =
  CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS['core.workspace.delete']
    .result;

interface Fake {
  readonly deps: WebCoreWorkspaceLifecycleDeps;
  readonly writes: unknown[];
}

/** A keyed store that replays by key, and a lifecycle service that records. */
function fake(refusal?: Error): Fake {
  const writes: unknown[] = [];
  const receipts = new Map<string, unknown>();
  const deps = {
    retainWorkspace: async (
      userId: number,
      workspaceId: string,
      state: string,
      expectedRevision: number,
    ) => {
      if (refusal) throw refusal;
      writes.push({ userId, workspaceId, state, expectedRevision });
    },
    withIdempotency: async (
      _session: unknown,
      operation: { readonly result: { parse: (value: unknown) => unknown } },
      key: string,
      _params: unknown,
      run: () => Promise<unknown>,
    ) => {
      if (receipts.has(key)) return operation.result.parse(receipts.get(key));
      const result = await run();
      receipts.set(key, result);
      return result;
    },
  } as unknown as WebCoreWorkspaceLifecycleDeps;
  return { deps, writes };
}

const params = (
  key: string,
  extra: Record<string, unknown> = {},
): Parameters<typeof deleteWebCoreWorkspace>[1] => ({
  workspaceId: PROJECT,
  expectedRevision: 4,
  _meta: { idempotencyKey: key },
  ...extra,
});

describe('core.workspace.delete on the web core (CAN-6109)', () => {
  it('archives a project in one transition fenced by its revision, and replays the key', async () => {
    const { deps, writes } = fake();
    const first = await deleteWebCoreWorkspace(
      SESSION,
      params('archive', { mode: 'archive' }),
      deps,
    );
    expect(() => deleteResult.parse(first)).not.toThrow();
    expect(first).toMatchObject({
      workspaceId: PROJECT,
      kind: 'core.workspace.delete',
      status: 'completed',
    });
    expect(writes).toEqual([
      {
        userId: 7,
        workspaceId: PROJECT,
        state: 'archived',
        expectedRevision: 4,
      },
    ]);
    expect(
      await deleteWebCoreWorkspace(
        SESSION,
        params('archive', { mode: 'archive' }),
        deps,
      ),
    ).toEqual(first);
    expect(writes).toHaveLength(1);
  });

  it('moves a project to the Trash without a mode or with mode delete', async () => {
    const { deps, writes } = fake();
    await deleteWebCoreWorkspace(SESSION, params('plain'), deps);
    await deleteWebCoreWorkspace(
      SESSION,
      params('explicit', { mode: 'delete' }),
      deps,
    );
    expect(writes).toEqual([
      {
        userId: 7,
        workspaceId: PROJECT,
        state: 'deleted',
        expectedRevision: 4,
      },
      {
        userId: 7,
        workspaceId: PROJECT,
        state: 'deleted',
        expectedRevision: 4,
      },
    ]);
  });

  it("handler guard: refuses a guest's delete before any write, as the REST DELETE's Trash gate does, and lets a guest's archive through (the connection refuses guests before any handler today)", async () => {
    const { deps, writes } = fake();
    const guest = { ...SESSION, user: { ...SESSION.user, isAnonymous: true } };
    for (const [key, mode] of [
      ['guest-plain', undefined],
      ['guest-delete', 'delete'],
    ] as const)
      expect(
        await outcome(
          deleteWebCoreWorkspace(guest, params(key, { mode }), deps),
        ),
      ).toMatchObject({ ok: false, error: { kind: 'unauthenticated' } });
    expect(writes).toEqual([]);
    await deleteWebCoreWorkspace(
      guest,
      params('guest-archive', { mode: 'archive' }),
      deps,
    );
    expect(writes).toEqual([
      {
        userId: 7,
        workspaceId: PROJECT,
        state: 'archived',
        expectedRevision: 4,
      },
    ]);
  });

  it("answers the lifecycle service's refusals as the project's", async () => {
    expect(
      await outcome(
        deleteWebCoreWorkspace(
          SESSION,
          params('stale', { mode: 'archive' }),
          fake(new CloudLifecycleConflictError('workspace changed')).deps,
        ),
      ),
    ).toMatchObject({ ok: false, error: { kind: 'conflict' } });
    expect(
      await outcome(
        deleteWebCoreWorkspace(
          SESSION,
          params('pending', { mode: 'archive' }),
          fake(new CloudWorktreeError('cloud-worktree-archive-pending')).deps,
        ),
      ),
    ).toMatchObject({ ok: false, error: { kind: 'failed_precondition' } });
  });

  it('still refuses deleting remote branches before any write', async () => {
    const { deps, writes } = fake();
    expect(
      await outcome(
        deleteWebCoreWorkspace(
          SESSION,
          params('branches', { mode: 'archive', deleteRemoteBranches: true }),
          deps,
        ),
      ),
    ).toMatchObject({ ok: false, error: { kind: 'capability_unavailable' } });
    expect(writes).toEqual([]);
  });
});
