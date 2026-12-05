// The cloud chat list over the web core (CAN-6092, CAN-6093): /chat's
// listing read through core.workspace.list and core.worktree.list is the
// body GET /api/cloud/workspaces answers, field for field.
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
// The page's routes: the listing route answers its body, the catalog none.
const mockRoutes: { reads: string[]; listing: unknown } = {
  reads: [],
  listing: null,
};
jest.mock('@/lib/backend-api/base', () => ({
  fetchBackendUrl: (path: string): Promise<Response> => {
    mockRoutes.reads.push(path);
    return Promise.resolve(
      Response.json(
        path === '/cloud/workspaces' ? mockRoutes.listing : { models: [] },
      ),
    );
  },
}));

import { CanonicalCoreError } from '../../../../../../packages/core-client/src/__tests__/fixtures/canonical-core';
import { FakeLeaseCore } from '../../../../../../packages/core-client/src/__tests__/fixtures/lease-core';
import { createHttpTestServer } from '../../../../../../packages/core-transport/src/__tests__/fixtures/http-pair';
import type { CloudWorkspaceSummary } from '@/lib/cloud/cloud-service';
import type { CloudWorkspaceListing } from '@/lib/cloud/read-responses/workspaces';
import {
  listWebCoreWorkspaces,
  listWebCoreWorktrees,
  type WebCoreWorkspaceReads,
} from '@/lib/web-core/workspaces';
import {
  cloudWorktreeSummary,
  webCoreTestSession,
} from '@/lib/web-core/__tests__/outcome';
import {
  createWebCoreConnection,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';
import { fetchBootstrapShell } from '@/components/chat/use-cloud-workspaces';
import { readWorkspaceListingOverWebCore } from '../web-core-workspace-listing';

const REPO_PROJECT = '00000000-0000-4000-8000-0000000000a1';
const COWORK_PROJECT = '00000000-0000-4000-8000-0000000000a2';
const session = webCoreTestSession(7);

const chat = (
  externalId: string,
  extra: Partial<CloudWorkspaceSummary['chats'][number]> = {},
): CloudWorkspaceSummary['chats'][number] => ({
  externalId,
  title: 'Review the branch',
  taskChatExternalId: null,
  modelDefinitionId: 'model-1',
  thinkingLevel: 'high',
  coreAgentSessionId: `session-${externalId}`,
  createdAtMs: 1_700_000_000_000,
  ...extra,
});

const WORKTREE = cloudWorktreeSummary({
  externalId: 'wt-1',
  workspaceId: REPO_PROJECT,
  label: 'Fix the header',
  hidden: true,
  state: 'FAILED',
  stateError: { code: 'setup_failed', message: 'exit 1', retryable: true },
  lifecycleRevision: 4,
  lastActivityAtMs: 1_700_000_100_000,
  expiresAtMs: 1_800_000_000_000,
  coreSandboxId: 'sandbox-1',
  sandboxRevision: 3,
  setup: { status: 'failed', exitCode: 1, output: 'npm ERR!' },
  firstMessage: { chatId: 'c-2', text: 'Fix it', status: 'sent', error: null },
  activeCombine: { id: 'combine-1', status: 'pending' },
  recovery: {
    needed: true,
    errorCode: 'checkout_missing',
    scope: ['root'],
    checkpointAvailable: false,
    inProgress: false,
    block: null,
    verification: 'verified',
  },
});

const LISTING: CloudWorkspaceListing = {
  workspaces: [
    {
      externalId: REPO_PROJECT,
      name: 'Repo project',
      description: 'Docs first',
      color: '#336699',
      coreSandboxId: 'project-sandbox',
      createdAtMs: 1_690_000_000_000,
      ownerOrganizationId: 'org-1',
      revision: 9,
      executionKind: 'REPOSITORY',
      repository: { fullName: 'acme/app', provisioningState: 'READY' },
      defaultModelDefinitionId: 'model-1',
      deletionRetentionDays: 30,
      retainedChatCount: 2,
      itemGroups: [
        {
          id: 'g-1',
          name: 'Bugs',
          color: 'categorical-1',
          collapsed: false,
          memberIds: ['c-1'],
        },
      ],
      itemGroupsRevision: 5,
      itemGroupingAvailable: true,
      modelLibrary: 'needs_purchase',
      worktrees: [WORKTREE],
      chats: [
        chat('c-1', { worktreeId: 'wt-1', fastMode: true }),
        chat('c-2', { taskChatExternalId: 'c-1' }),
      ],
    },
    {
      externalId: COWORK_PROJECT,
      name: 'Notes',
      description: null,
      color: null,
      coreSandboxId: null,
      createdAtMs: 1_690_000_000_001,
      ownerOrganizationId: null,
      revision: 2,
      executionKind: 'COWORK',
      repository: null,
      chatsHome: true,
      deletionRetentionDays: 7,
      retainedChatCount: 0,
      modelLibrary: 'unlocked',
      chats: [chat('c-3')],
    },
  ],
  cloudChatSharingEnabled: true,
  realtimeStream: true,
  realtimeCursor: 42,
};

const reads = (body: CloudWorkspaceListing): WebCoreWorkspaceReads => ({
  readListing: async () => body,
  readWorkspace: async (_user, workspaceId) =>
    body.workspaces.find(({ externalId }) => externalId === workspaceId) ??
    null,
  listWorkspaces: async () => body.workspaces,
  getWorktree: async () => WORKTREE,
});

/** What the browser receives from the route: the listing as JSON. */
const wire = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

const owners: WebCoreConnection[] = [];
afterEach(async () => {
  jest.useRealTimers();
  await Promise.all(owners.splice(0).map((owner) => owner.close()));
});

/**
 * The browser's read over its real connection, against a test core that
 * answers with the web core's own handlers, one item per page so the read
 * follows every cursor.
 */
async function connected(
  body: CloudWorkspaceListing | (() => CloudWorkspaceListing),
  streams: readonly string[],
  /** Runs as each listing's page is asked for, before it is read. */
  before: {
    readonly workspaces?: (params: Record<string, unknown>) => Promise<void>;
    readonly worktrees?: (params: Record<string, unknown>) => void;
  } = {},
): Promise<WebCoreConnection> {
  const current = typeof body === 'function' ? body : () => body;
  const page =
    (list: typeof listWebCoreWorkspaces | typeof listWebCoreWorktrees) =>
    async (params: Record<string, unknown>): Promise<unknown> =>
      wire(await list(session, { ...params, pageSize: 1 }, reads(current())));
  const core = new FakeLeaseCore();
  const http = createHttpTestServer((server) => {
    core.serve(server, {
      handlers: {
        'core.workspace.list': async (params) => {
          await before.workspaces?.(params);
          return page(listWebCoreWorkspaces)(params);
        },
        'core.worktree.list': (params) => {
          before.worktrees?.(params);
          return page(listWebCoreWorktrees)(params);
        },
      },
      initialize: {
        capabilities: {
          operations: [
            'core.client.lease.acquire',
            'core.client.lease.renew',
            'core.client.lease.release',
            'core.workspace.list',
            'core.worktree.list',
          ],
          events: [],
          streams: [...streams],
        },
        runtime: {
          runtimeId: 'helm-release',
          hostId: 'cluster',
          authorityId: 'web-core-authority',
          profile: 'core+worker',
          daemonEpoch: 'web-core-cursor-1',
          protocolVersions: [1],
          state: 'ready',
          buildVersion: 'test',
        },
      },
    });
    return true;
  });
  const owner = createWebCoreConnection({
    fetch: (path, init) => http.fetch(`/api${path}`, init),
  });
  owners.push(owner);
  await new Promise<void>((resolve) => {
    const check = (): void => {
      if (owner.getSnapshot().state !== 'online') return;
      stop();
      resolve();
    };
    const stop = owner.subscribe(check);
    check();
  });
  return owner;
}

async function overWebCore(
  body: CloudWorkspaceListing,
  streams: readonly string[],
): Promise<unknown> {
  return readWorkspaceListingOverWebCore(await connected(body, streams));
}

describe('the cloud listing over the web core (CAN-6092, CAN-6093)', () => {
  it('reads back exactly the body GET /api/cloud/workspaces answers', async () => {
    await expect(
      overWebCore(LISTING, ['core.events.subscribe']),
    ).resolves.toEqual(wire(LISTING));
  });

  it('reads realtimeStream as whether the manifest serves core.events.subscribe', async () => {
    // The route answers false when isRealtimeStreamEnabled is off, the same
    // predicate that leaves the stream out of the handshake's manifest.
    await expect(overWebCore(LISTING, [])).resolves.toEqual(
      wire({ ...LISTING, realtimeStream: false }),
    );
  });

  it('refuses as its load error, instead of waiting forever, when the connection is refused for good', async () => {
    // A sign-in the connection does not retry: offline, and never back.
    const refused = createWebCoreConnection({
      fetch: async () =>
        new Response(
          JSON.stringify({
            error: { kind: 'unauthenticated', message: 'Log in.' },
          }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        ),
    });
    owners.push(refused);
    await expect(readWorkspaceListingOverWebCore(refused)).rejects.toThrow();
    expect(refused.getSnapshot()).toMatchObject({
      state: 'offline',
      error: { kind: 'unauthenticated' },
    });
  });

  it('fails as its load error, instead of waiting forever, when a listing page never answers', async () => {
    const owner = await connected(LISTING, ['core.events.subscribe'], {
      workspaces: () => new Promise(() => {}),
    });
    jest.useFakeTimers({
      doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
    });
    const read = expect(
      readWorkspaceListingOverWebCore(owner),
    ).rejects.toThrow();
    await jest.advanceTimersByTimeAsync(10_000);
    await read;
  });

  it("lists over a healthy web core when the browser's clock runs 20 s behind the server's", async () => {
    // The web core's admission check (connections.ts) on a clock 20 s ahead.
    const admit = (params: Record<string, unknown>): void => {
      const meta = params._meta;
      const deadline =
        typeof meta === 'object' && meta !== null && 'deadlineAt' in meta
          ? meta.deadlineAt
          : undefined;
      if (
        typeof deadline === 'string' &&
        Date.parse(deadline) <= Date.now() + 20_000
      )
        throw new CanonicalCoreError({
          kind: 'deadline_exceeded',
          message: 'The request deadline passed before it was applied.',
          retry: { kind: 'never' },
        });
    };
    const owner = await connected(LISTING, ['core.events.subscribe'], {
      workspaces: async (params) => admit(params),
      worktrees: admit,
    });
    await expect(readWorkspaceListingOverWebCore(owner)).resolves.toEqual(
      wire(LISTING),
    );
  });

  it('reads the projects before the worktrees, so a chat created between them keeps its worktree', async () => {
    const [repository, cowork] = LISTING.workspaces;
    if (repository === undefined || cowork === undefined)
      throw new Error('fixture');
    const created = cloudWorktreeSummary({
      externalId: 'wt-2',
      workspaceId: REPO_PROJECT,
      label: 'New task',
    });
    const after: CloudWorkspaceListing = {
      ...LISTING,
      workspaces: [
        {
          ...repository,
          worktrees: [...(repository.worktrees ?? []), created],
          chats: [...repository.chats, chat('c-4', { worktreeId: 'wt-2' })],
        },
        cowork,
      ],
    };
    let body = LISTING;
    let worktreesAsked = (): void => {};
    const worktreesRead = new Promise<void>((resolve) => {
      worktreesAsked = resolve;
    });
    const owner = await connected(() => body, ['core.events.subscribe'], {
      // Another tab creates a chat and its worktree as the project read
      // starts: after a worktree read already under way, if any.
      workspaces: async () => {
        if (body === after) return;
        await Promise.race([
          worktreesRead,
          new Promise((resolve) => setTimeout(resolve, 50)),
        ]);
        body = after;
      },
      worktrees: () => worktreesAsked(),
    });
    await expect(readWorkspaceListingOverWebCore(owner)).resolves.toEqual(
      wire(after),
    );
  });

  it("composes /chat's stage one as the route does, calling no listing route", async () => {
    mockRoutes.listing = wire(LISTING);
    mockRoutes.reads.length = 0;
    const overRoute = await fetchBootstrapShell(false, [], {}, null);
    expect(mockRoutes.reads).toContain('/cloud/workspaces');

    mockRoutes.reads.length = 0;
    const owner = await connected(LISTING, ['core.events.subscribe']);
    const shell = await fetchBootstrapShell(false, [], {}, async () => owner);
    expect(mockRoutes.reads).not.toContain('/cloud/workspaces');
    expect(shell).toEqual(overRoute);
  });
});
