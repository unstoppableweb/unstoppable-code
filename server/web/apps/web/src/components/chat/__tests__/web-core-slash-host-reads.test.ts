// The composer's slash rows and the Host tab's sandbox routes over the web
// core (CAN-6093): with canopy-web-core-client on, the real browser connection
// reads `core.catalog.invocables.list` and `core.workspace.sandboxRoutes.get`
// from the real web core operations, and the page gets what the REST routes'
// bodies give it, with no route called. Without a connection the routes stay.
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
// The cloud surface gate every `/api/cloud` route passes first: open.
jest.mock('@/lib/agentic-core/config', () => ({
  ...jest.requireActual('@/lib/agentic-core/config'),
  isAgenticCoreEnabledByDeployment: () => true,
}));
jest.mock('@/lib/feature-flags/cloud', () => ({
  isCloudAgentsEnabledForBrowserUser: async () => true,
  resolveCloudSurface: async () => 'available',
}));

const mockUser = { id: 7, isAnonymous: false };
jest.mock('@/lib/session-user', () => ({
  getCurrentSessionUser: async () => ({ ok: true, user: mockUser }),
  jsonError: (status: number, error: string) =>
    Response.json({ error }, { status }),
}));
jest.mock('@/lib/capabilities/cloud-chat-capability-request', () => ({
  resolveCapabilityProducerContext: async () => ({
    user: { id: 7, kind: 'api-user' },
    brandExternalId: 'canopy',
  }),
}));
const mockChatInventory = jest.fn();
const mockWorkspaceInventory = jest.fn();
jest.mock('@/lib/capabilities/invocable-inventory-service', () => ({
  buildInvocableInventory: (...args: unknown[]) => mockChatInventory(...args),
  buildWorkspaceInvocableInventory: (...args: unknown[]) =>
    mockWorkspaceInventory(...args),
}));
const mockSandboxRoutes = jest.fn();
jest.mock('@/lib/cloud/cloud-service', () => {
  const { CloudNotFoundError } = jest.requireActual('@/lib/cloud/cloud-errors');
  return {
    CloudNotFoundError,
    getOwnedChat: async (_userId: number, chatId: string) =>
      chatId === 'chat-1'
        ? {
            externalId: 'chat-1',
            catalogBrand: 'chat-brand',
            modelDefinitionId: 'chat-model',
          }
        : null,
    resolveEffectiveChatModelDefinitionId: async (
      chat: { modelDefinitionId: string },
      hint?: string,
    ) => hint ?? chat.modelDefinitionId,
    getWorkspaceCapabilityDefaults: async (
      _userId: number,
      workspaceId: string,
    ) => {
      if (workspaceId !== 'ws-1')
        throw new CloudNotFoundError('workspace not found');
      return {
        defaultAgentInstructions: null,
        defaultPluginSelections: DEFAULTS,
        defaultPluginSelectionsRevision: 3,
        ownerOrganizationId: 11,
        ownerUserId: 7,
      };
    },
    getWorkspaceSandboxRoutes: (...args: unknown[]) =>
      mockSandboxRoutes(...args),
  };
});

/** The REST routes the page calls, by path; the flag-on path calls none. */
const routeCalls: string[] = [];
jest.mock('@/lib/backend-api/base', () => ({
  fetchBackendUrl: (path: string): Promise<Response> => {
    routeCalls.push(path);
    return callRoute(path);
  },
}));

import { CanonicalCoreError } from '../../../../../../packages/core-client/src/__tests__/fixtures/canonical-core';
import { FakeLeaseCore } from '../../../../../../packages/core-client/src/__tests__/fixtures/lease-core';
import { createHttpTestServer } from '../../../../../../packages/core-transport/src/__tests__/fixtures/http-pair';
import { GET as chatInvocablesRoute } from '@/app/api/cloud/chats/[chatId]/invocables/route';
import { GET as workspaceInvocablesRoute } from '@/app/api/cloud/workspaces/[workspaceId]/invocables/route';
import { GET as sandboxRoutesRoute } from '@/app/api/cloud/workspaces/[workspaceId]/sandbox-routes/route';
import {
  fetchCloudInvocables,
  fetchCloudWorkspaceInvocables,
} from '@/lib/cloud-client/cloud-invocables';
import { CloudNotFoundError } from '@/lib/cloud/cloud-errors';
import type { CloudWorkspaceSandboxRoutes } from '@/lib/cloud/cloud-service';
import { WebCoreError } from '@/lib/web-core/operations';
import { WEB_CORE_HANDLERS } from '@/lib/web-core/manifest';
import { webCoreTestSession } from '@/lib/web-core/__tests__/outcome';
import {
  createWebCoreConnection,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';
import { CloudRequestError } from '../cloud-request-error';
import { readSandboxRoutesOverWebCore } from '../web-core-requests';

const DEFAULTS = {
  collectionIds: [],
  skillRefs: [{ sourceId: 'custom:org', skillName: 'review' }],
  pluginRefs: [],
};
const SELECTIONS = {
  collectionIds: ['col-1'],
  skillRefs: [],
  pluginRefs: [{ marketplaceId: 'market', pluginName: 'deploy' }],
};

// One row of each kind the composer shows: in the bundle, enabled from the
// catalog by skill or by plugin, a flattened plugin member, and unavailable.
const ROWS = [
  { name: 'review', description: 'Review the branch', insertText: '/review ' },
  {
    name: 'triage',
    description: 'Triage an issue',
    insertText: '/triage ',
    enableRef: { sourceId: 'custom:org', skillName: 'triage' },
  },
  {
    name: 'deploy:ship',
    pluginName: 'deploy',
    memberName: 'ship',
    description: 'Ship it',
    insertText: '$deploy:ship ',
    enableRef: { marketplaceId: 'market', pluginName: 'deploy' },
  },
  {
    name: 'audit',
    description: 'Audit the repo',
    insertText: '/audit ',
    unavailableReason: 'This skill needs a newer harness.',
  },
];

/** A REST route's answer to the page's `fetchBackendUrl(path)`. */
function callRoute(path: string): Promise<Response> {
  const request = new Request(`https://canopy.test/api${path}`);
  const { pathname } = new URL(request.url);
  const chat = /^\/api\/cloud\/chats\/([^/]+)\/invocables$/.exec(pathname);
  if (chat)
    return chatInvocablesRoute(request, {
      params: Promise.resolve({ chatId: decodeURIComponent(chat[1] ?? '') }),
    });
  const workspace =
    /^\/api\/cloud\/workspaces\/([^/]+)\/(invocables|sandbox-routes)$/.exec(
      pathname,
    );
  if (!workspace) throw new Error(`No route for ${path}`);
  const context = {
    params: Promise.resolve({
      workspaceId: decodeURIComponent(workspace[1] ?? ''),
    }),
  };
  return workspace[2] === 'invocables'
    ? workspaceInvocablesRoute(request, context)
    : sandboxRoutesRoute(request, context);
}

const session = webCoreTestSession(7);
const owners: WebCoreConnection[] = [];

/** The real browser connection to a test core serving the web core's operations. */
async function open(): Promise<WebCoreConnection> {
  const core = new FakeLeaseCore();
  const serve =
    (
      method:
        | 'core.catalog.invocables.list'
        | 'core.workspace.sandboxRoutes.get',
    ) =>
    async (params: Record<string, unknown>): Promise<unknown> => {
      try {
        return await WEB_CORE_HANDLERS[method].handle({ session, params });
      } catch (error) {
        if (error instanceof WebCoreError)
          throw new CanonicalCoreError(error.payload);
        throw error;
      }
    };
  const http = createHttpTestServer((server) => {
    core.serve(server, {
      handlers: {
        'core.catalog.invocables.list': serve('core.catalog.invocables.list'),
        'core.workspace.sandboxRoutes.get': serve(
          'core.workspace.sandboxRoutes.get',
        ),
      },
      initialize: {
        capabilities: {
          operations: [
            'core.client.lease.acquire',
            'core.client.lease.renew',
            'core.client.lease.release',
            'core.catalog.invocables.list',
            'core.workspace.sandboxRoutes.get',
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
    if (owner.getSnapshot().state === 'online') return resolve();
    const stop = owner.subscribe(() => {
      if (owner.getSnapshot().state !== 'online') return;
      stop();
      resolve();
    });
  });
  return owner;
}

beforeEach(() => {
  routeCalls.length = 0;
  mockChatInventory.mockReset().mockResolvedValue(ROWS);
  mockWorkspaceInventory.mockReset().mockResolvedValue(ROWS);
  mockSandboxRoutes.mockReset();
});

afterEach(async () => {
  await Promise.all(owners.splice(0).map((owner) => owner.close()));
});

describe("the composer's slash rows over the web core (CAN-6093)", () => {
  it("gives a chat's rows as its route does, with the model hint", async () => {
    const viaRoute = await fetchCloudInvocables('chat-1', 'hint-model');
    expect(routeCalls).toEqual([
      '/cloud/chats/chat-1/invocables?contractVersion=2&modelDefinitionId=hint-model',
    ]);
    expect(viaRoute).toHaveLength(ROWS.length);
    routeCalls.length = 0;
    const owner = await open();
    await expect(
      fetchCloudInvocables('chat-1', 'hint-model', owner),
    ).resolves.toEqual(viaRoute);
    expect(routeCalls).toEqual([]);
    // Both read the chat's own catalog brand and the hinted model.
    expect(mockChatInventory.mock.calls.map((args) => args.slice(2))).toEqual([
      ['chat-brand', 'hint-model'],
      ['chat-brand', 'hint-model'],
    ]);
  });

  it.each([
    ['the composer selections', SELECTIONS],
    ["the project's defaults", undefined],
  ])(
    "gives a project's rows and defaults for %s as its route does",
    async (_label, selections) => {
      const viaRoute = await fetchCloudWorkspaceInvocables(
        'ws-1',
        'hint-model',
        selections,
      );
      expect(routeCalls).toHaveLength(1);
      expect(viaRoute.defaultPluginSelections).toMatchObject(DEFAULTS);
      routeCalls.length = 0;
      const owner = await open();
      await expect(
        fetchCloudWorkspaceInvocables('ws-1', 'hint-model', selections, owner),
      ).resolves.toEqual(viaRoute);
      expect(routeCalls).toEqual([]);
      const [restCall, coreCall] = mockWorkspaceInventory.mock.calls;
      expect(coreCall).toEqual(restCall);
    },
  );

  it('gives no rows for a chat or project the caller cannot see, as the routes do', async () => {
    await expect(fetchCloudInvocables('other')).resolves.toEqual([]);
    await expect(fetchCloudWorkspaceInvocables('other')).resolves.toEqual({
      commands: [],
      defaultPluginSelections: null,
    });
    routeCalls.length = 0;
    const owner = await open();
    await expect(
      fetchCloudInvocables('other', undefined, owner),
    ).resolves.toEqual([]);
    await expect(
      fetchCloudWorkspaceInvocables('other', undefined, undefined, owner),
    ).resolves.toEqual({ commands: [], defaultPluginSelections: null });
    expect(routeCalls).toEqual([]);
  });
});

describe("the Host tab's sandbox routes over the web core (CAN-6093)", () => {
  const live: CloudWorkspaceSandboxRoutes = {
    hostModeEnabled: true,
    sandboxStatus: 'running',
    declaredPorts: [3000, 5173],
    routes: [{ port: 3000, url: 'https://3000-sandbox-1.preview.test' }],
    expiresAtMs: Date.UTC(2026, 10, 11, 12),
  };
  const repository: CloudWorkspaceSandboxRoutes = {
    hostModeEnabled: true,
    sandboxStatus: null,
    declaredPorts: [3000],
    routes: [],
    expiresAtMs: null,
    worktrees: [
      {
        worktreeId: 'wt-1',
        label: 'Feature',
        state: 'READY',
        sandboxStatus: 'running',
        declaredPorts: [3000],
        routes: [{ port: 3000, url: 'https://3000-sandbox-2.preview.test' }],
        expiresAtMs: Date.UTC(2026, 10, 11, 13),
      },
      {
        worktreeId: 'wt-2',
        label: null,
        state: 'READY',
        sandboxStatus: null,
        declaredPorts: [3000],
        routes: [],
        expiresAtMs: null,
        warnings: ["This worktree's sandbox could not be checked right now."],
      },
    ],
  };
  const degraded: CloudWorkspaceSandboxRoutes = {
    hostModeEnabled: false,
    sandboxStatus: null,
    declaredPorts: [],
    routes: [],
    expiresAtMs: null,
    warnings: ['The workspace sandbox could not be checked right now.'],
  };

  it.each([
    ['a project sandbox', live],
    ["a repository project's worktrees", repository],
    ['a sandbox Core could not be asked about', degraded],
  ])('gives %s as the route body does', async (_label, sandbox) => {
    mockSandboxRoutes.mockResolvedValue(sandbox);
    const route = await callRoute('/cloud/workspaces/ws-1/sandbox-routes');
    const { sandboxRoutes } = (await route.json()) as {
      sandboxRoutes: unknown;
    };
    const owner = await open();
    await expect(readSandboxRoutesOverWebCore(owner, 'ws-1')).resolves.toEqual(
      sandboxRoutes,
    );
    expect(routeCalls).toEqual([]);
  });

  it("refuses a project the caller cannot see with the route's 404", async () => {
    mockSandboxRoutes.mockRejectedValue(
      new CloudNotFoundError('workspace not found'),
    );
    expect(
      (await callRoute('/cloud/workspaces/other/sandbox-routes')).status,
    ).toBe(404);
    const owner = await open();
    const refused = await readSandboxRoutesOverWebCore(owner, 'other').catch(
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(CloudRequestError);
    expect(refused).toMatchObject({ status: 404 });
    expect(routeCalls).toEqual([]);
  });
});
