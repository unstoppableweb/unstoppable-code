/**
 * CAN-9911 golden suite: core-daemon relays the organization capability
 * setup and admin recommended-connector operations to the hosted web core
 * with its own cloud credential. Only the launching desktop's proven peer is
 * served; the daemon adds no authority of its own (the web core keeps every
 * membership and admin check) and refuses before any cloud call unless its
 * credential is the account main bound the call to.
 *
 * Run by apps/desktop-app/src/main/canopy-runtime/__tests__/daemon-route-telemetry.test.ts.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import type { OrganizationWorkspaceReader } from '../organization-layer';
import { join } from 'node:path';
import {
  createCanopyDispatcher,
  DAEMON_LEASE_REQUIRED_MESSAGE,
} from '@canopy/core-runtime';
import {
  CORE_CATALOG_INSTALLED_ITEM_INSTRUCTIONS,
  CoreRuntimeInitializeParamsSchema,
  CoreRuntimeInitializeResultSchema,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type { PreferencesData } from '@canopy/protocol/preferences';
import { DEFAULT_PREFERENCES } from '@canopy/core-runtime/node/preferences/domain/defaults';
import type {
  DaemonWorkspaceContextHeld,
  DaemonWorkspaceContextStore,
} from '@canopy/core-runtime/node/workspace/daemon-workspace-context';
import {
  installedItemSetStatusHandlers,
  type InstalledItemIntentDocument,
} from '../installed-item-status';
import {
  createDaemonCatalogMcpCurated,
  DAEMON_RECOMMENDED_CONNECTORS_PEER_GRANT,
  type DaemonCatalogCloudCredentials,
} from '../catalog-mcp-curated';

const ORG = 'org-capability-setup';
const PROJECT = 'project-capability-setup';
const ACCOUNT = 'account-a';

const ORGANIZATION_DEFAULTS = {
  organizationId: ORG,
  revision: 3,
  items: [],
  candidates: [],
  canEdit: true,
};
const PROJECT_SETUP = {
  projectId: PROJECT,
  organizationId: ORG,
  revision: 5,
  organizationDefaultsRevision: 3,
  organizationDefaults: [],
  added: [],
  removed: [],
  dismissedRecommendations: [],
  effective: [],
  canEdit: true,
};
const CANDIDATES = { items: [], nextCursor: null };
const ORGANIZATION_RECOMMENDED = {
  organizationId: ORG,
  items: [],
  nextCursor: null,
};

/** Each read, its request, the web core's answer and its codes. */
export const CAPABILITY_SETUP_READS = [
  {
    method: 'core.catalog.organizationDefaults.get',
    params: { organizationId: ORG },
    result: ORGANIZATION_DEFAULTS,
    codes: 'core.catalog.capabilitySetup',
  },
  {
    method: 'core.catalog.projectSetup.get',
    params: { projectId: PROJECT },
    result: PROJECT_SETUP,
    codes: 'core.catalog.capabilitySetup',
  },
  {
    method: 'core.catalog.recommendedConnectors.candidates',
    params: {
      scope: { kind: 'organization', organizationId: ORG },
      query: 'git',
      limit: 20,
    },
    result: CANDIDATES,
    codes: 'core.catalog.recommendedConnectors',
  },
  {
    method: 'core.catalog.recommendedConnectors.organization.list',
    params: { organizationId: ORG, query: 'git' },
    result: ORGANIZATION_RECOMMENDED,
    codes: 'core.catalog.recommendedConnectors',
  },
] as const;

/**
 * Each keyed write, its request without `_meta`, the web core's answer and
 * its codes. The org-admin check stays the web core's (Ruling 18:30 Q2).
 */
export const CAPABILITY_SETUP_WRITES = [
  {
    method: 'core.catalog.organizationDefaults.update',
    params: { organizationId: ORG, expectedRevision: 3, items: [] },
    result: { ...ORGANIZATION_DEFAULTS, revision: 4 },
    codes: 'core.catalog.capabilitySetup',
  },
  {
    method: 'core.catalog.projectSetup.update',
    params: {
      projectId: PROJECT,
      expectedRevision: 5,
      added: [],
      removed: [],
      dismissedRecommendations: [],
    },
    result: { ...PROJECT_SETUP, revision: 6 },
    codes: 'core.catalog.capabilitySetup',
  },
  {
    method: 'core.catalog.recommendedConnectors.projects.update',
    params: {
      organizationId: ORG,
      serverKey: 'github',
      everyProject: true,
      expectedEveryProject: false,
      changes: [],
    },
    result: { item: null },
    codes: 'core.catalog.recommendedConnectors',
  },
] as const;

type Caller = CanopyCallerDescriptor;
type Forwarded = { readonly method: unknown; readonly params: unknown };
type ReplyMode =
  | { readonly kind: 'ok' }
  | { readonly kind: 'error'; readonly data: Record<string, unknown> }
  | { readonly kind: 'reset' };

/** The dispatcher calls the suite makes, by wire name. */
export interface RelayDispatcher {
  query(name: string, params: unknown, options: unknown): Promise<unknown>;
  instruction(
    name: string,
    params: unknown,
    options: unknown,
  ): Promise<unknown>;
}

export interface CapabilitySetupHarness {
  readonly dispatcher: RelayDispatcher;
  readonly forwarded: Forwarded[];
  fetches(): number;
  setCredentials(credentials: DaemonCatalogCloudCredentials | null): void;
  /** The operations the web core lists under capabilities.operations. */
  setOffered(operations: readonly string[]): void;
  setReply(mode: ReplyMode): void;
  /** The answer the web core gives per method on `ok`. */
  setResult(method: string, result: unknown): void;
  /** `hang`: the connection teardown (DELETE) answers only when aborted. */
  setTeardown(mode: 'answer' | 'hang'): void;
  /** The signal of each teardown the harness left hanging. */
  readonly hungTeardowns: AbortSignal[];
  /** Schema revisions advertised by the curated catalog module. */
  readonly schemaRevisions: Readonly<Record<string, number>> | undefined;
}

/** The JSON-RPC error code each kind travels with (protocol error envelope). */
const JSON_RPC_CODES: Readonly<Record<string, number>> = {
  permission_denied: -32002,
  not_found: -32003,
  conflict: -32005,
  failed_precondition: -32006,
  unavailable: -32010,
};

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (input instanceof Request) return input.url;
  if (input instanceof URL) return input.href;
  return input;
}

/** The daemon module over a fake hosted web core (CAN-9911 #13586 shape). */
export function createCapabilitySetupHarness(
  dataRoot = '/data',
): CapabilitySetupHarness {
  const forwarded: Forwarded[] = [];
  const relayed = [...CAPABILITY_SETUP_READS, ...CAPABILITY_SETUP_WRITES];
  const results = new Map<string, unknown>(
    relayed.map((op) => [op.method, op.result]),
  );
  let fetches = 0;
  let offered: readonly string[] = relayed.map((op) => op.method);
  let reply: ReplyMode = { kind: 'ok' };
  let credentials: DaemonCatalogCloudCredentials | null = null;
  let teardown: 'answer' | 'hang' = 'answer';
  const hungTeardowns: AbortSignal[] = [];
  const hang = (signal: AbortSignal | null | undefined): Promise<Response> => {
    if (!signal) throw new Error('a teardown without a signal');
    hungTeardowns.push(signal);
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener(
        'abort',
        () => reject(new Error('teardown aborted', { cause: signal.reason })),
        { once: true },
      );
    });
  };

  const answer = (
    input: Parameters<typeof fetch>[0],
    init: Parameters<typeof fetch>[1],
  ): Response => {
    fetches += 1;
    const { pathname } = new URL(requestUrl(input));
    if (pathname === '/api/cloud/core/connections')
      return Response.json({
        connectionId: 'conn-1',
        connectionToken: 'cwc_test',
      });
    if (pathname.endsWith('/events'))
      return new Response(null, { status: 404 });
    if (init?.method === 'DELETE') return new Response(null, { status: 204 });
    const message: unknown = JSON.parse(
      typeof init?.body === 'string' ? init.body : 'null',
    );
    if (
      typeof message !== 'object' ||
      message === null ||
      !('id' in message) ||
      !('method' in message)
    )
      return new Response(null, { status: 202 });
    const { id, method } = message;
    const params = 'params' in message ? message.params : undefined;
    if (method === 'core.runtime.initialize') {
      expect(CoreRuntimeInitializeParamsSchema.safeParse(params).success).toBe(
        true,
      );
      const result = {
        runtime: {
          runtimeId: 'web-core-runtime',
          hostId: 'web-core-host',
          authorityId: null,
          profile: 'core',
          daemonEpoch: 'web-core-epoch',
          protocolVersions: [1],
          state: 'ready',
          buildVersion: 'web-core-test',
        },
        selectedProtocolVersion: 1,
        capabilities: {
          operations: [...offered],
          events: [],
          streams: [],
          schemaRevisions: {},
        },
        limits: {},
        authentication: {
          required: true,
          methods: [{ kind: 'desktop-key' }],
          principal: { userId: ACCOUNT, brandId: 'canopy' },
        },
      };
      expect(CoreRuntimeInitializeResultSchema.safeParse(result).success).toBe(
        true,
      );
      return Response.json({ jsonrpc: '2.0', id, result });
    }
    forwarded.push({ method, params });
    if (reply.kind === 'reset')
      return new Response(
        new ReadableStream({
          start(controller): void {
            controller.error(new Error('connection reset'));
          },
        }),
        { status: 200 },
      );
    if (reply.kind === 'error')
      return Response.json({
        jsonrpc: '2.0',
        id,
        error: {
          code: JSON_RPC_CODES[String(reply.data.kind)] ?? -32603,
          message: 'Refused.',
          data: reply.data,
        },
      });
    return Response.json({
      jsonrpc: '2.0',
      id,
      result: results.get(String(method)),
    });
  };

  const organizationWorkspace: OrganizationWorkspaceReader = () =>
    Promise.resolve<Awaited<ReturnType<OrganizationWorkspaceReader>>>({
      scope: {
        kind: 'org-project',
        organizationId: ORG,
        orgProjectId: PROJECT,
      },
      overlay: (global, snapshot) =>
        Promise.resolve({
          selections: {
            ...global,
            collectionIds: snapshot ? [snapshot.accountId] : [],
          },
        }),
    });
  const curated = createDaemonCatalogMcpCurated({
    dataRoot,
    organizationWorkspace,
    installedItemPreferences: () =>
      Promise.resolve({
        authority: 'ok',
        preferences: {
          disabledInstalledItems: ['["v1","plugin","alias","lint"]'],
          pendingInstalledItemUninstalls: [
            {
              target: { kind: 'collection', collectionId: 'dead' },
              refs: [],
              context: { kind: 'personal' },
            },
          ],
        },
      }),
    secureFiles: {
      permissionModel: 'posix-mode',
      permissions: () =>
        Promise.reject(new Error('unexpected permission change')),
      rename: () => Promise.reject(new Error('unexpected secure rename')),
      syncDirectory: () => Promise.resolve('flushed'),
    },
    cloud: {
      baseUrl: 'https://cloud.example.test',
      wellKnownNamespace: 'canopy',
      apiNamespace: 'desktop-app',
    },
    readCloudCredentials: () => Promise.resolve(credentials),
    fetch: (input, init) =>
      init?.method === 'DELETE' && teardown === 'hang'
        ? hang(init.signal)
        : Promise.resolve(answer(input, init)),
  });
  const dispatcher = createCanopyDispatcher({
    profile: 'core',
    definitions: curated.definitions,
    handlers: curated.handlers,
  }) as unknown as RelayDispatcher;
  return {
    dispatcher,
    forwarded,
    fetches: () => fetches,
    setCredentials: (next) => {
      credentials = next;
    },
    setOffered: (next) => {
      offered = next;
    },
    setReply: (next) => {
      reply = next;
    },
    setResult: (method, result) => {
      results.set(method, result);
    },
    setTeardown: (mode) => {
      teardown = mode;
    },
    hungTeardowns,
    schemaRevisions: curated.schemaRevisions,
  };
}

export function callerWith(
  grants: Caller['grants'],
  interfaceKind: Caller['interfaceKind'] = 'desktop',
): Caller {
  return {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:catalog-mcp-curated',
    authorityId: 'authority-1',
    interfaceKind,
    grants,
  };
}

/** The launching desktop's proven peer, as the daemon grants it. */
export const PEER = callerWith([
  'core.catalog.read',
  'core.catalog.write',
  DAEMON_RECOMMENDED_CONNECTORS_PEER_GRANT,
]);

/** Callers that are not the proven peer: windows, Remote Control, the CLI. */
export const NOT_PEER: readonly (readonly [string, Caller])[] = [
  ['a window', callerWith(['core.catalog.read', 'core.catalog.write'])],
  [
    'the Remote Control bridge',
    callerWith(['core.catalog.read', 'core.catalog.write'], 'portal'),
  ],
  ['the CLI', callerWith(['core.catalog.read'], 'cli')],
];

export function registerCatalogCapabilitySetupSuite(): void {
  describe('organization capability setup relayed by core-daemon (CAN-9911)', () => {
    let harness: CapabilitySetupHarness;
    const query = (
      method: string,
      params: unknown,
      caller: Caller = PEER,
      expectedCloudAccountId: string | null = ACCOUNT,
    ): Promise<unknown> =>
      harness.dispatcher.query(method, params, {
        caller,
        metadata:
          expectedCloudAccountId === null ? {} : { expectedCloudAccountId },
      });

    beforeEach(() => {
      harness = createCapabilitySetupHarness();
      harness.setCredentials({ apiKey: 'csk-org', accountId: ACCOUNT });
    });

    it('answers installed item status from daemon intent, scoped selections and inventory facts', async () => {
      const op = 'core.catalog.installedItems.listStatus';
      const plugin = {
        kind: 'plugin',
        marketplaceId: 'store',
        pluginName: 'lint',
      };
      const device = {
        kind: 'mcp-config',
        serverId: 'abc',
        configId: 'primary',
      };
      const account = { kind: 'account-mcp', connectionId: 'login' };
      const collection = { kind: 'collection', collectionId: 'cab' };
      const facts = {
        context: { kind: 'personal' },
        marketplaces: [{ id: 'store', name: 'alias' }],
        deviceServerIds: ['abc', 'def'],
        records: [
          {
            ref: plugin,
            enabled: true,
            removable: true,
            claudeInstalled: true,
          },
          { ref: collection, enabled: true, removable: true },
          { ref: device, enabled: true, removable: true },
          {
            ref: account,
            enabled: true,
            removable: true,
            account: {
              kind: 'CURATED',
              serverKey: 'abc',
              configId: 'primary',
              status: 'CONNECTED',
            },
          },
        ],
        selections: {
          collectionIds: ['cab'],
          pluginRefs: [{ marketplaceId: 'alias', pluginName: 'lint' }],
          skillRefs: [],
          mcpServerRefs: [{ serverId: 'abc', configId: 'primary' }],
        },
      };
      await expect(query(op, facts)).resolves.toMatchObject({
        items: [
          {
            target: plugin,
            status: 'disabled',
            notices: [
              { code: 'provider_pending', provider: 'claude' },
              { code: 'session_recreation_required' },
            ],
          },
          { target: collection, status: 'active' },
          { target: device, status: 'active', removable: false },
          { target: account, status: 'available' },
          {
            target: { kind: 'mcp-server', serverId: 'abc' },
            status: 'active',
            configurations: [device],
          },
          {
            target: { kind: 'mcp-server', serverId: 'def' },
            status: null,
            configurations: [],
          },
          {
            target: { kind: 'collection', collectionId: 'dead' },
            status: null,
            notices: [{ code: 'partial_removal' }],
          },
        ],
      });
      for (const [, caller] of NOT_PEER)
        await expect(query(op, facts, caller)).rejects.toMatchObject({
          payload: { kind: 'permission_denied' },
        });
      await expect(
        query(op, {
          ...facts,
          records: [{ ...facts.records[0], marketplacePath: '/private' }],
        }),
      ).rejects.toBeDefined();
      await expect(
        query(op, {
          ...facts,
          context: null,
          deviceServerIds: [],
          records: [facts.records[3]],
        }),
      ).resolves.toMatchObject({
        items: [{ target: account, status: 'active' }],
      });
    });

    it('commits a set-status intent only under its scope fence and unchanged document', async () => {
      const op = 'core.catalog.installedItems.setStatus';
      // Composed with no preference document: fails closed, nothing written.
      const fence = {
        accountId: ACCOUNT,
        instanceId: 'core-1',
        accountEpoch: 4,
        revision: 9,
        context: { kind: 'personal' },
      };
      const target = { kind: 'collection', collectionId: 'cab' };
      const change = {
        target,
        status: 'disabled',
        scopeFence: fence,
        expected: { disabledInstalledItems: [] },
        next: { disabledInstalledItems: ['["v1","collection","cab"]'] },
      };
      await expect(
        harness.dispatcher.instruction(op, change, { caller: PEER }),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.catalog.installedItems.unavailable',
        },
      });
      for (const [, caller] of NOT_PEER)
        await expect(
          harness.dispatcher.instruction(op, change, { caller }),
        ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });

      let stored: PreferencesData = {
        ...DEFAULT_PREFERENCES,
        disabledInstalledItems: ['other'],
      };
      let writes = 0;
      const held: DaemonWorkspaceContextHeld = {
        snapshot: {
          accountEpoch: 4,
          revision: 9,
          organizations: [],
        } as unknown as DaemonWorkspaceContextHeld['snapshot'],
        instanceId: 'core-1',
        accountId: ACCOUNT,
        organizationProjectsAvailable: true,
      };
      let current = held;
      const document: InstalledItemIntentDocument = {
        readTyped: () =>
          Promise.resolve({ authority: 'ok', preferences: stored }),
        updateTyped: (updater): Promise<void> => {
          const patch = updater(stored);
          if (patch) {
            writes += 1;
            stored = { ...stored, ...patch };
          }
          return Promise.resolve();
        },
      };
      const workspaceContext: Pick<DaemonWorkspaceContextStore, 'hold'> = {
        hold: <T>(
          work: (held: DaemonWorkspaceContextHeld) => Promise<T>,
        ): Promise<T> => work(current),
      };
      const dispatcher = createCanopyDispatcher({
        profile: 'core',
        definitions: {
          queries: {},
          instructions: CORE_CATALOG_INSTALLED_ITEM_INSTRUCTIONS,
          streams: {},
        },
        handlers: {
          queries: {},
          streams: {},
          instructions: installedItemSetStatusHandlers({
            preferences: () => document,
            workspaceContext,
          }),
        },
      }) as unknown as RelayDispatcher;
      const send = (params: unknown): Promise<unknown> =>
        dispatcher.instruction(op, params, { caller: PEER });

      // The caller read a stale document: answered with the core's intent.
      await expect(send(change)).resolves.toMatchObject({
        outcome: 'conflict',
        current: { disabledInstalledItems: ['other'] },
      });
      expect(writes).toBe(0);
      const rebased = {
        ...change,
        expected: { disabledInstalledItems: ['other'] },
        next: {
          disabledInstalledItems: ['other', '["v1","collection","cab"]'],
        },
      };
      // A moved scope (another revision, a restarted core, scoping turned
      // off) refuses before any write.
      for (const moved of [
        { ...held, snapshot: { ...held.snapshot, revision: 10 } },
        { ...held, instanceId: 'core-2' },
        { ...held, organizationProjectsAvailable: false },
      ]) {
        current = moved;
        await expect(send(rebased)).rejects.toMatchObject({
          payload: { code: 'core.catalog.installedItems.scopeChanged' },
        });
      }
      expect(writes).toBe(0);
      current = held;
      await expect(send(rebased)).resolves.toEqual({ outcome: 'committed' });
      expect(writes).toBe(1);
      expect(stored.disabledInstalledItems).toEqual([
        'other',
        '["v1","collection","cab"]',
      ]);
      // Only the three intent fields are accepted from the peer.
      await expect(
        send({ ...rebased, next: { telemetrySharing: true } }),
      ).rejects.toBeDefined();
      expect(writes).toBe(1);
    });

    it('binds organization setup to custody and refuses an unproven reader', async () => {
      const scope = { organizationId: ORG, projectId: PROJECT };
      const op = 'core.catalog.organizationLayer.fetch';
      await expect(query(op, scope, PEER, 'other')).rejects.toBeDefined();
      await expect(query(op, scope, NOT_PEER[0][1])).rejects.toBeDefined();
      expect(harness.fetches()).toBe(0);
      await expect(query(op, scope)).resolves.toMatchObject({
        kind: 'ok',
        setupRevision: 5,
        defaultsRevision: 3,
      });
      await expect(
        query(op, { ...scope, projectId: null }),
      ).resolves.toMatchObject({
        kind: 'ok',
        setupRevision: null,
        defaultsRevision: 3,
      });
      expect(harness.forwarded.map((call) => call.method)).toEqual([
        'core.catalog.projectSetup.get',
        'core.catalog.organizationDefaults.get',
      ]);
    });

    it('serializes competing publications and verifies project access before projecting the installed layer', async () => {
      const root = await mkdtemp(join(tmpdir(), 'organization-layer-'));
      try {
        harness = createCapabilitySetupHarness(root);
        harness.setCredentials({ apiKey: 'csk-org', accountId: ACCOUNT });
        const read = 'core.catalog.organizationLayer.receipts';
        const first = await query(read, {});
        if (!first || typeof first !== 'object' || !('revision' in first))
          throw new Error('receipt revision missing');
        const publish = (): Promise<unknown> =>
          harness.dispatcher.instruction(
            'core.catalog.organizationLayer.publish',
            {
              revision: first.revision,
              receipts: {
                version: 1,
                snapshots: [
                  {
                    scope: { organizationId: ORG, projectId: PROJECT },
                    accountId: ACCOUNT,
                    setupRevision: 5,
                    defaultsRevision: 3,
                    fetchedAt: 1,
                    items: [],
                  },
                ],
              },
            },
            { caller: PEER },
          );
        await expect(publish()).resolves.toHaveProperty('revision');
        await expect(publish()).rejects.toMatchObject({
          payload: { kind: 'conflict' },
        });
        const workspaceId = 'workspace-a';
        const scope = await query('core.catalog.connectorScope.get', {
          workspaceId,
        });
        const filtered = { forWorkspace: { workspaceId, scope } };
        await expect(query(read, filtered)).resolves.toMatchObject({
          receipts: { snapshots: [{ accountId: ACCOUNT }] },
        });
        await expect(
          query(read, filtered, PEER, 'other'),
        ).resolves.toMatchObject({
          receipts: { snapshots: [] },
        });
        await expect(query(read, {}, NOT_PEER[0][1])).rejects.toMatchObject({
          payload: { kind: 'permission_denied' },
        });
        const params = {
          workspaceId,
          scope,
          global: { collectionIds: [], pluginRefs: [], skillRefs: [] },
        };
        const op = 'core.catalog.organizationLayer.overlay';
        await expect(
          query(op, { ...params, scope: { kind: 'personal' } }),
        ).resolves.toBeNull();
        await expect(query(op, params, PEER, 'other')).rejects.toBeDefined();
        await expect(query(op, params)).resolves.toMatchObject({
          selections: { collectionIds: [ACCOUNT] },
        });
        await expect(query(op, params)).resolves.toMatchObject({
          selections: { collectionIds: [ACCOUNT] },
        });
        expect(harness.forwarded).toHaveLength(1);
        harness = createCapabilitySetupHarness(root);
        harness.setCredentials({ apiKey: 'csk-org', accountId: ACCOUNT });
        await expect(query(read, {})).resolves.toMatchObject({
          receipts: { snapshots: [{ accountId: ACCOUNT }] },
        });
        harness.setResult('core.catalog.projectSetup.get', {
          ...PROJECT_SETUP,
          organizationId: 'wrong-owner',
        });
        await expect(query(op, params)).rejects.toBeDefined();
        harness.setReply({
          kind: 'error',
          data: {
            kind: 'permission_denied',
            message: 'Refused.',
            retry: { kind: 'never' },
          },
        });
        await expect(
          query('core.catalog.organizationLayer.fetch', {
            organizationId: ORG,
            projectId: PROJECT,
          }),
        ).resolves.toEqual({ kind: 'refused' });
        await expect(query(op, params)).resolves.toBeNull();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it.each(CAPABILITY_SETUP_READS)(
      '$method: the proven peer bound to the credential account gets the web core answer, sent as main sends it',
      async ({ method, params, result }) => {
        await expect(query(method, params)).resolves.toEqual(result);
        expect(harness.forwarded).toEqual([{ method, params }]);
      },
    );

    it.each(CAPABILITY_SETUP_READS)(
      '$method: windows, Remote Control and the CLI are refused before any cloud call',
      async ({ method, params, codes }) => {
        for (const [, caller] of NOT_PEER)
          await expect(query(method, params, caller)).rejects.toMatchObject({
            payload: {
              kind: 'permission_denied',
              code: `${codes}.hostUnattached`,
            },
          });
        expect(harness.fetches()).toBe(0);
      },
    );

    it.each(CAPABILITY_SETUP_READS)(
      '$method: without a provisioned credential the daemon declines with hostUnattached, sending nothing',
      async ({ method, params, codes }) => {
        harness.setCredentials(null);
        await expect(query(method, params)).rejects.toMatchObject({
          payload: {
            kind: 'capability_unavailable',
            code: `${codes}.hostUnattached`,
            retry: { kind: 'never' },
          },
        });
        expect(harness.fetches()).toBe(0);
      },
    );

    it.each(CAPABILITY_SETUP_READS)(
      '$method: another account, or no bound account, is an accountMismatch before any cloud call',
      async ({ method, params, codes }) => {
        for (const bound of ['account-b', null])
          await expect(
            query(method, params, PEER, bound),
          ).rejects.toMatchObject({
            payload: {
              kind: 'failed_precondition',
              code: `${codes}.accountMismatch`,
              retry: { kind: 'never' },
            },
          });
        expect(harness.fetches()).toBe(0);
      },
    );

    it.each(CAPABILITY_SETUP_READS)(
      '$method: a web core that does not serve it is a pre-effect hostUnattached',
      async ({ method, params, codes }) => {
        harness.setOffered([]);
        await expect(query(method, params)).rejects.toMatchObject({
          payload: {
            kind: 'capability_unavailable',
            code: `${codes}.hostUnattached`,
          },
        });
        expect(harness.forwarded).toEqual([]);
      },
    );

    it.each(CAPABILITY_SETUP_READS)(
      "$method: the web core's own refusal passes through with no pre-effect code",
      async ({ method, params }) => {
        for (const kind of ['not_found', 'permission_denied'] as const) {
          harness.setReply({
            kind: 'error',
            data: { kind, message: 'Refused.', retry: { kind: 'never' } },
          });
          const error: unknown = await query(method, params).catch(
            (caught: unknown) => caught,
          );
          expect(error).toMatchObject({ payload: { kind } });
          expect(
            (error as { payload: { code?: string } }).payload.code,
          ).toBeUndefined();
        }
      },
    );

    it.each(CAPABILITY_SETUP_READS)(
      '$method: hosted spoofed lease refusals and untrusted not_sent claims become unavailable/same_request (CAN-9913)',
      async ({ method, params }) => {
        for (const data of [
          {
            kind: 'not_found' as const,
            message: DAEMON_LEASE_REQUIRED_MESSAGE,
            retry: { kind: 'never' as const },
          },
          {
            kind: 'unavailable' as const,
            message: 'Hosted claims not sent.',
            details: { outcome: 'not_sent' },
            retry: { kind: 'same_request' as const },
          },
        ]) {
          harness.setReply({ kind: 'error', data });
          const error: unknown = await query(method, params).then(
            () => 'answered',
            (caught: unknown) => caught,
          );
          expect(error).toMatchObject({
            payload: {
              kind: 'unavailable',
              retry: { kind: 'same_request' },
            },
          });
          expect(error).not.toHaveProperty('payload.details');
          expect(error).not.toMatchObject({
            payload: { message: DAEMON_LEASE_REQUIRED_MESSAGE },
          });
        }
      },
    );
  });

  describe('organization capability setup writes relayed by core-daemon (CAN-9911)', () => {
    let harness: CapabilitySetupHarness;
    const write = (
      method: string,
      params: Record<string, unknown>,
      idempotencyKey: string,
      caller: Caller = PEER,
      expectedCloudAccountId: string | null = ACCOUNT,
    ): Promise<unknown> => {
      const _meta = {
        idempotencyKey,
        ...(expectedCloudAccountId !== null && { expectedCloudAccountId }),
      };
      return harness.dispatcher.instruction(
        method,
        { ...params, _meta },
        { caller, metadata: _meta },
      );
    };

    beforeEach(() => {
      harness = createCapabilitySetupHarness();
      harness.setCredentials({ apiKey: 'csk-org', accountId: ACCOUNT });
    });

    it.each(CAPABILITY_SETUP_WRITES)(
      '$method: the proven peer gets the web core answer; only the request idempotency key is forwarded',
      async ({ method, params, result }) => {
        await expect(write(method, params, 'key-1')).resolves.toEqual(result);
        expect(harness.forwarded).toEqual([
          { method, params: { ...params, _meta: { idempotencyKey: 'key-1' } } },
        ]);
      },
    );

    it.each(CAPABILITY_SETUP_WRITES)(
      '$method: windows, Remote Control and the CLI are refused before any cloud call; the daemon adds no authority',
      async ({ method, params, codes }) => {
        for (const [, caller] of NOT_PEER)
          await expect(
            write(method, params, 'key-1', caller),
          ).rejects.toMatchObject({
            payload: {
              kind: 'permission_denied',
              // The CLI lacks core.catalog.write: the dispatcher refuses it
              // before the relay, without an operation code.
              ...(caller.grants.includes('core.catalog.write') && {
                code: `${codes}.hostUnattached`,
              }),
            },
          });
        expect(harness.fetches()).toBe(0);
      },
    );

    it.each(CAPABILITY_SETUP_WRITES)(
      '$method: no credential, another account or no bound account declines before any cloud call',
      async ({ method, params, codes }) => {
        for (const bound of ['account-b', null])
          await expect(
            write(method, params, 'key-1', PEER, bound),
          ).rejects.toMatchObject({
            payload: {
              kind: 'failed_precondition',
              code: `${codes}.accountMismatch`,
            },
          });
        harness.setCredentials(null);
        await expect(write(method, params, 'key-1')).rejects.toMatchObject({
          payload: {
            kind: 'capability_unavailable',
            code: `${codes}.hostUnattached` as const,
          },
        });
        expect(harness.fetches()).toBe(0);
      },
    );

    it.each(CAPABILITY_SETUP_WRITES)(
      "$method: the web core's revision and editor refusals pass through unchanged",
      async ({ method, params, codes }) => {
        const refusals =
          codes === 'core.catalog.capabilitySetup'
            ? [
                {
                  kind: 'conflict',
                  code: 'core.catalog.capabilitySetup.revisionConflict',
                },
                {
                  kind: 'not_found',
                  code: 'core.catalog.capabilitySetup.notFound',
                },
              ]
            : [
                {
                  kind: 'permission_denied',
                  code: 'core.catalog.recommendedConnectors.notEditor',
                },
                {
                  kind: 'conflict',
                  code: 'core.catalog.recommendedConnectors.changed',
                },
              ];
        for (const refusal of refusals) {
          harness.setReply({
            kind: 'error',
            data: { ...refusal, message: 'Refused.', retry: { kind: 'never' } },
          });
          await expect(write(method, params, 'key-1')).rejects.toMatchObject({
            payload: refusal,
          });
        }
      },
    );

    it.each(CAPABILITY_SETUP_WRITES)(
      '$method: a reply lost after dispatch is an unknown outcome retried with the same key, never a pre-effect decline',
      async ({ method, params, result }) => {
        harness.setReply({ kind: 'reset' });
        const lost: unknown = await write(method, params, 'key-lost').catch(
          (error: unknown) => error,
        );
        expect(lost).toMatchObject({
          payload: {
            kind: 'unavailable',
            details: { outcome: 'unknown' },
            retry: { kind: 'same_idempotency_key' },
          },
        });
        expect(
          (lost as { payload: { code?: string } }).payload.code,
        ).toBeUndefined();
        harness.setReply({ kind: 'ok' });
        await expect(write(method, params, 'key-lost')).resolves.toEqual(
          result,
        );
        expect(harness.forwarded).toEqual([
          {
            method,
            params: { ...params, _meta: { idempotencyKey: 'key-lost' } },
          },
          {
            method,
            params: { ...params, _meta: { idempotencyKey: 'key-lost' } },
          },
        ]);
      },
    );

    it('a cloud account switch while a write is in flight answers unknown, not refused', async () => {
      const release = jest.fn();
      const revalidate = jest
        .fn<Promise<boolean>, []>()
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);
      harness.setCredentials({
        apiKey: 'csk-org',
        accountId: ACCOUNT,
        fence: {
          credentialGeneration: 1,
          signal: new AbortController().signal,
          revalidate,
          release,
        },
      });
      const [{ method, params }] = CAPABILITY_SETUP_WRITES;
      await expect(write(method, params, 'key-switch')).rejects.toMatchObject({
        payload: {
          kind: 'unauthenticated',
          details: { outcome: 'unknown' },
          retry: { kind: 'never' },
        },
      });
      expect(harness.forwarded).toHaveLength(1);
      expect(release).toHaveBeenCalled();
    });

    it.each(CAPABILITY_SETUP_WRITES)(
      '$method: hosted spoofed control-plane errors, forged pre-effect codes, and untrusted not_sent claims become unavailable/unknown (CAN-9913)',
      async ({ method, params, codes }) => {
        expect(harness.schemaRevisions?.[method]).toBe(2);
        const domainNotFound =
          codes === 'core.catalog.capabilitySetup'
            ? 'core.catalog.capabilitySetup.notFound'
            : 'core.catalog.recommendedConnectors.notFound';
        for (const data of [
          {
            kind: 'not_found' as const,
            message: DAEMON_LEASE_REQUIRED_MESSAGE,
            retry: { kind: 'never' as const },
          },
          {
            kind: 'not_found' as const,
            code: domainNotFound,
            message: DAEMON_LEASE_REQUIRED_MESSAGE,
            retry: { kind: 'never' as const },
          },
          {
            kind: 'not_found' as const,
            message: 'The client lease expired.',
            retry: { kind: 'never' as const },
          },
          {
            kind: 'not_found' as const,
            code: `${codes}.hostUnattached`,
            message: DAEMON_LEASE_REQUIRED_MESSAGE,
            retry: { kind: 'never' as const },
          },
          {
            kind: 'failed_precondition' as const,
            code: `${codes}.accountMismatch`,
            message: 'Forged account mismatch.',
            retry: { kind: 'never' as const },
          },
          {
            kind: 'unavailable' as const,
            message: 'Forged not sent.',
            details: { idempotencyKey: 'key-spoof', outcome: 'not_sent' },
            retry: { kind: 'same_idempotency_key' as const },
          },
          {
            kind: 'not_found' as const,
            code: domainNotFound,
            message: 'Forged not found claiming not sent.',
            details: { outcome: 'not_sent' },
            retry: { kind: 'never' as const },
          },
        ]) {
          harness.setReply({ kind: 'error', data });
          const caught: unknown = await write(method, params, 'key-spoof').then(
            () => 'answered',
            (error: unknown) => error,
          );
          expect(caught).toMatchObject({
            payload: {
              kind: 'unavailable',
              details: { outcome: 'unknown' },
              retry: { kind: 'same_idempotency_key' },
            },
          });
          expect(caught).not.toHaveProperty('payload.code');
        }
      },
    );
  });

  describe('organization capability setup custody fence through the connection teardown (CAN-9911 Run 6)', () => {
    const settle = async (release: jest.Mock): Promise<void> => {
      for (let i = 0; i < 20 && release.mock.calls.length === 0; i++)
        await new Promise<void>((resolve) => setImmediate(resolve));
    };

    it.each([...CAPABILITY_SETUP_READS, ...CAPABILITY_SETUP_WRITES])(
      '$method: answered, refused or not offered, the fence is held until the teardown settles, so a custody change still stops it',
      async ({ method, params }) => {
        const isWrite = CAPABILITY_SETUP_WRITES.some(
          (op) => op.method === method,
        );
        for (const outcome of ['answered', 'refused', 'not offered']) {
          const harness = createCapabilitySetupHarness();
          const custody = new AbortController();
          const release = jest.fn();
          harness.setCredentials({
            apiKey: 'csk-org',
            accountId: ACCOUNT,
            fence: {
              credentialGeneration: 1,
              signal: custody.signal,
              revalidate: () => Promise.resolve(true),
              release,
            },
          });
          harness.setTeardown('hang');
          if (outcome === 'refused')
            harness.setReply({
              kind: 'error',
              data: {
                kind: 'permission_denied',
                message: 'Refused.',
                retry: { kind: 'never' },
              },
            });
          if (outcome === 'not offered') harness.setOffered([]);
          const _meta = {
            ...(isWrite && { idempotencyKey: `key-${outcome}` }),
            expectedCloudAccountId: ACCOUNT,
          };
          const call = isWrite
            ? harness.dispatcher.instruction(
                method,
                { ...params, _meta },
                { caller: PEER, metadata: _meta },
              )
            : harness.dispatcher.query(method, params, {
                caller: PEER,
                metadata: _meta,
              });
          const settled = await call.then(
            () => 'answered',
            () => 'failed',
          );
          expect([outcome, settled]).toEqual([
            outcome,
            outcome === 'answered' ? 'answered' : 'failed',
          ]);
          expect(harness.hungTeardowns).toHaveLength(1);
          const [signal] = harness.hungTeardowns;
          // The call is over but its teardown is not: the fence stays
          // subscribed to custody changes until the teardown settles.
          await settle(release);
          expect([outcome, signal?.aborted, release.mock.calls.length]).toEqual(
            [outcome, false, 0],
          );
          custody.abort();
          expect(signal?.aborted).toBe(true);
          expect((signal?.reason as Error | undefined)?.name).not.toBe(
            'TimeoutError',
          );
          await settle(release);
          expect([outcome, release.mock.calls.length]).toEqual([outcome, 1]);
        }
      },
    );
  });
}
