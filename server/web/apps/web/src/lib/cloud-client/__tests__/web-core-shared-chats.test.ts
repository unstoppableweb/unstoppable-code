// The shared cloud chat lists over the web core (CAN-6046): with the web core
// client on, /chat's stage one reads the chats shared with and by the caller
// through core.sharing.chats.*, one call per list per organization, and lists
// exactly what the REST routes and their per-chat lookups list. The test core
// answers with the production operations over seeded records and advertises
// what the production manifest serves.

const ORG_ID = 7;
const ORG = '6f1c1b1e-0000-4000-8000-000000000007';
const CALLER_ID = 41;
const OWNER_ID = 42;
const OWNER = '6f1c1b1e-0000-4000-8000-000000000042';
const WORKSPACE = { id: '20000000-0000-4000-8000-000000000001', name: 'Web' };
const SHARED = '00000000-0000-4000-8000-00000000000';
const CHAT = '10000000-0000-4000-8000-00000000000';
const ORG_IMAGE = 'https://example.com/org.png';

/** The page's routes, and every path it asked for. */
const mockRoutes: {
  reads: string[];
  members: readonly { userId: string; name: string; image?: string }[];
} = { reads: [], members: [] };

/** What the seeded records hold where the cases differ. */
const mockStore = {
  /** The organization name override, and its image when it has one. */
  override: { name: 'Org Name', image: ORG_IMAGE as string | null },
  countFails: false,
  withMeFails: false,
  withMeHangs: false,
  /** How far the server's clock runs ahead of the browser's. */
  serverAheadMs: 0,
};

function routeContainer(n: number, extra: Record<string, unknown> = {}) {
  return {
    id: `${SHARED}${n}`,
    organizationId: ORG,
    ownerUserId: OWNER,
    owner: { userId: OWNER, name: 'Account Name' },
    access: 'organization',
    cloudChatId: `${CHAT}${n}`,
    containerType: 'CLOUD_CHAT',
    title: `Chat ${n}`,
    revision: 1,
    createdAt: `2026-11-0${n}T10:00:00.000Z`,
    updatedAt: `2026-11-0${n}T11:00:00.000Z`,
    capabilities: ['VIEW', 'PROMPT'],
    ...extra,
  };
}

function routeBody(path: string): Response {
  const url = new URL(path, 'https://example.com');
  if (url.pathname === '/cloud/workspaces')
    return Response.json({
      workspaces: [],
      cloudChatSharingEnabled: true,
      realtimeStream: false,
    });
  if (url.pathname === '/account/shared-containers/shared-with-me')
    return Response.json({
      containers: [1, 2, 3].map((n) =>
        routeContainer(n, { cloudWorkspace: WORKSPACE }),
      ),
      nextCursor: null,
    });
  if (url.pathname === '/account/shared-containers/shared-by-me')
    return Response.json({
      containers: [routeContainer(4, { ownerUserId: 'me' })],
      nextCursor: null,
    });
  if (url.pathname === '/account/shared-containers/members')
    return Response.json({ members: mockRoutes.members });
  if (url.pathname.endsWith('/recipients'))
    return Response.json({ recipients: [{}, {}], nextCursor: null });
  const discovery = /^\/cloud\/chats\/([^/]+)\/conversation\/discovery$/.exec(
    url.pathname,
  );
  if (discovery?.[1] === `${CHAT}1`)
    return Response.json({ sessionId: 'session-1', protocolVersion: 2 });
  // Production refuses a version 1 chat to a recipient (404); Core has not
  // provisioned chat 3 yet.
  if (discovery) return Response.json({ error: 'Not found' }, { status: 404 });
  return Response.json({ models: [] });
}

jest.mock('@/lib/backend-api/base', () => ({
  fetchBackendUrl: (path: string): Promise<Response> => {
    mockRoutes.reads.push(path);
    return Promise.resolve(routeBody(path));
  },
}));

/** A stored share as the shared-container services read it. */
function mockContainer(n: number, ownerUserId: number) {
  return {
    id: n,
    externalId: `${SHARED}${n}`,
    organizationId: ORG_ID,
    ownerUserId,
    containerType: 'CLOUD_CHAT',
    title: `Container ${n}`,
    revision: 1,
    createdAt: new Date(`2026-11-0${n}T10:00:00Z`),
    updatedAt: new Date(`2026-11-0${n}T11:00:00Z`),
    ownerUser: { externalId: OWNER, name: 'Account Name', image: null },
    ownerMembership: { organization: { externalId: ORG, name: 'Acme' } },
    worktree: null,
    cloudChat: {
      externalId: `${CHAT}${n}`,
      title: `Chat ${n}`,
      provisioningState: 'READY',
      archivedAt: null,
      purgedAt: null,
      workspace: { externalId: WORKSPACE.id, name: WORKSPACE.name },
    },
  };
}

jest.mock('server-only', () => ({}));
jest.mock('@/lib/auth', () => ({}));
jest.mock('@/lib/shared-containers/pending-invite-service', () => ({
  claimPendingSharedContainerInvites: async () => 0,
}));
jest.mock('@/lib/feature-flags/cloud-chat-sharing', () => ({
  isCloudChatSharingEnabledForUserId: async () => true,
}));
jest.mock('@/lib/cloud/cloud-chat-access', () => ({
  cloudChatOwnersWithAgentTasks: async () => new Set(),
}));
jest.mock('@/lib/teams/team-service', () => ({
  TeamServiceError: class extends Error {},
  requireMembership: async () => ({ orgId: ORG_ID }),
}));
jest.mock('@/lib/prisma', () => ({
  prisma: {
    sharedContainerGrant: {
      findMany: async () => {
        if (mockStore.withMeFails) throw new Error('grants failed');
        if (mockStore.withMeHangs) return new Promise(() => {});
        return [1, 2, 3].map((n) => {
          const container = mockContainer(n, OWNER_ID);
          return {
            externalId: `30000000-0000-4000-8000-00000000000${n}`,
            updatedAt: container.updatedAt,
            capabilities: ['VIEW', 'PROMPT'],
            container,
          };
        });
      },
    },
    sharedContainer: {
      findMany: async (args: {
        select?: unknown;
        where: { ownerUserId?: number };
      }) => {
        if (args.select === undefined)
          return args.where.ownerUserId === CALLER_ID
            ? [mockContainer(4, CALLER_ID)]
            : [];
        if (mockStore.countFails) throw new Error('count failed');
        return [
          {
            externalId: `${SHARED}4`,
            _count: { grants: 2, pendingInvites: 0, dismissals: 0 },
          },
        ];
      },
    },
    cloudChat: {
      findMany: async () => [
        {
          externalId: `${CHAT}1`,
          coreAgentSessionId: 'session-1',
          protocolVersion: 2,
        },
        {
          externalId: `${CHAT}2`,
          coreAgentSessionId: 'session-2',
          protocolVersion: 1,
        },
        { externalId: `${CHAT}3`, coreAgentSessionId: '', protocolVersion: 2 },
      ],
    },
    organizationUser: {
      findMany: async () => [
        {
          userId: OWNER_ID,
          nameOverride: mockStore.override.name,
          imageOverride: mockStore.override.image,
          user: { externalId: OWNER, name: 'Account Name', image: null },
        },
      ],
    },
    organizationConfig: { findFirst: async () => null },
  },
}));

import {
  SharedByMeChatsListResultSchema,
  SharedWithMeChatsListResultSchema,
} from '@canopy/protocol/canopy-core';
import { CanonicalCoreError } from '../../../../../../packages/core-client/src/__tests__/fixtures/canonical-core';
import { FakeLeaseCore } from '../../../../../../packages/core-client/src/__tests__/fixtures/lease-core';
import { createHttpTestServer } from '../../../../../../packages/core-transport/src/__tests__/fixtures/http-pair';
import type { CloudWorkspaceListing } from '@/lib/cloud/read-responses/workspaces';
import {
  listWebCoreWorkspaces,
  listWebCoreWorktrees,
  type WebCoreWorkspaceReads,
} from '@/lib/web-core/workspaces';
import { webCoreTestSession } from '@/lib/web-core/__tests__/outcome';
import { callWebCoreOperation } from '@/lib/web-core/in-process';
import {
  webCoreGrants,
  webCoreManifestOperations,
  webCoreUnavailableOperations,
} from '@/lib/web-core/manifest';
import {
  createWebCoreConnection,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';
import { fetchBootstrapShell } from '@/components/chat/use-cloud-workspaces';

const testSession = webCoreTestSession(CALLER_ID);
const session = {
  ...testSession,
  user: { ...testSession.user, status: 'ACTIVE' },
};
const EMPTY: CloudWorkspaceListing = {
  workspaces: [],
  cloudChatSharingEnabled: true,
  realtimeStream: false,
};
const reads: WebCoreWorkspaceReads = {
  readListing: async () => EMPTY,
  readWorkspace: async () => null,
  listWorkspaces: async () => [],
  getWorktree: async () => {
    throw new Error('No worktrees');
  },
};
const wire = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

const SHARED_WITH_ME = 'core.sharing.chats.sharedWithMe.list';
const SHARED_BY_ME = 'core.sharing.chats.sharedByMe.list';

const owners: WebCoreConnection[] = [];
afterEach(async () => {
  await Promise.all(owners.splice(0).map((owner) => owner.close()));
});

/**
 * An online connection to a test core: the listing, and the sharing lists the
 * production manifest serves this session, answered by their production
 * operations. With `serveLists` false it serves no sharing list.
 */
async function connected(
  calls: string[],
  serveLists = true,
): Promise<WebCoreConnection> {
  const listing =
    (list: typeof listWebCoreWorkspaces | typeof listWebCoreWorktrees) =>
    async (params: Record<string, unknown>): Promise<unknown> =>
      wire(await list(session, params, reads));
  const served = webCoreManifestOperations(
    webCoreGrants(session.principalId, session.auth),
    await webCoreUnavailableOperations(session),
    false,
  )
    .map(({ name }) => name)
    .filter((name) => serveLists && name.startsWith('core.sharing.'));
  const sharing =
    (method: typeof SHARED_WITH_ME | typeof SHARED_BY_ME) =>
    async (request: Record<string, unknown>): Promise<unknown> => {
      calls.push(`${method} ${String(request.organizationId)}`);
      // The connection route's admission check (connections.ts), on its clock.
      const meta = request._meta;
      const deadline =
        typeof meta === 'object' && meta !== null && 'deadlineAt' in meta
          ? meta.deadlineAt
          : undefined;
      if (
        typeof deadline === 'string' &&
        Date.parse(deadline) <= Date.now() + mockStore.serverAheadMs
      )
        throw new CanonicalCoreError({
          kind: 'deadline_exceeded',
          message: 'The request deadline passed before it was applied.',
          retry: { kind: 'never' },
        });
      // As the connection route does for an unkeyed operation (withoutMeta).
      const params = Object.fromEntries(
        Object.entries(request).filter(([key]) => key !== '_meta'),
      );
      return wire(
        method === SHARED_WITH_ME
          ? await callWebCoreOperation(
              session,
              method,
              params,
              SharedWithMeChatsListResultSchema,
            )
          : await callWebCoreOperation(
              session,
              method,
              params,
              SharedByMeChatsListResultSchema,
            ),
      );
    };
  const core = new FakeLeaseCore();
  const http = createHttpTestServer((server) => {
    core.serve(server, {
      handlers: {
        'core.workspace.list': listing(listWebCoreWorkspaces),
        'core.worktree.list': listing(listWebCoreWorktrees),
        [SHARED_WITH_ME]: sharing(SHARED_WITH_ME),
        [SHARED_BY_ME]: sharing(SHARED_BY_ME),
      },
      initialize: {
        capabilities: {
          operations: [
            'core.client.lease.acquire',
            'core.client.lease.renew',
            'core.client.lease.release',
            'core.workspace.list',
            'core.worktree.list',
            ...served,
          ],
          events: [],
          streams: [],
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

const ROW_LOOKUPS = /\/conversation\/discovery|\/members\?|\/recipients/;
const sharedRoutes = (): string[] =>
  mockRoutes.reads.filter(
    (path) =>
      path.startsWith('/account/shared-containers/') || ROW_LOOKUPS.test(path),
  );

beforeEach(() => {
  mockRoutes.reads.length = 0;
  mockRoutes.members = [{ userId: OWNER, name: 'Org Name', image: ORG_IMAGE }];
  mockStore.override = { name: 'Org Name', image: ORG_IMAGE };
  mockStore.countFails = false;
  mockStore.withMeFails = false;
  mockStore.withMeHangs = false;
  mockStore.serverAheadMs = 0;
  jest.useRealTimers();
});

describe('the shared cloud chat lists over the web core (CAN-6046)', () => {
  it('lists what the routes list, with one call per list per organization and no per-chat lookups', async () => {
    const overRoutes = await fetchBootstrapShell(false, [ORG], {}, null);
    expect(sharedRoutes()).toEqual(
      expect.arrayContaining([
        expect.stringContaining('/conversation/discovery'),
        expect.stringContaining('/members?'),
        expect.stringContaining('/recipients'),
      ]),
    );
    const shared = overRoutes.workspaces.filter((w) => w.sharedFrom);
    expect(shared).toHaveLength(1);
    expect(shared[0]?.chats.map((chat) => chat.externalId)).toEqual([
      `${CHAT}1`,
    ]);

    mockRoutes.reads.length = 0;
    const calls: string[] = [];
    const owner = await connected(calls);
    const overWebCore = await fetchBootstrapShell(
      false,
      [ORG],
      {},
      async () => owner,
    );
    expect(overWebCore).toEqual(overRoutes);
    expect(sharedRoutes()).toEqual([]);
    expect(calls.sort()).toEqual([
      `${SHARED_BY_ME} ${ORG}`,
      `${SHARED_WITH_ME} ${ORG}`,
    ]);
  });

  it('names the owner as the organization does, and keeps a missing image missing', async () => {
    // The member lookup misses: the routes list the owner as "Owner".
    mockRoutes.members = [];
    const overRoutes = await fetchBootstrapShell(false, [ORG], {}, null);
    expect(
      overRoutes.workspaces.find((w) => w.sharedFrom)?.chats[0]?.sharedFrom
        ?.owner,
    ).toEqual({ name: 'Owner' });

    mockStore.override = { name: 'Org Name', image: null };
    const owner = await connected([]);
    const overWebCore = await fetchBootstrapShell(
      false,
      [ORG],
      {},
      async () => owner,
    );
    expect(
      overWebCore.workspaces.find((w) => w.sharedFrom)?.chats[0]?.sharedFrom
        ?.owner,
    ).toEqual({ name: 'Org Name' });
  });

  it("keeps the caller's shares from the routes when the web core's list fails", async () => {
    const overRoutes = await fetchBootstrapShell(false, [ORG], {}, null);
    mockRoutes.reads.length = 0;
    // The recipient count fails, and with it the whole shared-by-me read.
    mockStore.countFails = true;
    const owner = await connected([]);
    const overWebCore = await fetchBootstrapShell(
      false,
      [ORG],
      {},
      async () => owner,
    );
    expect(Object.keys(overWebCore.ownerSharedChatsById)).toHaveLength(1);
    expect(overWebCore.ownerSharedChatsById).toEqual(
      overRoutes.ownerSharedChatsById,
    );
    expect(sharedRoutes()).toEqual(
      expect.arrayContaining([
        expect.stringContaining('/account/shared-containers/shared-by-me'),
      ]),
    );
  });

  it("keeps the chats shared with the caller from the routes when the web core's list fails", async () => {
    const overRoutes = await fetchBootstrapShell(false, [ORG], {}, null);
    mockRoutes.reads.length = 0;
    mockStore.withMeFails = true;
    const owner = await connected([]);
    const overWebCore = await fetchBootstrapShell(
      false,
      [ORG],
      {},
      async () => owner,
    );
    expect(overWebCore.workspaces).toEqual(overRoutes.workspaces);
    expect(overWebCore.workspaces.filter((w) => w.sharedFrom)).toHaveLength(1);
    expect(sharedRoutes()).toEqual(
      expect.arrayContaining([
        expect.stringContaining('/account/shared-containers/shared-with-me'),
      ]),
    );
  });

  it("lists the chats shared with the caller over the routes when the web core's list never answers", async () => {
    const overRoutes = await fetchBootstrapShell(false, [ORG], {}, null);
    mockRoutes.reads.length = 0;
    mockStore.withMeHangs = true;
    const owner = await connected([]);
    jest.useFakeTimers({
      doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
    });
    const shell = fetchBootstrapShell(false, [ORG], {}, async () => owner);
    await jest.advanceTimersByTimeAsync(10_000);
    expect((await shell).workspaces).toEqual(overRoutes.workspaces);
    expect(sharedRoutes()).toEqual(
      expect.arrayContaining([
        expect.stringContaining('/account/shared-containers/shared-with-me'),
      ]),
    );
  });

  it("lists over the web core when the browser's clock runs 20 s behind the server's", async () => {
    const overRoutes = await fetchBootstrapShell(false, [ORG], {}, null);
    mockRoutes.reads.length = 0;
    mockStore.serverAheadMs = 20_000;
    const owner = await connected([]);
    await expect(
      fetchBootstrapShell(false, [ORG], {}, async () => owner),
    ).resolves.toEqual(overRoutes);
    expect(sharedRoutes()).toEqual([]);
  });

  // `serves` is false while a connection is not online, so a web core that
  // refused this page, or ended, takes this same path (CAN-6859).
  it('takes the routes when the web core does not serve the lists', async () => {
    const overRoutes = await fetchBootstrapShell(false, [ORG], {}, null);
    mockRoutes.reads.length = 0;
    const calls: string[] = [];
    const owner = await connected(calls, false);
    await expect(
      fetchBootstrapShell(false, [ORG], {}, async () => owner),
    ).resolves.toEqual(overRoutes);
    expect(calls).toEqual([]);
    expect(sharedRoutes()).toEqual(
      expect.arrayContaining([
        expect.stringContaining('/account/shared-containers/shared-with-me'),
        expect.stringContaining('/account/shared-containers/shared-by-me'),
      ]),
    );
  });
});
