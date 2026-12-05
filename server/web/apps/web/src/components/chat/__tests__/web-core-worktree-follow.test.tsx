/** @jest-environment jsdom */

import { act, useEffect, type JSX } from 'react';
import { createRoot } from 'react-dom/client';
import type { CloudWorkspaceSummary } from '@/lib/cloud/cloud-service';
import type { CloudWorktreeSummaryDto } from '@/lib/cloud/cloud-worktree-contracts';
import {
  cloudWorktreeSummary,
  webCoreTestSession,
} from '@/lib/web-core/__tests__/outcome';
import { getWebCoreWorktree } from '@/lib/web-core/workspaces';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import { cloudWorktreeLocalId } from '@/lib/cloud-client/cloud-snapshot';
import { CLOUD_WORKTREE_CHANGED_MESSAGE } from '../cloud-worktree-presentation';
import {
  CloudRequestError,
  GENERIC_FAILURE_MESSAGE,
} from '../cloud-request-error';
import {
  useCloudWorktreeLifecycle,
  type CloudWorktreeLifecycleDeps,
  type CloudWorktreeLifecycleState,
} from '../use-cloud-worktree-lifecycle';

// A reload's follow of a running archive over the web core (CAN-6110): each
// continue is fenced by the worktree's aggregate revision, which every
// archive step advances, so every continue sends the revision the page last
// read, not the one the follow started from; and every read goes over the
// connection, with no /api/cloud call. So does a worktree read the hook
// makes outside a follow (CAN-6093): an unlisted worktree's archive, and the
// re-read after a setup Run is refused.

// jsdom has no fetch API; the test session only carries a request.
Object.assign(globalThis, {
  Request: class {
    constructor(readonly url: string) {}
  },
});

const WORKTREE = '11111111-1111-4111-8111-111111111111';
const PROJECT = '22222222-2222-4222-8222-222222222222';

const routes: string[] = [];
jest.mock('@/lib/backend-api/base', () => ({
  fetchBackendUrl: (path: string): Promise<Response> => {
    routes.push(path);
    return Promise.reject(new TypeError('no route in this test'));
  },
}));

/** The server's worktree: archiving, one revision further each step. */
let server: CloudWorktreeSummaryDto;
const archives: unknown[] = [];
const methods: string[] = [];

const connection: WebCoreConnection = {
  getSnapshot: () => ({
    state: 'online',
    authorityId: 'web-core-authority',
    generation: 1,
    error: null,
  }),
  subscribe: () => () => undefined,
  signal: new AbortController().signal,
  close: () => Promise.resolve(),
  invoker: {
    request: async (method, params) => {
      methods.push(method);
      if (method === 'worker.script.execute')
        return {
          ok: false,
          error: {
            kind: 'failed_precondition',
            message: 'The sandbox is not ready.',
            code: 'worker.script.unavailable',
            retry: { kind: 'never' },
          },
        };
      if (method === 'core.worktree.archive') {
        archives.push(params.expectedRevision);
        if (params.expectedRevision !== server.revision)
          return {
            ok: false,
            error: {
              kind: 'conflict',
              message: 'The worktree changed.',
              code: 'core.worktree.revisionConflict',
              retry: { kind: 'after_refresh', resource: 'core.worktree' },
            },
          };
        // A plain archive, or a follow's second step, finishes the archive.
        const finished =
          params.continueArchive !== true || archives.length >= 2;
        server = !finished
          ? { ...server, revision: server.revision + 1 }
          : {
              ...server,
              revision: server.revision + 1,
              state: 'ARCHIVED',
              lifecycle: 'archived',
              archive: null,
            };
        return {
          ok: true,
          value: {
            worktreeId: WORKTREE,
            workspaceId: PROJECT,
            name: 'feature',
            state: 'archived',
            revision: server.revision,
            baseBranch: 'main',
            branch: 'feature',
            createdAt: '2026-11-01T00:00:00.000Z',
            pending: !finished,
          },
        };
      }
      if (method === 'core.worktree.get')
        return {
          ok: true,
          value: await getWebCoreWorktree(
            webCoreTestSession(1),
            { worktreeId: WORKTREE },
            {
              readListing: jest.fn(),
              readWorkspace: jest.fn(),
              listWorkspaces: jest.fn(),
              getWorktree: async () => server,
            },
          ),
        };
      throw new Error(`unexpected ${method}`);
    },
    openStream: () => Promise.reject(new Error('no streams')),
  },
};

function Harness({
  deps,
}: {
  readonly deps: CloudWorktreeLifecycleDeps;
}): JSX.Element | null {
  const state = useCloudWorktreeLifecycle(deps);
  useEffect(() => {
    stateRef.current = state;
  });
  return null;
}
const stateRef: { current: CloudWorktreeLifecycleState | null } = {
  current: null,
};

async function waitUntil(done: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!done() && Date.now() < deadline)
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
}

/** The hook mounted over one listed worktree, with the fake connection. */
async function mount(
  listed: CloudWorktreeSummaryDto | null,
): Promise<{ readonly unmount: () => Promise<void> }> {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const workspace: CloudWorkspaceSummary = {
    externalId: PROJECT,
    name: 'Project',
    description: null,
    color: null,
    coreSandboxId: null,
    createdAtMs: 1,
    retainedChatCount: 0,
    deletionRetentionDays: 30,
    executionKind: 'REPOSITORY',
    worktrees: listed === null ? [] : [listed],
    chats: [],
  };
  const deps: CloudWorktreeLifecycleDeps = {
    enabled: true,
    accountKey: 'account',
    shellState: null,
    shellStateRef: { current: null },
    listedWorkspaces: [workspace],
    patchWorktreeRow: (worktree) => {
      stateRef.current?.observeWorktree(worktree);
      return true;
    },
    // As the chat client's: sends the archive, then settles its answer.
    archiveOptimistically: async (request, _chats, _target, settle) => {
      if (request.send === undefined) throw new Error('not over the web core');
      const answer = await request.send();
      await settle(answer.body, answer.retryAfterSeconds);
    },
    awaitChatForks: () => Promise.resolve(),
    purgeTerminalHistory: () => Promise.resolve(),
    requestReload: () => 0,
    reportFailure: () => undefined,
    clearFailure: () => undefined,
    archiveProject: () => Promise.resolve(),
    creation: {
      current: {
        follow: () => undefined,
        abandon: () => undefined,
        holds: () => false,
      },
    },
    webCore: { current: connection },
  };
  const element = document.createElement('div');
  document.body.append(element);
  const root = createRoot(element);
  await act(async () => {
    root.render(<Harness deps={deps} />);
  });
  return { unmount: () => act(async () => root.unmount()) };
}

/** The hook's archive of the worktree; its refusal, or null. */
async function archiveLive(): Promise<unknown> {
  const state = stateRef.current;
  if (state === null) throw new Error('not mounted');
  let refused: unknown = null;
  await act(() =>
    state
      .archiveRepositoryWorktree(cloudWorktreeLocalId(WORKTREE), 'archive')
      .catch((error: unknown) => {
        refused = error;
      }),
  );
  return refused;
}

beforeEach(() => {
  archives.length = 0;
  methods.length = 0;
  routes.length = 0;
});

it('continues a followed archive at the revision each step leaves, reading it over the web core', async () => {
  server = cloudWorktreeSummary({
    externalId: WORKTREE,
    workspaceId: PROJECT,
    revision: 7,
    lifecycleRevision: 3,
    state: 'ARCHIVING',
    archive: { attempt: 4, step: 'CHECKPOINTING', block: null },
  });
  const mounted = await mount(server);
  try {
    await waitUntil(() => server.lifecycle === 'archived');
    expect(archives).toEqual([7, 8]);
    expect(
      stateRef.current?.readWorktree(cloudWorktreeLocalId(WORKTREE)),
    ).toEqual(server);
    expect(routes).toEqual([]);
  } finally {
    await mounted.unmount();
  }
}, 15_000);

// A live worktree archived right after its setup (CAN-6110): setup and the
// first message moved the aggregate revision past the page's row, but not
// the lifecycle revision, which is all the REST route fences by. So the
// archive is sent at the current revision; a lifecycle change since is
// still refused, with nothing written.
it('archives a live worktree at its current revision while its lifecycle revision holds', async () => {
  const ready = cloudWorktreeSummary({
    externalId: WORKTREE,
    workspaceId: PROJECT,
    revision: 7,
    lifecycleRevision: 3,
    state: 'READY',
  });
  server = { ...ready, revision: 9 };
  const mounted = await mount(ready);
  try {
    expect(await archiveLive()).toBeNull();
    expect(archives).toEqual([9]);
    expect(routes).toEqual([]);
  } finally {
    await mounted.unmount();
  }
  archives.length = 0;
  server = { ...ready, revision: 9, lifecycleRevision: 4 };
  const moved = await mount(ready);
  try {
    expect(await archiveLive()).toMatchObject({
      message: CLOUD_WORKTREE_CHANGED_MESSAGE,
    });
    expect(archives).toEqual([]);
  } finally {
    await moved.unmount();
  }
}, 15_000);

// A worktree the page has not listed (opened by link, say) is read before
// its archive is fenced, over the connection like every other read.
it('reads an unlisted worktree over the web core before archiving it', async () => {
  server = cloudWorktreeSummary({
    externalId: WORKTREE,
    workspaceId: PROJECT,
    revision: 7,
    lifecycleRevision: 3,
    state: 'READY',
  });
  const mounted = await mount(null);
  try {
    expect(await archiveLive()).toBeNull();
    expect(methods[0]).toBe('core.worktree.get');
    expect(archives).toEqual([7]);
    expect(routes).toEqual([]);
  } finally {
    await mounted.unmount();
  }
}, 15_000);

// A refused setup Run reads the worktree again, so the row shows what the
// sandbox holds, and the refusal stays the notice's. Uncoded, it reads with
// REST's generic copy, as the route's flat error does (CAN-6924).
it('re-reads the worktree over the web core after a refused setup Run', async () => {
  server = cloudWorktreeSummary({
    externalId: WORKTREE,
    workspaceId: PROJECT,
    revision: 7,
    lifecycleRevision: 3,
    state: 'READY',
    setup: {
      status: 'failed',
      exitCode: 1,
      output: 'npm ERR!',
      command: 'npm ci',
    },
  });
  const mounted = await mount(server);
  try {
    const state = stateRef.current;
    if (state === null) throw new Error('not mounted');
    let refused: unknown = null;
    await act(() =>
      state.lifecycle
        .retryWorktreeSetup(cloudWorktreeLocalId(WORKTREE))
        .catch((error: unknown) => {
          refused = error;
        }),
    );
    expect(refused).toBeInstanceOf(CloudRequestError);
    expect(refused).toMatchObject({
      status: 409,
      code: null,
      message: GENERIC_FAILURE_MESSAGE,
    });
    expect(methods).toEqual(['worker.script.execute', 'core.worktree.get']);
    expect(routes).toEqual([]);
  } finally {
    await mounted.unmount();
  }
}, 15_000);
