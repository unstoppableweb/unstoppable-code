// The web core's slash-invocable inventory and Host tab routes (CAN-6111):
// `core.catalog.invocables.list` and `core.workspace.sandboxRoutes.get`
// answer what `GET /api/cloud/{chats,workspaces}/[id]/invocables` and
// `GET /api/cloud/workspaces/[id]/sandbox-routes` send, from the same
// services, faked at their edges.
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
const mockApiUser = { id: 7, kind: 'api-user' };
jest.mock('@/lib/capabilities/cloud-chat-capability-request', () => ({
  resolveCapabilityProducerContext: async () => ({
    user: mockApiUser,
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
  const { CloudModelLockedError } = jest.requireActual(
    '@/lib/cloud/model-library-error',
  );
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
    // A locked hint is refused, as the model library refuses it.
    resolveEffectiveChatModelDefinitionId: async (
      chat: { modelDefinitionId: string },
      hint?: string,
    ) => {
      if (hint === 'locked-model') throw new CloudModelLockedError('locked');
      return hint ?? chat.modelDefinitionId;
    },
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

import {
  CORE_CATALOG_INVOCABLE_QUERY_DEFINITIONS,
  CORE_CATALOG_QUERY_DEFINITIONS,
  CORE_QUERY_DEFINITIONS,
  CORE_WORKSPACE_SANDBOX_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import { GET as chatInvocablesRoute } from '@/app/api/cloud/chats/[chatId]/invocables/route';
import { GET as workspaceInvocablesRoute } from '@/app/api/cloud/workspaces/[workspaceId]/invocables/route';
import { GET as sandboxRoutesRoute } from '@/app/api/cloud/workspaces/[workspaceId]/sandbox-routes/route';
import { CloudNotFoundError } from '@/lib/cloud/cloud-errors';
import type { CloudWorkspaceSandboxRoutes } from '@/lib/cloud/cloud-service';
import { WEB_CORE_HANDLERS } from '@/lib/web-core/manifest';
import { outcome, webCoreTestSession } from './outcome';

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
// catalog by skill or by plugin, visible but unavailable, and a member of a
// flattened plugin with a harness-projected insertion.
const ROWS = [
  {
    name: 'review',
    description: 'Review the branch',
    insertText: '/review ',
  },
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

const session = webCoreTestSession(7);
const DEFS = {
  ...CORE_CATALOG_INVOCABLE_QUERY_DEFINITIONS,
  ...CORE_WORKSPACE_SANDBOX_QUERY_DEFINITIONS,
};
type Method = keyof typeof DEFS;

/** Calls `method`; an answer must read against its schema. */
async function call(method: Method, params: Record<string, unknown>) {
  const answer = await outcome(
    WEB_CORE_HANDLERS[method].handle({ session, params }),
  );
  if (answer.ok) DEFS[method].result.parse(answer.result);
  else DEFS[method].error.parse(answer.error);
  return answer;
}

/** A REST route's status and JSON body. */
async function rest(
  route: (request: Request, context: never) => Promise<Response>,
  path: string,
  params: Record<string, string>,
): Promise<{ status: number; body: unknown }> {
  const response = await route(new Request(`https://canopy.test${path}`), {
    params: Promise.resolve(params),
  } as never);
  return { status: response.status, body: await response.json() };
}

beforeEach(() => {
  mockChatInventory.mockReset().mockResolvedValue(ROWS);
  mockWorkspaceInventory.mockReset().mockResolvedValue(ROWS);
  mockSandboxRoutes.mockReset();
});

describe('core.catalog.invocables.list', () => {
  it("answers a chat's rows as its REST route sends them, with the model hint", async () => {
    const route = await rest(
      chatInvocablesRoute,
      '/api/cloud/chats/chat-1/invocables?contractVersion=2&modelDefinitionId=hint-model',
      { chatId: 'chat-1' },
    );
    expect(route).toEqual({ status: 200, body: { rows: ROWS } });
    const answer = await call('core.catalog.invocables.list', {
      chatId: 'chat-1',
      modelDefinitionId: 'hint-model',
    });
    expect(answer).toEqual({ ok: true, result: route.body });
    // Both read the chat's own catalog brand and the hinted model.
    expect(mockChatInventory.mock.calls).toEqual([
      [expect.anything(), mockApiUser, 'chat-brand', 'hint-model'],
      [expect.anything(), mockApiUser, 'chat-brand', 'hint-model'],
    ]);
  });

  it("drops a locked model hint for the chat's own model, as REST does", async () => {
    const route = await rest(
      chatInvocablesRoute,
      '/api/cloud/chats/chat-1/invocables?contractVersion=2&modelDefinitionId=locked-model',
      { chatId: 'chat-1' },
    );
    const answer = await call('core.catalog.invocables.list', {
      chatId: 'chat-1',
      modelDefinitionId: 'locked-model',
    });
    expect(answer).toEqual({ ok: true, result: route.body });
    expect(mockChatInventory.mock.calls.map((args) => args[3])).toEqual([
      'chat-model',
      'chat-model',
    ]);
  });

  it("answers a workspace's rows and defaults for the given selections", async () => {
    const query = new URLSearchParams({
      contractVersion: '2',
      modelDefinitionId: 'hint-model',
      pluginSelections: JSON.stringify(SELECTIONS),
    });
    const route = await rest(
      workspaceInvocablesRoute,
      `/api/cloud/workspaces/ws-1/invocables?${query.toString()}`,
      { workspaceId: 'ws-1' },
    );
    expect(route).toEqual({
      status: 200,
      body: { rows: ROWS, defaultPluginSelections: DEFAULTS },
    });
    const answer = await call('core.catalog.invocables.list', {
      workspaceId: 'ws-1',
      modelDefinitionId: 'hint-model',
      pluginSelections: SELECTIONS,
    });
    expect(answer).toEqual({ ok: true, result: route.body });
    const [restCall, coreCall] = mockWorkspaceInventory.mock.calls;
    expect(coreCall).toEqual(restCall);
    expect(coreCall?.slice(1)).toEqual([
      mockApiUser,
      'canopy',
      11,
      'hint-model',
      7,
    ]);
  });

  it("reads a workspace's own defaults without selections", async () => {
    const route = await rest(
      workspaceInvocablesRoute,
      '/api/cloud/workspaces/ws-1/invocables?contractVersion=2',
      { workspaceId: 'ws-1' },
    );
    const answer = await call('core.catalog.invocables.list', {
      workspaceId: 'ws-1',
    });
    expect(answer).toEqual({ ok: true, result: route.body });
    const [restCall, coreCall] = mockWorkspaceInventory.mock.calls;
    expect(coreCall).toEqual(restCall);
    expect(coreCall?.[0]).toEqual(DEFAULTS);
  });

  it('refuses what the routes refuse, and malformed params', async () => {
    expect(
      (
        await rest(chatInvocablesRoute, '/api/cloud/chats/other/invocables', {
          chatId: 'other',
        })
      ).status,
    ).toBe(404);
    expect(
      await call('core.catalog.invocables.list', { chatId: 'other' }),
    ).toMatchObject({ ok: false, error: { kind: 'not_found' } });
    expect(
      (
        await rest(
          workspaceInvocablesRoute,
          '/api/cloud/workspaces/other/invocables',
          { workspaceId: 'other' },
        )
      ).status,
    ).toBe(404);
    expect(
      await call('core.catalog.invocables.list', { workspaceId: 'other' }),
    ).toMatchObject({ ok: false, error: { kind: 'not_found' } });
    for (const params of [
      {},
      { chatId: 'chat-1', workspaceId: 'ws-1' },
      { chatId: 'chat-1', pluginSelections: SELECTIONS },
      { workspaceId: 'ws-1', pluginSelections: { collectionIds: 'all' } },
    ])
      expect(await call('core.catalog.invocables.list', params)).toMatchObject({
        ok: false,
        error: { kind: 'invalid_argument' },
      });
  });
});

describe('core.workspace.sandboxRoutes.get', () => {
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

  it.each([
    ['a project sandbox', live],
    ["a repository project's worktrees", repository],
    [
      'a sandbox Core could not be asked about',
      {
        hostModeEnabled: false,
        sandboxStatus: null,
        declaredPorts: [],
        routes: [],
        expiresAtMs: null,
        warnings: ['The workspace sandbox could not be checked right now.'],
      },
    ],
  ])(
    'answers %s as the REST route does, with ISO times',
    async (_label, routes) => {
      mockSandboxRoutes.mockResolvedValue(routes);
      const route = await rest(
        sandboxRoutesRoute,
        '/api/cloud/workspaces/ws-1/sandbox-routes',
        { workspaceId: 'ws-1' },
      );
      expect(route.status).toBe(200);
      const answer = await call('core.workspace.sandboxRoutes.get', {
        workspaceId: 'ws-1',
      });
      // The REST body with each `expiresAtMs` as an ISO `expiresAt`.
      const iso = (value: unknown): unknown =>
        Array.isArray(value)
          ? value.map(iso)
          : typeof value === 'object' && value !== null
            ? Object.fromEntries(
                Object.entries(value).map(([key, field]) =>
                  key === 'expiresAtMs'
                    ? [
                        'expiresAt',
                        field === null
                          ? null
                          : new Date(Number(field)).toISOString(),
                      ]
                    : [key, iso(field)],
                ),
              )
            : value;
      expect(answer).toEqual({
        ok: true,
        result: iso((route.body as { sandboxRoutes: unknown }).sandboxRoutes),
      });
      expect(mockSandboxRoutes.mock.calls).toEqual([
        [7, 'ws-1'],
        [7, 'ws-1'],
      ]);
    },
  );

  it('refuses a project the caller cannot see, as the route does', async () => {
    mockSandboxRoutes.mockRejectedValue(
      new CloudNotFoundError('workspace not found'),
    );
    expect(
      (
        await rest(
          sandboxRoutesRoute,
          '/api/cloud/workspaces/other/sandbox-routes',
          { workspaceId: 'other' },
        )
      ).status,
    ).toBe(404);
    expect(
      await call('core.workspace.sandboxRoutes.get', { workspaceId: 'other' }),
    ).toMatchObject({
      ok: false,
      error: { kind: 'not_found', code: 'core.workspace.notFound' },
    });
  });
});

it('stays out of the registries the desktop core serves', () => {
  for (const name of [
    'core.catalog.invocables.list',
    'core.workspace.sandboxRoutes.get',
  ]) {
    expect(name in CORE_QUERY_DEFINITIONS).toBe(false);
    expect(name in CORE_CATALOG_QUERY_DEFINITIONS).toBe(false);
  }
});
