/**
 * Cloud plugin marketplaces on the web core (CAN-6924 B6a):
 * core.catalog.marketplace.list, .sync and .delete answer what
 * /api/cloud/plugin-marketplaces answers, through the same service, caller and
 * flag; a sync that fails after its claim is a `failed` result carrying the
 * generation; and the web's marketplace sources go over the web core while
 * its connection serves them, showing what the routes show.
 */
const mockFlag = { on: true };
jest.mock('@/lib/feature-flags/plugin-marketplaces', () => ({
  isCloudPluginMarketplacesEnabled: async () => mockFlag.on,
}));
const mockCaller = {
  user: { id: 7, externalId: 'u-7' },
  brandExternalId: 'canopy',
};
jest.mock('@/lib/capabilities/cloud-chat-capability-request', () => ({
  resolveCapabilityProducerContext: async () => mockCaller,
}));
const mockList = jest.fn();
const mockSync = jest.fn();
const mockDelete = jest.fn();
const mockAdd = jest.fn();
jest.mock('@/lib/plugin-marketplaces/marketplace-service', () => ({
  PluginMarketplaceServiceError: class PluginMarketplaceServiceError extends Error {
    constructor(
      readonly status: number,
      message: string,
      readonly syncGeneration?: number,
      readonly registration?: { created: boolean; marketplace: unknown },
    ) {
      super(message);
    }
  },
  addPluginMarketplace: (...args: unknown[]) => mockAdd(...args),
  listPluginMarketplaces: (...args: unknown[]) => mockList(...args),
  syncOwnedPluginMarketplace: (...args: unknown[]) => mockSync(...args),
  deleteOwnedPluginMarketplace: (...args: unknown[]) => mockDelete(...args),
}));
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
// The account client's routes: each call is recorded, none answered unless a
// case says how.
const mockRoute = jest.fn();
jest.mock('@/lib/backend-api/base', () => ({
  ...jest.requireActual('@/lib/backend-api/base'),
  fetchBackendUrl: (...args: unknown[]) => mockRoute(...args),
}));

import {
  CANOPY_JSON_RPC_ERROR_CODES,
  CanopyJsonRpcOperationErrorObjectSchema,
  CORE_CATALOG_MARKETPLACE_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MARKETPLACE_QUERY_DEFINITIONS,
  CORE_INSTRUCTION_DEFINITIONS,
  CORE_QUERY_DEFINITIONS,
  composeCanopyOperationEnvelopes,
  type CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';
import { z } from 'zod';
import { createAccountCanopyClient } from '@/lib/canopy-client/account-canopy-client';
import { PluginMarketplaceServiceError as MockServiceError } from '@/lib/plugin-marketplaces/marketplace-service';
import { createHttpMarketplaceSourceAddSession } from '@/lib/canopy-client/marketplace-source-add-session';
import {
  createHttpMarketplaceSourcesClient,
  MARKETPLACE_SOURCE_FORBIDDEN_TEXT,
  toCloudMarketplaceSource,
} from '@/lib/canopy-client/marketplace-sources-http';
import {
  WEB_CORE_CLIENT_DEFINITIONS,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';
import { WEB_CORE_CATALOG_MARKETPLACE_HANDLERS } from '../catalogs/marketplaces';
import { outcome, webCoreTestSession } from './outcome';

const ID = '00000000-0000-4000-8000-0000000000d1';
const SHA = 'a'.repeat(40);
const NEXT = 'b'.repeat(40);
const LIST = 'core.catalog.marketplace.list';
const SYNC = 'core.catalog.marketplace.sync';
const DELETE = 'core.catalog.marketplace.delete';
const ADD = 'core.catalog.marketplace.add';
const session = webCoreTestSession(7);

/** One marketplace as the service's view, which the route answers. */
const view = {
  actions: { update: true, remove: true },
  owner: { type: 'user', id: 'u-7', name: 'Test user' },
  externalId: ID,
  displayName: 'Acme plugins',
  source: { type: 'github', owner: 'acme', repo: 'plugins', ref: 'main' },
  pinnedRevision: SHA,
  syncStatus: 'SYNCED',
  lastSyncAt: '2026-12-01T10:00:00.000Z',
  lastSyncError: null,
  ownerType: 'USER',
  plugins: [
    {
      owner: { type: 'user', id: 'u-7', name: 'Test user' },
      externalId: 'p-1',
      pluginKey: 'lint',
      name: 'Lint',
      description: 'Lints things.',
      version: '1.2.0',
      author: { name: 'Acme' },
      categories: ['quality'],
      contentHash: null,
      hasSkills: true,
      hasCommands: false,
      hasAgents: false,
      mcpOnly: false,
      hooksStripped: false,
      syncError: null,
      skillAudit: null,
      sourceUrl: 'https://github.com/acme/plugins/tree/' + SHA + '/lint',
      license: 'MIT',
      updatedAt: '2026-12-01T10:00:00.000Z',
    },
  ],
  createdAt: '2026-11-01T10:00:00.000Z',
  updatedAt: '2026-12-01T10:00:00.000Z',
};

const syncResult = (status: 'preview' | 'applied' | 'revision-mismatch') => ({
  applied: status === 'applied',
  status,
  revision: status === 'revision-mismatch' ? NEXT : SHA,
  diff: { added: ['fmt'], removed: [], changed: ['lint'] },
  plugins: [
    {
      pluginKey: 'lint',
      name: 'Lint',
      description: 'Lints things.',
      syncError: null,
      hooksStripped: false,
      mcpOnly: false,
      sourceUrl: null,
      license: null,
      securityAudit: null,
    },
  ],
  syncGeneration: 4,
});

/** A post-claim failure's registration, the fixture typed as the service's view. */
const registration = (marketplace: unknown) =>
  ({ created: true, marketplace }) as never;

const operation = (name: string) => {
  const served = WEB_CORE_CATALOG_MARKETPLACE_HANDLERS[name];
  if (!served) throw new Error(`${name} is not served`);
  return served;
};

async function call(name: string, params: Record<string, unknown>) {
  const served = operation(name);
  const answer = await outcome(served.handle({ session, params }));
  // A served result validates against the operation's own schema.
  if (answer.ok && 'result' in served.definition)
    served.definition.result.parse(answer.result);
  return answer;
}

beforeEach(() => {
  mockFlag.on = true;
  mockList.mockReset().mockResolvedValue([view]);
  mockSync.mockReset();
  mockDelete.mockReset();
  mockAdd.mockReset();
  mockRoute
    .mockReset()
    .mockRejectedValue(new Error('the routes are not called here'));
});

describe('core.catalog.marketplace.* on the web core', () => {
  it('is web-core only: the client may call it, the shared registries hold none of it', () => {
    for (const name of [LIST, SYNC, DELETE]) {
      expect(name in CORE_QUERY_DEFINITIONS).toBe(false);
      expect(name in CORE_INSTRUCTION_DEFINITIONS).toBe(false);
    }
    expect(WEB_CORE_CLIENT_DEFINITIONS.queries[LIST]).toBe(
      CORE_CATALOG_MARKETPLACE_QUERY_DEFINITIONS[LIST],
    );
    expect(WEB_CORE_CLIENT_DEFINITIONS.instructions[SYNC]).toBe(
      CORE_CATALOG_MARKETPLACE_INSTRUCTION_DEFINITIONS[SYNC],
    );
    expect(WEB_CORE_CLIENT_DEFINITIONS.instructions[DELETE]).toBe(
      CORE_CATALOG_MARKETPLACE_INSTRUCTION_DEFINITIONS[DELETE],
    );
  });

  it('is unavailable with the flag off or to a guest', async () => {
    mockFlag.on = false;
    for (const name of [LIST, SYNC, DELETE])
      expect(await operation(name).available?.(session)).toBe(false);
    mockFlag.on = true;
    const guest = webCoreTestSession(8);
    const anonymous = { ...guest, user: { ...guest.user, isAnonymous: true } };
    expect(await operation(LIST).available?.(anonymous)).toBe(false);
    expect(await operation(LIST).available?.(session)).toBe(true);
  });

  it('is unavailable to a desktop key: the desktop keeps its own marketplaces path', async () => {
    const desktop = {
      ...session,
      auth: { kind: 'desktop-key' as const, userApiKeyId: 3 },
    };
    for (const name of [LIST, SYNC, DELETE])
      expect(await operation(name).available?.(desktop)).toBe(false);
  });

  it('never replays a sync, since each claims a newer generation; a delete may repeat', () => {
    expect(
      CORE_CATALOG_MARKETPLACE_INSTRUCTION_DEFINITIONS[SYNC].idempotency,
    ).toBe('none');
    expect(
      CORE_CATALOG_MARKETPLACE_INSTRUCTION_DEFINITIONS[DELETE].idempotency,
    ).toBe('inherent');
  });

  it("lists the route's rows for the caller, scoped as the route's shareScope", async () => {
    const listed = await call(LIST, {});
    expect(listed).toEqual({
      ok: true,
      result: {
        marketplaces: [
          {
            marketplaceId: ID,
            displayName: 'Acme plugins',
            owner: { type: 'user', id: 'u-7', name: 'Test user' },
            source: {
              type: 'github',
              owner: 'acme',
              repo: 'plugins',
              ref: 'main',
              skill: null,
            },
            pinnedRevision: SHA,
            syncStatus: 'synced',
            lastSyncAt: '2026-12-01T10:00:00.000Z',
            lastSyncError: null,
            plugins: [
              {
                pluginKey: 'lint',
                name: 'Lint',
                description: 'Lints things.',
                version: '1.2.0',
                author: 'Acme',
                categories: ['quality'],
                syncError: null,
                hooksStripped: false,
                mcpOnly: false,
                sourceUrl: view.plugins[0]?.sourceUrl,
                license: 'MIT',
              },
            ],
            actions: { update: true, remove: true },
          },
        ],
      },
    });
    expect(mockList).toHaveBeenLastCalledWith(
      mockCaller.user,
      'canopy',
      new URLSearchParams(),
    );
    await call(LIST, { scope: { kind: 'personal' } });
    expect(mockList.mock.lastCall?.[2].toString()).toBe('shareScope=private');
    const org = '00000000-0000-4000-8000-0000000000e1';
    await call(LIST, { scope: { kind: 'organization', organizationId: org } });
    expect(mockList.mock.lastCall?.[2].toString()).toBe(
      `shareScope=organization&organizationId=${org}`,
    );
    mockList.mockRejectedValueOnce(
      new MockServiceError(400, 'A valid organizationId is required'),
    );
    expect(
      await call(LIST, {
        scope: { kind: 'organization', organizationId: org },
      }),
    ).toMatchObject({
      ok: false,
      error: {
        kind: 'invalid_argument',
        code: 'core.catalog.marketplaceInvalid',
      },
    });
  });

  it('answers a result outside its schema as internal, never forwarding it', async () => {
    mockList.mockResolvedValueOnce([{ ...view, lastSyncAt: 'yesterday' }]);
    expect(
      await outcome(operation(LIST).handle({ session, params: {} })),
    ).toMatchObject({
      ok: false,
      error: { kind: 'internal' },
    });
  });

  it('previews, applies pinned to the preview, and answers a moved revision as a result', async () => {
    mockSync.mockResolvedValueOnce(syncResult('preview'));
    expect(
      await call(SYNC, {
        marketplaceId: ID,
        mode: 'preview',
        expectedRevision: null,
      }),
    ).toMatchObject({
      ok: true,
      result: { status: 'preview', syncGeneration: 4 },
    });
    expect(mockSync).toHaveBeenLastCalledWith(mockCaller.user, ID, {
      confirm: false,
    });
    mockSync.mockResolvedValueOnce(syncResult('applied'));
    expect(
      await call(SYNC, {
        marketplaceId: ID,
        mode: 'apply',
        expectedRevision: SHA,
      }),
    ).toMatchObject({ ok: true, result: { status: 'applied', applied: true } });
    expect(mockSync).toHaveBeenLastCalledWith(mockCaller.user, ID, {
      confirm: true,
      expectedRevision: SHA,
    });
    mockSync.mockResolvedValueOnce(syncResult('revision-mismatch'));
    expect(
      await call(SYNC, {
        marketplaceId: ID,
        mode: 'apply',
        expectedRevision: SHA,
      }),
    ).toMatchObject({
      ok: true,
      result: { status: 'revision-mismatch', revision: NEXT },
    });
    expect(
      await call(SYNC, {
        marketplaceId: ID,
        mode: 'apply',
        expectedRevision: null,
      }),
    ).toMatchObject({ ok: false, error: { kind: 'invalid_argument' } });
  });

  it('answers a failure after the claim as `failed` with its generation, one before it as an error', async () => {
    mockSync.mockRejectedValueOnce(
      new MockServiceError(422, 'Marketplace sync failed: no manifest', 9),
    );
    expect(
      await call(SYNC, {
        marketplaceId: ID,
        mode: 'preview',
        expectedRevision: null,
      }),
    ).toEqual({
      ok: true,
      result: {
        status: 'failed',
        syncError: 'Marketplace sync failed: no manifest',
        syncGeneration: 9,
      },
    });
    mockSync.mockRejectedValueOnce(
      new MockServiceError(422, 'Marketplace sync failed: busy'),
    );
    expect(
      await call(SYNC, {
        marketplaceId: ID,
        mode: 'preview',
        expectedRevision: null,
      }),
    ).toMatchObject({
      ok: false,
      error: {
        kind: 'failed_precondition',
        code: 'core.catalog.marketplaceSyncFailed',
      },
    });
    mockSync.mockRejectedValueOnce(
      new MockServiceError(
        403,
        'SYSTEM plugin marketplaces cannot be modified',
      ),
    );
    expect(
      await call(SYNC, {
        marketplaceId: ID,
        mode: 'preview',
        expectedRevision: null,
      }),
    ).toMatchObject({
      ok: false,
      error: {
        kind: 'permission_denied',
        code: 'core.catalog.marketplaceForbidden',
      },
    });
    expect(
      await call(SYNC, {
        marketplaceId: 'nope',
        mode: 'preview',
        expectedRevision: null,
      }),
    ).toMatchObject({
      ok: false,
      error: { kind: 'not_found', code: 'core.catalog.marketplaceNotFound' },
    });
    expect(mockSync).toHaveBeenCalledTimes(3);
  });

  it('deletes, or only a staged one at its generation', async () => {
    mockDelete.mockResolvedValueOnce(true);
    expect(
      await call(DELETE, {
        marketplaceId: ID,
        staged: false,
        expectedSyncGeneration: null,
      }),
    ).toEqual({ ok: true, result: { marketplaceId: ID, deleted: true } });
    expect(mockDelete).toHaveBeenLastCalledWith(mockCaller.user, ID, {
      onlyIfStaged: false,
    });
    mockDelete.mockResolvedValueOnce(false);
    expect(
      await call(DELETE, {
        marketplaceId: ID,
        staged: true,
        expectedSyncGeneration: 4,
      }),
    ).toEqual({ ok: true, result: { marketplaceId: ID, deleted: false } });
    expect(mockDelete).toHaveBeenLastCalledWith(mockCaller.user, ID, {
      onlyIfStaged: true,
      expectedSyncGeneration: 4,
    });
    mockDelete.mockRejectedValueOnce(
      new MockServiceError(404, 'Plugin marketplace not found'),
    );
    expect(
      await call(DELETE, {
        marketplaceId: ID,
        staged: false,
        expectedSyncGeneration: null,
      }),
    ).toMatchObject({
      ok: false,
      error: { kind: 'not_found', code: 'core.catalog.marketplaceNotFound' },
    });
  });
});

describe('core.catalog.marketplace.sync revision 2 (B6b)', () => {
  it("serves each plugin's audit only at revision 2, and B6a's output exactly without it", async () => {
    const preview = syncResult('preview');
    const audit = { level: 'critical', socketAlerts: 3 };
    const { securityAudit, ...b6aPlugin } = preview.plugins[0];
    expect(securityAudit).toBeNull();
    mockSync.mockResolvedValue({
      ...preview,
      plugins: [{ ...preview.plugins[0], securityAudit: audit }],
    });
    const params = {
      marketplaceId: ID,
      mode: 'preview',
      expectedRevision: null,
    };
    // A tab on B6a's bundle decodes each plugin strictly, without the audit.
    expect(await call(SYNC, params)).toEqual({
      ok: true,
      result: expect.objectContaining({ plugins: [b6aPlugin] }),
    });
    expect(await call(SYNC, { ...params, revision: 2 })).toMatchObject({
      ok: true,
      result: { plugins: [{ securityAudit: audit }] },
    });
    // The manifest's advertisement is asserted in catalog-authors-ops.test.ts,
    // which loads the manifest.
  });
});

describe('core.catalog.marketplace.add on the web core', () => {
  it('answers a committed add with an invalid plugin audit dropped, not refused', async () => {
    const preview = syncResult('preview');
    mockAdd.mockResolvedValueOnce({
      marketplace: view,
      sync: {
        ...preview,
        plugins: [
          {
            ...preview.plugins[0],
            securityAudit: { level: 'high', socketAlerts: 1.5 },
          },
        ],
      },
      created: true,
    });
    expect(await call(ADD, { source: 'acme/plugins@main' })).toMatchObject({
      ok: true,
      result: {
        sync: { syncGeneration: 4, plugins: [{ securityAudit: null }] },
      },
    });
  });

  const listed = () =>
    expect.objectContaining({ marketplaceId: ID, displayName: 'Acme plugins' });

  it('is web-core only, browser-only, and never replayed', async () => {
    expect(ADD in CORE_INSTRUCTION_DEFINITIONS).toBe(false);
    expect(WEB_CORE_CLIENT_DEFINITIONS.instructions[ADD]).toBe(
      CORE_CATALOG_MARKETPLACE_INSTRUCTION_DEFINITIONS[ADD],
    );
    expect(
      CORE_CATALOG_MARKETPLACE_INSTRUCTION_DEFINITIONS[ADD].idempotency,
    ).toBe('none');
    const desktop = {
      ...session,
      auth: { kind: 'desktop-key' as const, userApiKeyId: 3 },
    };
    expect(await operation(ADD).available?.(desktop)).toBe(false);
    mockFlag.on = false;
    expect(await operation(ADD).available?.(session)).toBe(false);
  });

  it('registers a new source staged, with its preview, or adopts a concurrent one', async () => {
    mockAdd.mockResolvedValueOnce({
      marketplace: view,
      sync: syncResult('preview'),
      created: true,
    });
    expect(await call(ADD, { source: 'acme/plugins@main' })).toEqual({
      ok: true,
      result: {
        created: true,
        marketplace: listed(),
        sync: expect.objectContaining({ status: 'preview', applied: false }),
      },
    });
    expect(mockAdd).toHaveBeenLastCalledWith(
      mockCaller.user,
      expect.objectContaining({
        type: 'github',
        owner: 'acme',
        repo: 'plugins',
        ref: 'main',
      }),
    );
    mockAdd.mockResolvedValueOnce({
      marketplace: view,
      sync: syncResult('preview'),
      created: false,
    });
    expect(await call(ADD, { source: 'acme/plugins@main' })).toMatchObject({
      ok: true,
      result: { created: false },
    });
  });

  it('refuses a bad source as invalid and a vanished concurrent registration as a conflict', async () => {
    expect(await call(ADD, { source: 'not a source' })).toMatchObject({
      ok: false,
      error: {
        kind: 'invalid_argument',
        code: 'core.catalog.marketplaceInvalid',
      },
    });
    expect(mockAdd).not.toHaveBeenCalled();
    mockAdd.mockRejectedValueOnce(
      new MockServiceError(
        409,
        'Marketplace registration conflicted with a concurrent request',
      ),
    );
    expect(await call(ADD, { source: 'acme/plugins' })).toMatchObject({
      ok: false,
      error: { kind: 'conflict' },
    });
  });

  it('answers a failure after the claim as `failed` with its generation, one before it as an error', async () => {
    mockAdd.mockRejectedValueOnce(
      new MockServiceError(
        422,
        'Marketplace registration failed: no manifest',
        9,
        registration(view),
      ),
    );
    expect(await call(ADD, { source: 'acme/plugins' })).toEqual({
      ok: true,
      result: {
        created: true,
        marketplace: listed(),
        sync: {
          status: 'failed',
          syncError: 'Marketplace registration failed: no manifest',
          syncGeneration: 9,
        },
      },
    });
    // The service removed the row it created.
    mockAdd.mockRejectedValueOnce(
      new MockServiceError(
        422,
        'Marketplace registration failed: no manifest',
        9,
        registration(null),
      ),
    );
    expect(await call(ADD, { source: 'acme/plugins' })).toMatchObject({
      ok: true,
      result: { created: true, marketplace: null, sync: { status: 'failed' } },
    });
    mockAdd.mockRejectedValueOnce(
      new MockServiceError(422, 'Marketplace registration failed: busy'),
    );
    expect(await call(ADD, { source: 'acme/plugins' })).toMatchObject({
      ok: false,
      error: {
        kind: 'failed_precondition',
        code: 'core.catalog.marketplaceSyncFailed',
      },
    });
  });
});

describe("the web's marketplace sources over the web core", () => {
  /** A refusal as the client reads it: the JSON-RPC error's `data`, parsed. */
  function overTheWire(method: string, error: CanopyErrorPayload) {
    const definition =
      CORE_CATALOG_MARKETPLACE_QUERY_DEFINITIONS[method as typeof LIST] ??
      CORE_CATALOG_MARKETPLACE_INSTRUCTION_DEFINITIONS[
        method as typeof SYNC | typeof DELETE
      ];
    const response = composeCanopyOperationEnvelopes(
      method,
      definition,
    ).response.parse({
      jsonrpc: '2.0',
      id: 1,
      error: {
        code: CANOPY_JSON_RPC_ERROR_CODES[error.kind],
        message: error.message,
        data: error,
      },
    });
    return z
      .strictObject({
        jsonrpc: z.literal('2.0'),
        id: z.literal(1),
        error: CanopyJsonRpcOperationErrorObjectSchema,
      })
      .parse(response).error.data;
  }

  /** A live connection whose calls run the served handlers. */
  function connection(
    unserved = false,
    refusal?: CanopyErrorPayload,
    syncRevision = 2,
  ): WebCoreConnection & { calls: string[]; options: unknown[] } {
    const calls: string[] = [];
    const options: unknown[] = [];
    return {
      calls,
      options,
      schemaRevision: (method: string) => (method === SYNC ? syncRevision : 1),
      getSnapshot: () => ({
        state: 'online',
        authorityId: 'web',
        generation: 1,
        error: null,
      }),
      subscribe: () => () => undefined,
      signal: new AbortController().signal,
      invoker: {
        async request(
          method: string,
          params: Record<string, unknown>,
          callOptions?: unknown,
        ) {
          calls.push(method);
          options.push(callOptions);
          // An older web core, mid-deploy, that does not serve the operation.
          if (unserved)
            return {
              ok: false as const,
              error: {
                kind: 'capability_unavailable',
                message: 'Not served.',
                retry: { kind: 'never' },
              },
            };
          if (refusal) return { ok: false as const, error: refusal };
          const answer = await call(method, params);
          return answer.ok
            ? { ok: true as const, value: answer.result }
            : { ok: false as const, error: overTheWire(method, answer.error) };
        },
      },
      close: async () => undefined,
    } as unknown as WebCoreConnection & { calls: string[]; options: unknown[] };
  }

  const routeless = async (): Promise<never> => {
    throw new Error('the routes are not called while the web core serves');
  };

  it('lists the same sources the route shows', async () => {
    const webCore = connection();
    const client = createHttpMarketplaceSourcesClient({
      fetch: routeless,
      webCore: () => webCore,
    });
    const { sources } = await client.list();
    expect(webCore.calls).toEqual([LIST]);
    expect(sources).toEqual([toCloudMarketplaceSource(view)]);
  });

  it('updates through a reviewed preview and an apply pinned to it', async () => {
    mockSync
      .mockResolvedValueOnce(syncResult('preview'))
      .mockResolvedValueOnce(syncResult('applied'));
    const webCore = connection();
    const reviewed: unknown[] = [];
    const client = createHttpMarketplaceSourcesClient({
      fetch: routeless,
      webCore: () => webCore,
      reviewUpdate: async (review) => {
        reviewed.push(review);
        return true;
      },
    });
    await client.update(ID);
    expect(reviewed).toEqual([
      expect.objectContaining({
        revision: SHA,
        added: ['fmt'],
        changed: ['lint'],
      }),
    ]);
    expect(mockSync.mock.calls.map((args) => args[2])).toEqual([
      { confirm: false },
      { confirm: true, expectedRevision: SHA },
    ]);
  });

  it("shows a failed sync's error and a refusal as the route's would read", async () => {
    mockSync.mockRejectedValueOnce(
      new MockServiceError(422, 'Marketplace sync failed: no manifest', 9),
    );
    const webCore = connection();
    const client = createHttpMarketplaceSourcesClient({
      fetch: routeless,
      webCore: () => webCore,
    });
    await expect(client.update(ID)).rejects.toThrow(
      'Marketplace sync failed: no manifest',
    );
    mockSync.mockRejectedValueOnce(new MockServiceError(403, 'System'));
    await expect(client.update(ID)).rejects.toThrow(
      MARKETPLACE_SOURCE_FORBIDDEN_TEXT,
    );
  });

  it('removes over the web core, and a missing one counts as removed', async () => {
    const webCore = connection();
    const client = createHttpMarketplaceSourcesClient({
      fetch: routeless,
      webCore: () => webCore,
    });
    mockDelete.mockResolvedValueOnce(true);
    expect(await client.remove(ID)).toEqual({ removed: true });
    mockDelete.mockRejectedValueOnce(
      new MockServiceError(404, 'Plugin marketplace not found'),
    );
    expect(await client.remove(ID)).toEqual({ removed: true });
    expect(webCore.calls).toEqual([DELETE, DELETE]);
  });

  it("doesn't count an uncoded not_found as removed: only the marketplace's own", async () => {
    // The connection's refusal of a call without a live lease, code-free.
    const leaseRequired = overTheWire(DELETE, {
      kind: 'not_found',
      message:
        'This operation requires a live client lease on this connection.',
      retry: { kind: 'never' },
    });
    const client = createHttpMarketplaceSourcesClient({
      fetch: routeless,
      webCore: () => connection(false, leaseRequired),
    });
    await expect(client.remove(ID)).rejects.toThrow();
  });

  it('takes the route for each operation an older web core does not serve', async () => {
    const routes: string[] = [];
    let deleted = false;
    const fetch = async (path: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      routes.push(`${method} ${path}`);
      if (method === 'GET')
        return Response.json({ marketplaces: deleted ? [] : [view] });
      if (method === 'DELETE') {
        deleted = true;
        return Response.json({ deleted: true });
      }
      const body: unknown = JSON.parse(String(init?.body));
      const apply =
        typeof body === 'object' && body !== null && 'confirm' in body;
      return Response.json({
        sync: syncResult(apply ? 'applied' : 'preview'),
      });
    };
    const webCore = connection(true);
    const client = createHttpMarketplaceSourcesClient({
      fetch,
      webCore: () => webCore,
      reviewUpdate: async () => true,
    });
    expect((await client.list()).sources).toEqual([
      toCloudMarketplaceSource(view),
    ]);
    await client.update(ID);
    // Removed only once the route deleted it.
    expect(await client.remove(ID)).toEqual({ removed: true });
    expect(deleted).toBe(true);
    expect(webCore.calls).toEqual([LIST, LIST, SYNC, SYNC, LIST, DELETE]);
    expect(routes).toEqual([
      'GET /cloud/plugin-marketplaces',
      'GET /cloud/plugin-marketplaces',
      `POST /cloud/plugin-marketplaces/${ID}/sync`,
      `POST /cloud/plugin-marketplaces/${ID}/sync`,
      'GET /cloud/plugin-marketplaces',
      `DELETE /cloud/plugin-marketplaces/${ID}`,
    ]);
  });

  it("keeps a marketplace the route did not delete, when the web core doesn't serve Remove", async () => {
    const fetch = async (path: string, init?: RequestInit) =>
      init?.method === 'DELETE'
        ? Response.json({ deleted: false })
        : Response.json({ marketplaces: [view] });
    const client = createHttpMarketplaceSourcesClient({
      fetch,
      webCore: () => connection(true),
    });
    await expect(client.remove(ID)).rejects.toThrow(
      'The marketplace could not be removed.',
    );
  });

  describe('adding a marketplace over the web core (B6b)', () => {
    /** A fresh session, its own route stub, so no registration lease is shared. */
    const adding = (
      webCore: WebCoreConnection | null,
      fetch: (
        path: string,
        init?: RequestInit,
      ) => Promise<Response> = async () => {
        throw new Error('the routes are not called while the web core serves');
      },
    ) =>
      createHttpMarketplaceSourceAddSession({
        request: (path, init) => fetch(path, init),
        webCore: () => webCore,
        isCurrent: () => true,
        canCleanup: () => true,
      });
    const staged = (created: boolean) =>
      mockAdd.mockResolvedValueOnce({
        marketplace: view,
        sync: syncResult('preview'),
        created,
      });
    const failedAdd = (marketplace: unknown) =>
      mockAdd.mockRejectedValueOnce(
        new MockServiceError(
          422,
          'Marketplace registration failed: no manifest',
          9,
          registration(marketplace),
        ),
      );

    beforeEach(() => {
      mockList.mockResolvedValue([]);
    });

    it('registers, previews and confirms over the operations', async () => {
      staged(true);
      mockSync.mockResolvedValueOnce(syncResult('applied'));
      const webCore = connection();
      const add = adding(webCore);
      await add.submit('acme/plugins@main');
      expect(add.getSnapshot()).toMatchObject({
        phase: 'review',
        review: { sourceId: ID, revision: SHA, canConfirm: true },
      });
      await add.confirm();
      expect(add.getSnapshot()).toEqual({
        phase: 'complete',
        result: { sourceId: ID, appliedRevision: SHA },
      });
      expect(webCore.calls).toEqual([LIST, ADD, SYNC]);
      expect(mockSync.mock.lastCall?.[2]).toEqual({
        confirm: true,
        expectedRevision: SHA,
      });
    });

    it("cleans up a staged registration it created on cancel, at the add's generation, with keepalive", async () => {
      staged(true);
      mockDelete.mockResolvedValueOnce(true);
      const webCore = connection();
      const add = adding(webCore);
      await add.submit('acme/plugins@main');
      await add.cancel();
      expect(mockDelete).toHaveBeenLastCalledWith(mockCaller.user, ID, {
        onlyIfStaged: true,
        expectedSyncGeneration: 4,
      });
      expect(webCore.options[webCore.calls.indexOf(DELETE)]).toEqual({
        keepalive: true,
      });
    });

    it('never cleans up a concurrent registration it adopted', async () => {
      staged(false);
      const webCore = connection();
      const add = adding(webCore);
      await add.submit('acme/plugins@main');
      await add.cancel();
      expect(webCore.calls).toEqual([LIST, ADD]);
      expect(mockDelete).not.toHaveBeenCalled();
    });

    it("arms the cleanup at the failed sync's generation when its row is still there", async () => {
      failedAdd(view);
      mockDelete.mockResolvedValueOnce(true);
      const webCore = connection();
      const add = adding(webCore);
      await add.submit('acme/plugins@main');
      expect(add.getSnapshot()).toMatchObject({
        phase: 'review',
        error: 'Marketplace registration failed: no manifest',
        review: { sourceId: ID, canConfirm: false },
      });
      await add.cancel();
      expect(mockDelete).toHaveBeenLastCalledWith(mockCaller.user, ID, {
        onlyIfStaged: true,
        expectedSyncGeneration: 9,
      });
      expect(webCore.options[webCore.calls.indexOf(DELETE)]).toEqual({
        keepalive: true,
      });
    });

    it('shows the sync error and removes nothing when the service removed its row', async () => {
      failedAdd(null);
      const webCore = connection();
      const add = adding(webCore);
      await add.submit('acme/plugins@main');
      expect(add.getSnapshot()).toEqual({
        phase: 'input',
        error: 'Marketplace registration failed: no manifest',
      });
      await add.cancel();
      expect(webCore.calls).toEqual([LIST, ADD]);
    });

    it("reads a conflict as the route's 409 does", async () => {
      const message =
        'Marketplace registration conflicted with a concurrent request';
      mockAdd.mockRejectedValueOnce(new MockServiceError(409, message));
      const overOps = adding(connection());
      await overOps.submit('acme/plugins@main');
      const overRoutes = adding(null, async (path, init) =>
        init?.method === 'POST'
          ? Response.json({ error: message }, { status: 409 })
          : Response.json({ marketplaces: [] }),
      );
      await overRoutes.submit('acme/plugins@main');
      expect(overOps.getSnapshot()).toEqual(overRoutes.getSnapshot());
      expect(overOps.getSnapshot()).toEqual({ phase: 'input', error: message });
    });

    it('takes the route for each step an older web core does not serve', async () => {
      const routes: string[] = [];
      const fetch = async (path: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        routes.push(`${method} ${path}`);
        if (method === 'GET') return Response.json({ marketplaces: [] });
        if (path === '/cloud/plugin-marketplaces')
          return Response.json(
            { marketplace: view, sync: syncResult('preview'), created: true },
            { status: 201 },
          );
        return Response.json({ sync: syncResult('applied') });
      };
      const webCore = connection(true);
      const add = adding(webCore, fetch);
      await add.submit('acme/plugins@main');
      await add.confirm();
      expect(add.getSnapshot()).toMatchObject({ phase: 'complete' });
      expect(webCore.calls).toEqual([LIST, ADD, SYNC]);
      expect(routes).toEqual([
        'GET /cloud/plugin-marketplaces',
        'POST /cloud/plugin-marketplaces',
        `POST /cloud/plugin-marketplaces/${ID}/sync`,
      ]);
    });

    it("keeps each plugin's security audit for the review", async () => {
      const preview = syncResult('preview');
      const audit = { level: 'high', socketAlerts: 2 };
      mockAdd.mockResolvedValueOnce({
        marketplace: view,
        sync: {
          ...preview,
          plugins: [{ ...preview.plugins[0], securityAudit: audit }],
        },
        created: true,
      });
      const add = adding(connection());
      await add.submit('acme/plugins@main');
      expect(add.getSnapshot()).toMatchObject({
        phase: 'review',
        review: { plugins: [{ pluginKey: 'lint', securityAudit: audit }] },
      });
    });

    /** Routes the session took, each answered as a server failure. */
    const recorded = () => {
      const routes: string[] = [];
      const fetch = async (path: string, init?: RequestInit) => {
        routes.push(`${init?.method ?? 'GET'} ${path}`);
        return Response.json({ error: 'Down.' }, { status: 500 });
      };
      return { routes, fetch };
    };

    /** A connection that holds `method` until released, then doesn't serve it. */
    const holding = (method: string) => {
      const live = connection();
      let release = (): void => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let reached = (): void => undefined;
      const sent = new Promise<void>((resolve) => {
        reached = resolve;
      });
      const webCore = {
        ...live,
        invoker: {
          async request(
            name: string,
            params: Record<string, unknown>,
            callOptions?: unknown,
          ) {
            if (name !== method)
              return live.invoker.request(name, params, callOptions as never);
            reached();
            await gate;
            return {
              ok: false as const,
              error: {
                kind: 'capability_unavailable',
                message: 'Not served.',
                retry: { kind: 'never' },
              },
            };
          },
        },
      } as unknown as WebCoreConnection;
      return { webCore, sent, release };
    };

    it.each([
      ['registering', ADD],
      ['previewing', SYNC],
      ['confirming', SYNC],
    ] as const)(
      "doesn't take the route once closed while %s",
      async (step, method) => {
        const source = `acme/closed-${step}@main`;
        if (step !== 'registering') staged(true);
        mockDelete.mockResolvedValue(true);
        const held = holding(step === 'registering' ? ADD : '');
        const { routes, fetch } = recorded();
        let webCore = held.webCore;
        const add = createHttpMarketplaceSourceAddSession({
          request: (path, init) => fetch(path, init),
          webCore: () => webCore,
          isCurrent: () => true,
          canCleanup: () => true,
        });
        let running: Promise<void>;
        let pending = held;
        if (step === 'registering') running = add.submit(source);
        else {
          await add.submit(source);
          pending = holding(method);
          webCore = pending.webCore;
          running = step === 'previewing' ? add.retryPreview() : add.confirm();
        }
        await pending.sent;
        await add.cancel();
        pending.release();
        await running;
        expect(routes).toEqual([]);
        // A staged registration this session created is still cleaned up.
        if (step !== 'registering')
          expect(mockDelete).toHaveBeenLastCalledWith(mockCaller.user, ID, {
            onlyIfStaged: true,
            expectedSyncGeneration: 4,
          });
      },
    );

    it("doesn't take the cleanup's route once the account moved on", async () => {
      staged(true);
      const held = holding(DELETE);
      const { routes, fetch } = recorded();
      let cleanable = true;
      const add = createHttpMarketplaceSourceAddSession({
        request: (path, init) => fetch(path, init),
        webCore: () => held.webCore,
        isCurrent: () => true,
        canCleanup: () => cleanable,
      });
      await add.submit('acme/cleanup-moved@main');
      const cancelled = add.cancel();
      await held.sent;
      cleanable = false;
      held.release();
      await cancelled;
      expect(routes).toEqual([]);
    });

    it('takes the route, and releases the source, when the connection is down', async () => {
      // A connection with no live client: aborted, and offline for every call.
      const down = {
        ...connection(),
        signal: AbortSignal.abort(),
        invoker: {
          request: async () => ({
            ok: false as const,
            error: {
              kind: 'unavailable',
              message: 'The cloud core is offline.',
              retry: { kind: 'same_request' },
            },
          }),
        },
      } as unknown as WebCoreConnection;
      const routes: string[] = [];
      const fetch = async (path: string, init?: RequestInit) => {
        routes.push(`${init?.method ?? 'GET'} ${path}`);
        return init?.method === 'POST'
          ? Response.json(
              { marketplace: view, sync: syncResult('preview'), created: true },
              { status: 201 },
            )
          : Response.json({ marketplaces: [] });
      };
      // One request callback, so both sessions share one reservation scope.
      const request = (path: string, init?: RequestInit) => fetch(path, init);
      const session = () =>
        createHttpMarketplaceSourceAddSession({
          request,
          webCore: () => down,
          isCurrent: () => true,
          canCleanup: () => true,
        });
      const add = session();
      await add.submit('acme/offline@main');
      expect(add.getSnapshot()).toMatchObject({ phase: 'review' });
      expect(routes).toEqual([
        'GET /cloud/plugin-marketplaces',
        'POST /cloud/plugin-marketplaces',
      ]);
      // The source's reservation was released: a second add isn't held back.
      const again = session();
      await again.submit('acme/offline@main');
      expect(again.getSnapshot()).toMatchObject({ phase: 'review' });
    });

    it.each(['previewing', 'confirming'] as const)(
      "takes the route, which carries each plugin's audit, while %s over a web core without sync revision 2",
      async (step) => {
        staged(true);
        const preview = syncResult('preview');
        const audit = { level: 'high', socketAlerts: 1 };
        const audited = {
          ...preview,
          plugins: [{ ...preview.plugins[0], securityAudit: audit }],
        };
        const routes: string[] = [];
        const fetch = async (path: string, init?: RequestInit) => {
          routes.push(`${init?.method ?? 'GET'} ${path}`);
          const body: unknown = JSON.parse(String(init?.body));
          const apply =
            typeof body === 'object' && body !== null && 'confirm' in body;
          return apply
            ? Response.json(
                { sync: { ...audited, status: 'revision-mismatch' } },
                { status: 409 },
              )
            : Response.json({ sync: audited });
        };
        const webCore = connection(false, undefined, 1);
        const add = adding(webCore, fetch);
        await add.submit(`acme/older-${step}@main`);
        if (step === 'previewing') await add.retryPreview();
        else await add.confirm();
        expect(add.getSnapshot()).toMatchObject({
          phase: 'review',
          review: { plugins: [{ pluginKey: 'lint', securityAudit: audit }] },
        });
        expect(webCore.calls).toEqual([LIST, ADD]);
        expect(routes).toEqual([`POST /cloud/plugin-marketplaces/${ID}/sync`]);
      },
    );

    /** A web core whose sync is refused before dispatch, as a B6a pod refuses revision 2. */
    const refusingSync = () => {
      const live = connection();
      return {
        ...live,
        invoker: {
          request: (
            name: string,
            params: Record<string, unknown>,
            callOptions?: unknown,
          ) => {
            live.calls.push(name);
            return name === SYNC
              ? Promise.resolve({
                  ok: false as const,
                  error: {
                    kind: 'invalid_argument',
                    message: `Invalid ${SYNC} params.`,
                    retry: { kind: 'never' },
                  },
                })
              : live.invoker.request(name, params, callOptions as never);
          },
        },
      } as unknown as WebCoreConnection & { calls: string[] };
    };

    it.each(['previewing', 'confirming'] as const)(
      'takes the route while %s when an older pod refuses the sync before dispatch',
      async (step) => {
        staged(true);
        const routes: string[] = [];
        const fetch = async (path: string, init?: RequestInit) => {
          routes.push(`${init?.method ?? 'GET'} ${path}`);
          const body: unknown = JSON.parse(String(init?.body));
          const apply =
            typeof body === 'object' && body !== null && 'confirm' in body;
          return Response.json({
            sync: syncResult(apply ? 'applied' : 'preview'),
          });
        };
        const add = adding(refusingSync(), fetch);
        await add.submit(`acme/rollout-${step}@main`);
        if (step === 'previewing') await add.retryPreview();
        else await add.confirm();
        expect(add.getSnapshot()).toMatchObject({
          phase: step === 'previewing' ? 'review' : 'complete',
        });
        expect(routes).toEqual([`POST /cloud/plugin-marketplaces/${ID}/sync`]);
      },
    );

    it("updates over the route when an older pod refuses the sources client's sync", async () => {
      mockList.mockResolvedValue([view]);
      const routes: string[] = [];
      const fetch = async (path: string, init?: RequestInit) => {
        routes.push(`${init?.method ?? 'GET'} ${path}`);
        if ((init?.method ?? 'GET') === 'GET')
          return Response.json({ marketplaces: [view] });
        const body: unknown = JSON.parse(String(init?.body));
        const apply =
          typeof body === 'object' && body !== null && 'confirm' in body;
        return Response.json({
          sync: syncResult(apply ? 'applied' : 'preview'),
        });
      };
      const client = createHttpMarketplaceSourcesClient({
        fetch,
        webCore: () => refusingSync(),
        reviewUpdate: async () => true,
      });
      await client.update(ID);
      expect(routes).toEqual([
        `POST /cloud/plugin-marketplaces/${ID}/sync`,
        `POST /cloud/plugin-marketplaces/${ID}/sync`,
      ]);
    });

    it('releases the source when its registration vanished after the claim', async () => {
      mockAdd.mockRejectedValueOnce(
        new MockServiceError(404, 'Plugin marketplace not found'),
      );
      // One request callback, so both sessions share one reservation scope.
      const request = async (): Promise<Response> => {
        throw new Error('the routes are not called while the web core serves');
      };
      const session = () =>
        createHttpMarketplaceSourceAddSession({
          request,
          webCore: () => connection(),
          isCurrent: () => true,
          canCleanup: () => true,
        });
      const add = session();
      await add.submit('acme/vanished@main');
      expect(add.getSnapshot()).toMatchObject({ phase: 'input' });
      staged(true);
      const again = session();
      await again.submit('acme/vanished@main');
      expect(again.getSnapshot()).toMatchObject({ phase: 'review' });
    });

    it('sends the staged cleanup over keepalive REST at once when the page is hidden while its connection settles', async () => {
      const hadWindow = 'window' in globalThis;
      const page = new EventTarget();
      Object.assign(globalThis, { window: page });
      try {
        staged(true);
        const live = connection();
        const routes: string[] = [];
        let gets = 0;
        const add = createHttpMarketplaceSourceAddSession({
          request: async (path, init) => {
            routes.push(
              `${init?.method ?? 'GET'} ${path} keepalive=${String(init?.keepalive)}`,
            );
            return Response.json({ deleted: true });
          },
          // The lookup's list and the add, then a connection still settling.
          webCore: () =>
            ++gets <= 2
              ? live
              : new Promise<WebCoreConnection | null>(() => undefined),
          isCurrent: () => true,
          canCleanup: () => true,
        });
        await add.submit('acme/hidden@main');
        page.dispatchEvent(new Event('pagehide'));
        await Promise.resolve();
        expect(routes).toEqual([
          `DELETE /cloud/plugin-marketplaces/${ID}?staged=1&generation=4 keepalive=true`,
        ]);
        expect(live.calls).toEqual([LIST, ADD]);
      } finally {
        if (!hadWindow) Reflect.deleteProperty(globalThis, 'window');
      }
    });
  });

  describe('on the account surface (CAN-6924)', () => {
    /** The account client's sources, with the sources page's connection. */
    function accountSources(
      webCore: WebCoreConnection | null,
      isCurrent: () => boolean = () => true,
    ) {
      const sources = createAccountCanopyClient({
        marketplaceSourcesSupported: true,
        marketplaceSourceAddContext: { isCurrent, canCleanup: isCurrent },
        webCore: { connection: async () => webCore, hold: (write) => write() },
      }).marketplaceSources;
      if (!sources) throw new Error('the account client has no sources');
      return sources;
    }

    /** A preview with nothing to review, so Update applies it at once. */
    const unchanged = (status: 'preview' | 'applied') => ({
      ...syncResult(status),
      diff: { added: [], removed: [], changed: [] },
    });

    it('lists, updates and removes over the web core, with no route called', async () => {
      mockSync
        .mockResolvedValueOnce(unchanged('preview'))
        .mockResolvedValueOnce(unchanged('applied'));
      mockDelete.mockResolvedValueOnce(true);
      const webCore = connection();
      const sources = accountSources(webCore);
      expect((await sources.list()).sources).toEqual([
        toCloudMarketplaceSource(view),
      ]);
      await sources.update(ID);
      expect(await sources.remove(ID)).toEqual({ removed: true });
      expect(webCore.calls).toEqual([LIST, LIST, SYNC, SYNC, LIST, DELETE]);
      expect(mockRoute).not.toHaveBeenCalled();
    });

    it('reads the routes on a connection refused for good', async () => {
      const refused = {
        getSnapshot: () => ({
          state: 'offline',
          authorityId: null,
          generation: 0,
          error: {
            kind: 'unavailable',
            message: 'The web core is not configured.',
            retry: { kind: 'never' },
          },
        }),
        subscribe: () => () => undefined,
        signal: AbortSignal.abort(),
        invoker: {
          request: async () => {
            throw new Error('a refused connection is never asked');
          },
        },
        close: async () => undefined,
      } as unknown as WebCoreConnection;
      mockRoute.mockImplementation(async () =>
        Response.json({ marketplaces: [view] }),
      );
      expect((await accountSources(refused).list()).sources).toEqual([
        toCloudMarketplaceSource(view),
      ]);
      expect(mockRoute.mock.calls.map(([path]) => path)).toEqual([
        '/cloud/plugin-marketplaces',
      ]);
    });

    it('drops an Update whose account changed before its apply, and sends nothing more', async () => {
      let current = true;
      mockSync.mockImplementationOnce(async () => {
        // The account switches while the preview is in flight.
        current = false;
        return unchanged('preview');
      });
      const webCore = connection();
      const sources = accountSources(webCore, () => current);
      await expect(sources.update(ID)).rejects.toThrow();
      expect(webCore.calls).toEqual([LIST, SYNC]);
      expect(mockSync).toHaveBeenCalledTimes(1);
      expect(mockRoute).not.toHaveBeenCalled();
    });

    it.each(['update', 'remove'] as const)(
      "doesn't send %s's write over the routes when the account changed while the web core held it",
      async (action) => {
        let current = true;
        let syncs = 0;
        const served = connection();
        const webCore = {
          ...served,
          invoker: {
            async request(method: string, params: Record<string, unknown>) {
              const write =
                method === DELETE || (method === SYNC && ++syncs === 2);
              if (!write) return served.invoker.request(method, params);
              // The account switches while the write is in flight, and the
              // closed connection answers it unserved.
              current = false;
              return {
                ok: false as const,
                error: {
                  kind: 'capability_unavailable',
                  message: 'Not served.',
                  retry: { kind: 'never' },
                },
              };
            },
          },
        } as unknown as WebCoreConnection;
        mockSync.mockResolvedValueOnce(unchanged('preview'));
        const sources = accountSources(webCore, () => current);
        await expect(
          action === 'update' ? sources.update(ID) : sources.remove(ID),
        ).rejects.toThrow();
        expect(mockRoute).not.toHaveBeenCalled();
      },
    );

    it('holds the connection for an Update and a Remove, and for no read', async () => {
      mockSync
        .mockResolvedValueOnce(unchanged('preview'))
        .mockResolvedValueOnce(unchanged('applied'));
      mockDelete.mockResolvedValueOnce(true);
      const webCore = connection();
      const held: string[] = [];
      const sources = createAccountCanopyClient({
        marketplaceSourcesSupported: true,
        webCore: {
          connection: async () => webCore,
          hold: async (write) => {
            held.push('start');
            try {
              return await write();
            } finally {
              held.push('end');
            }
          },
        },
      }).marketplaceSources;
      if (!sources) throw new Error('the account client has no sources');
      await sources.list();
      expect(held).toEqual([]);
      await sources.update(ID);
      await sources.remove(ID);
      expect(held).toEqual(['start', 'end', 'start', 'end']);
    });

    it.each(['update', 'remove'] as const)(
      "starts no call for %s's write when the account changed while its connection was awaited",
      async (action) => {
        let current = true;
        const live = connection();
        let reached: () => void = () => undefined;
        const held = new Promise<void>((resolve) => {
          reached = resolve;
        });
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let gets = 0;
        // Update reads the list and previews before its apply; Remove's
        // delete is its first call.
        const writeAt = action === 'update' ? 3 : 1;
        const sources = createAccountCanopyClient({
          marketplaceSourcesSupported: true,
          marketplaceSourceAddContext: {
            isCurrent: () => current,
            canCleanup: () => current,
          },
          webCore: {
            connection: async () => {
              gets += 1;
              if (gets === writeAt) {
                reached();
                await gate;
              }
              // The page's new connection, opened for the account switched to.
              return live;
            },
            hold: (write) => write(),
          },
        }).marketplaceSources;
        if (!sources) throw new Error('the account client has no sources');
        mockSync.mockResolvedValueOnce(unchanged('preview'));
        const pending =
          action === 'update' ? sources.update(ID) : sources.remove(ID);
        await held;
        current = false;
        release();
        await expect(pending).rejects.toThrow();
        expect(live.calls).toEqual(action === 'update' ? [LIST, SYNC] : []);
        expect(mockRoute).not.toHaveBeenCalled();
      },
    );

    /**
     * The account client's add session, whose connection getter holds its
     * `at`-th call until released, as the page's connection settles.
     */
    function heldAdd(
      at: number,
      context: { isCurrent: () => boolean; canCleanup: () => boolean },
    ) {
      const live = connection();
      let reached: () => void = () => undefined;
      const sent = new Promise<void>((resolve) => {
        reached = resolve;
      });
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let gets = 0;
      const sources = createAccountCanopyClient({
        marketplaceSourcesSupported: true,
        marketplaceSourceAddContext: context,
        webCore: {
          connection: async () => {
            gets += 1;
            if (gets === at) {
              reached();
              await gate;
            }
            return live;
          },
          hold: (write) => write(),
        },
      }).marketplaceSources;
      if (!sources?.createAddSession)
        throw new Error('the account client adds no sources');
      return { live, sent, release, add: sources.createAddSession(context) };
    }

    it.each(['registering', 'confirming'] as const)(
      'sends nothing once the dialog closed while %s awaited its connection',
      async (step) => {
        mockAdd.mockResolvedValueOnce({
          marketplace: view,
          sync: syncResult('preview'),
          created: true,
        });
        mockDelete.mockResolvedValue(true);
        // The lookup's list, then the add, then the confirm's apply.
        const held = heldAdd(step === 'registering' ? 2 : 3, {
          isCurrent: () => true,
          canCleanup: () => true,
        });
        const source = `acme/awaited-${step}@main`;
        const running =
          step === 'registering'
            ? held.add.submit(source)
            : held.add.submit(source).then(() => held.add.confirm());
        await held.sent;
        await held.add.cancel();
        held.release();
        await running;
        // A confirm's staged registration is still cleaned up, never applied.
        expect(held.live.calls).toEqual(
          step === 'registering' ? [LIST] : [LIST, ADD, DELETE],
        );
        expect(mockSync).not.toHaveBeenCalled();
        expect(mockRoute).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['with the host', true],
      ['with cleanup alone', false],
    ] as const)(
      'deletes nothing once the account moved on, %s, while cleanup awaited its connection',
      async (_, hostMoves) => {
        mockAdd.mockResolvedValueOnce({
          marketplace: view,
          sync: syncResult('preview'),
          created: true,
        });
        let current = true;
        // The lookup's list, the add, then cleanup's delete.
        const held = heldAdd(3, {
          isCurrent: () => !hostMoves || current,
          canCleanup: () => current,
        });
        await held.add.submit('acme/awaited-cleanup@main');
        const cancelled = held.add.cancel();
        await held.sent;
        current = false;
        held.release();
        await expect(cancelled).resolves.toBeUndefined();
        expect(held.live.calls).toEqual([LIST, ADD]);
        expect(mockDelete).not.toHaveBeenCalled();
        expect(mockRoute).not.toHaveBeenCalled();
      },
    );

    /**
     * The account pages' connection, which leaving the pages closes unless a
     * write holds it: its `method` call waits for the release, and answers
     * the closed connection's refusal once the pages were left unheld.
     */
    function leavable(method: string) {
      const live = connection();
      let holds = 0;
      let closed = false;
      let reached: () => void = () => undefined;
      const sent = new Promise<void>((resolve) => {
        reached = resolve;
      });
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const closedReply = {
        ok: false as const,
        error: {
          kind: 'cancelled',
          message: 'The cloud core connection was closed.',
          retry: { kind: 'never' },
        },
      };
      const webCore = {
        ...live,
        invoker: {
          async request(
            name: string,
            params: Record<string, unknown>,
            callOptions?: unknown,
          ) {
            if (closed) return closedReply;
            if (
              name === method &&
              !(name === SYNC && params.mode !== 'apply')
            ) {
              reached();
              await gate;
              if (closed) return closedReply;
            }
            return live.invoker.request(name, params, callOptions as never);
          },
        },
      } as unknown as WebCoreConnection;
      const context = { isCurrent: () => true, canCleanup: () => true };
      const sources = createAccountCanopyClient({
        marketplaceSourcesSupported: true,
        marketplaceSourceAddContext: context,
        webCore: {
          connection: async () => webCore,
          hold: async (write) => {
            holds += 1;
            try {
              return await write();
            } finally {
              holds -= 1;
            }
          },
        },
      }).marketplaceSources;
      if (!sources?.createAddSession)
        throw new Error('the account client adds no sources');
      return {
        live,
        sent,
        release,
        add: sources.createAddSession(context),
        /** Leaving the pages closes the connection unless a write holds it. */
        leave: () => {
          closed = holds === 0;
        },
      };
    }

    it("keeps the pages' connection for an add in flight when they are left, so its staged row is cleaned up", async () => {
      mockAdd.mockResolvedValueOnce({
        marketplace: view,
        sync: syncResult('preview'),
        created: true,
      });
      mockDelete.mockResolvedValue(true);
      const pages = leavable(ADD);
      const running = pages.add.submit('acme/left-adding@main');
      await pages.sent;
      pages.leave();
      await pages.add.cancel();
      pages.release();
      await running;
      expect(mockDelete).toHaveBeenLastCalledWith(mockCaller.user, ID, {
        onlyIfStaged: true,
        expectedSyncGeneration: 4,
      });
      expect(pages.live.calls).toEqual([LIST, ADD, DELETE]);
    });

    it("keeps the pages' connection for a confirm in flight when they are left, so its apply lands", async () => {
      mockAdd.mockResolvedValueOnce({
        marketplace: view,
        sync: syncResult('preview'),
        created: true,
      });
      mockSync.mockResolvedValueOnce(syncResult('applied'));
      const pages = leavable(SYNC);
      await pages.add.submit('acme/left-confirming@main');
      const confirming = pages.add.confirm();
      await pages.sent;
      pages.leave();
      await pages.add.cancel();
      pages.release();
      await confirming;
      expect(mockSync).toHaveBeenLastCalledWith(mockCaller.user, ID, {
        confirm: true,
        expectedRevision: SHA,
      });
      expect(mockDelete).not.toHaveBeenCalled();
    });
  });
});
