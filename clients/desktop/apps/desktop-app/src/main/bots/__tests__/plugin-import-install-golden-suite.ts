import { standIn } from '@canopy/core-runtime/platform/testing';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as Imports from '../../plugins/plugin-import-install';
import type * as Writes from '../../lib/daemon-plugin-write-route';
import type * as DaemonAccess from '../../canopy-runtime/electron-daemon-access';
import { CORE_CATALOG_PLUGIN_WRITE_CODES } from '@canopy/protocol/canopy-core';
import type {
  OperationService,
  OperationLedger,
} from '@canopy/core-runtime/node/operations';

jest.mock('../../plugins/plugin-import-install', () => {
  const { daemonPluginWriteRoute } = jest.requireActual<typeof Writes>(
    '../../lib/daemon-plugin-write-route',
  );
  const declined: Writes.DaemonPluginWriteRoute['installExternal'] = async (
    _request,
    inProcess,
  ) => ({
    routed: false,
    result: await inProcess({ daemonDeclined: true }),
  });
  daemonPluginWriteRoute.installExternal = declined;
  return jest.requireActual<typeof Imports>(
    '../../plugins/plugin-import-install',
  );
});

const SOURCE = 'acme/plugins';
const { hostDeclined, hostUnattached } = CORE_CATALOG_PLUGIN_WRITE_CODES;

type Service =
  | 'installs'
  | 'latched'
  | 'host_unavailable'
  | 'lease_lapsed'
  | 'declines'
  | 'has no host'
  | 'is too old'
  | 'lacks the operation'
  | 'drops the reply';

async function routeTo(
  service: Service,
  sent: unknown[] = [],
  events: string[] = [],
): Promise<Writes.DaemonPluginWriteRoute> {
  const { CanopyOperationError, DAEMON_LEASE_REQUIRED_MESSAGE } =
    await import('@canopy/core-runtime/runtime/errors');
  const { createDaemonPluginWriteRoute } = jest.requireActual<typeof Writes>(
    '../../lib/daemon-plugin-write-route',
  );
  const refusals: Partial<Record<Service, Error>> = {
    'drops the reply': new Error('dropped'),
    lease_lapsed: new CanopyOperationError({
      kind: 'not_found',
      message: DAEMON_LEASE_REQUIRED_MESSAGE,
      retry: { kind: 'never' },
    }),
    declines: new CanopyOperationError({
      kind: 'capability_unavailable',
      code: hostDeclined,
      message: 'declined',
      retry: { kind: 'never' },
    }),
    'has no host': new CanopyOperationError({
      kind: 'capability_unavailable',
      code: hostUnattached,
      message: 'declined',
      retry: { kind: 'never' },
    }),
  };
  const client = {
    signal: new AbortController().signal,
    manifest: {
      has: (): boolean => service !== 'lacks the operation',
      schemaRevisions: new Map([
        [
          'core.catalog.plugin.installExternal',
          service === 'is too old' ? 2 : 3,
        ],
      ]),
    },
    instruction: (name: string, params: unknown): Promise<unknown> => {
      events.push(name);
      sent.push(params);
      const refusal = refusals[service];
      return refusal === undefined
        ? Promise.resolve({ success: true })
        : Promise.reject(refusal);
    },
  };
  return createDaemonPluginWriteRoute({
    platform: 'linux',
    reachable: () => service !== 'latched',
    onFallback: () => undefined,
    afterSend: () => Promise.resolve(),
    unreachableReason: (error) =>
      error instanceof Error && error.message === 'dropped'
        ? 'host_unavailable'
        : null,
    session: () =>
      service === 'host_unavailable'
        ? Promise.reject(new Error('dropped'))
        : Promise.resolve(standIn<Writes.DaemonPluginWriteClient>(client)),
  });
}

export function registerPluginImportInstallSuite(): void {
  describe('Installing a plugin something else asked for', () => {
    const TARGET = { marketplaceId: 'market', pluginName: 'demo' };
    const MOCKED = [
      '../../plugins/harness-install-runtime',
      '../../plugins/invocable-inventory-service',
      '../../lib/daemon-plugin-write-route',
    ];
    afterEach(() => {
      for (const path of MOCKED) jest.dontMock(path);
    });

    async function install(
      from: 'a share' | 'a recommendation' | 'the catalog' | 'the advisor',
      service: Service,
      revision?: string,
    ): Promise<{
      sent: unknown[];
      inMain: number;
      madeTheirOwn: unknown[];
      error?: unknown;
    }> {
      const sent: unknown[] = [];
      const madeTheirOwn: unknown[] = [];
      let inMain = 0;
      let error: unknown;
      const events: string[] = [];
      const daemonPluginWriteRoute = await routeTo(service, sent, events);
      await jest.isolateModulesAsync(async () => {
        jest.doMock(MOCKED[0], () => ({
          noteDirectPluginAdd: (): number => events.push('fence'),
          releasePluginCompanionLinks: (item: unknown): Promise<void> => {
            events.push('release');
            madeTheirOwn.push(item);
            return Promise.resolve();
          },
          resyncHarnessInstallsAfterUpdate: (): Promise<number> =>
            Promise.resolve(events.push('resync')),
        }));
        jest.doMock(MOCKED[1], () => ({
          refreshInvocableInventoryAfterMutation: (): number =>
            events.push('refresh'),
        }));
        jest.doMock(MOCKED[2], () => ({ daemonPluginWriteRoute }));
        const imports = jest.requireActual<typeof Imports>(
          '../../plugins/plugin-import-install',
        );
        const here = (): Promise<{ success: true }> => {
          events.push('main');
          inMain += 1;
          return Promise.resolve({ success: true });
        };
        await (
          from === 'the catalog' || from === 'the advisor'
            ? imports.installImportedBuiltIn(
                { ...TARGET, providers: ['claude'] },
                here,
                from === 'the advisor'
                  ? (): number => events.push('refresh')
                  : undefined,
              )
            : imports.installImportedPlugin(
                {
                  ...TARGET,
                  sourceUrl: 'https://github.com/acme/demo.git',
                  remote: from === 'a share',
                  ...(revision === undefined ? {} : { revision }),
                },
                here,
              )
        ).catch((caught: unknown) => {
          error = caught;
        });
      });
      const builtIn = from === 'the catalog' || from === 'the advisor';
      const operation = builtIn
        ? 'core.catalog.plugin.installBuiltIn'
        : 'core.catalog.plugin.installExternal';
      const post = builtIn
        ? from === 'the advisor'
          ? ['release', 'refresh']
          : ['release']
        : ['refresh', 'release', 'resync'];
      expect(events).toEqual([
        'fence',
        ...(sent.length ? [operation] : []),
        ...(inMain ? ['main'] : error === undefined ? post : []),
      ]);
      return {
        sent,
        inMain,
        madeTheirOwn,
        ...(error === undefined ? {} : { error }),
      };
    }

    it.each([
      'a share',
      'a recommendation',
      'the catalog',
      'the advisor',
    ] as const)(
      'for %s, installs once, as the person’s own: in the service, or here only if the service did nothing',
      async (from) => {
        const once = [
          expect.objectContaining({
            ...TARGET,
            ...(from === 'the catalog' || from === 'the advisor'
              ? { providers: ['claude'] }
              : {
                  sourceUrl: 'https://github.com/acme/demo.git',
                  remote: from === 'a share',
                  origin: { kind: 'main', strict: from === 'a share' },
                }),
          }),
        ];
        expect(await install(from, 'installs')).toEqual({
          sent: once,
          inMain: 0,
          madeTheirOwn: [{ kind: 'plugin', ...TARGET }],
        });
        expect(await install(from, 'latched')).toEqual({
          sent: [],
          inMain: 1,
          madeTheirOwn: [],
        });
        expect(await install(from, 'declines')).toEqual({
          sent: once,
          inMain: 1,
          madeTheirOwn: [],
        });
        expect(await install(from, 'drops the reply')).toMatchObject({
          sent: once,
          inMain: 0,
          madeTheirOwn: [],
          error: { payload: { retry: { kind: 'same_idempotency_key' } } },
        });
      },
    );

    it('never sends a share’s reviewed version to a service that would install the latest', async () => {
      expect(await install('a share', 'installs', 'a'.repeat(40))).toEqual({
        sent: [],
        inMain: 1,
        madeTheirOwn: [],
      });
      expect(await install('a share', 'is too old')).toEqual({
        sent: [],
        inMain: 1,
        madeTheirOwn: [],
      });
    });
  });

  describe('Changing plugins while the background service is away', () => {
    const PERSON = {
      authorityId: 'local-desktop',
      interfaceKind: 'desktop',
      grants: [],
    };
    const CALLERS = {
      window: {
        ...PERSON,
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-web-contents:1',
      },
      'window relay': {
        ...PERSON,
        principalId: 'local-desktop-renderer:main',
        clientInstanceId: 'renderer-relay:main',
      },
      'Remote Control': {
        ...PERSON,
        principalId: 'remote-device:controller',
        clientInstanceId: 'remote-bridge:7',
      },
      agent: {
        ...PERSON,
        interfaceKind: 'mcp',
        principalId: 'local-desktop-user',
        clientInstanceId: 'agent-chat-send',
      },
    };
    type Caller = keyof typeof CALLERS;
    type Run = (params: unknown, context: unknown) => Promise<unknown>;
    const EVERY_WRITE = ['add', 'remove', 'install'];

    let folder: string;
    let close: (() => void)[];
    beforeEach(() => {
      folder = mkdtempSync(join(tmpdir(), 'plugin-writes-'));
      close = [];
    });
    afterEach(() => {
      for (const closeLedger of close) closeLedger();
      rmSync(folder, { recursive: true, force: true });
    });

    async function catalog(
      service: Service,
      overrides: {
        findPlugin?: () => Promise<object | null>;
        catalogInstall?: Writes.DaemonPluginWriteRoute['catalogInstall'];
        refreshSources?: (plan: { failClosed?: boolean }) => Promise<object>;
      } = {},
    ): Promise<{
      ran: string[];
      run: (
        caller: Caller,
        operation: string,
        params: object,
        idempotencyKey?: string,
      ) => Promise<unknown>;
      install: (caller: Caller, key?: string) => Promise<unknown>;
      writeAll: (caller: Caller) => Promise<unknown[]>;
    }> {
      const { OperationService } =
        await import('@canopy/core-runtime/node/operations');
      const { OperationLedger } =
        await import('@canopy/core-runtime/node/operations/ledger');
      const { CatalogMutationRuns, createCoreCatalogHandlers } =
        await import('@canopy/core-runtime/node/catalog');
      const { createDesktopCatalogMutationHost } =
        await import('../../canopy-runtime/core-catalog-mutation-host');
      const { createCoreCatalogAdapter } =
        await import('../../canopy-runtime/core-catalog-adapter');
      const { catalogPluginInstallAlias } =
        await import('../../canopy-runtime/daemon-catalog-plugin-install-route');
      const { isDaemonRoutableCaller } =
        await import('../../canopy-runtime/daemon-routable-caller');
      const ran: string[] = [];
      const inMain =
        (name: string, value: unknown): (() => Promise<unknown>) =>
        () => {
          ran.push(name);
          return Promise.resolve(value);
        };
      const route = await routeTo(service);
      const host = standIn<
        NonNullable<Parameters<typeof createCoreCatalogAdapter>[0]['host']>
      >({
        ...createDesktopCatalogMutationHost(
          standIn({
            listSources: () =>
              Promise.resolve([{ sourceId: SOURCE, locator: { kind: 'git' } }]),
          }),
          {
            route,
            removeRoute: route,
            portal: standIn({
              addRemoteControlMarketplace: inMain('add', {
                marketplace: { id: SOURCE },
              }),
            }),
            service: standIn({
              codexPinnedRemoveRefusal: () => Promise.resolve(undefined),
              removeMarketplace: inMain('remove', {
                success: true,
                data: {
                  removedProviders: ['claude', 'codex'],
                  providerOutcomes: {
                    claude: { removed: true },
                    codex: { removed: true },
                  },
                },
              }),
            }),
            handlers: standIn({
              refreshAfterSuccess: (_reason: string, run: () => unknown) =>
                run(),
            }),
            runSerialized: (run) => run(),
            refreshInventory: () => undefined,
          },
        ),
        findPlugin:
          overrides.findPlugin ??
          ((): Promise<{
            entryId: string;
            marketplaceId: string;
            pluginName: string;
            install: string;
          }> =>
            Promise.resolve({
              entryId: 'plugin:market/demo',
              marketplaceId: 'market',
              pluginName: 'demo',
              install: 'managed',
            })),
        installPlugin: inMain('install', { installed: ['claude'] }),
        refreshSources: overrides.refreshSources,
      });
      const ledger = (): OperationService => {
        const file = join(folder, `operations-${String(close.length)}.sqlite`);
        const operations = new OperationService({
          openLedger: (): OperationLedger => OperationLedger.open(file),
        });
        close.push(() => operations.close());
        return operations;
      };
      const operations = ledger();
      const runs = new CatalogMutationRuns({ operations: ledger() });
      const failClosed = ({
        caller,
      }: {
        caller: Parameters<typeof isDaemonRoutableCaller>[0];
      }): boolean => isDaemonRoutableCaller(caller);
      const adapter = createCoreCatalogAdapter({ operations, host });
      const instructions = standIn<Record<string, Run>>({
        ...adapter.instructions,
        'core.catalog.plugin.install': catalogPluginInstallAlias(
          createCoreCatalogHandlers({ host, runs, failClosed }).instructions[
            'core.catalog.plugin.install'
          ],
          {
            host,
            runs,
            failClosed,
            route:
              overrides.catalogInstall === undefined
                ? route
                : { catalogInstall: overrides.catalogInstall },
          },
        ),
      });
      let requests = 0;
      const run = async (
        caller: Caller,
        operation: string,
        params: object,
        idempotencyKey = `${caller}:${String((requests += 1))}`,
      ): Promise<unknown> =>
        instructions[operation]?.(
          { ...params, _meta: { idempotencyKey } },
          {
            requestId: idempotencyKey,
            caller: CALLERS[caller],
            metadata: {},
            signal: new AbortController().signal,
          },
        );
      const install = (caller: Caller, key?: string): Promise<unknown> =>
        run(
          caller,
          'core.catalog.plugin.install',
          { entryId: 'plugin:market/demo', providers: ['claude'] },
          key,
        );
      const writeAll = async (caller: Caller): Promise<unknown[]> => {
        const refusals: unknown[] = [];
        const providers = ['claude', 'codex'];
        for (const write of [
          () =>
            run(caller, 'core.catalog.source.upsert', {
              sourceId: null,
              expectedRevision: null,
              locator: { kind: 'git', repository: SOURCE, ref: null },
              enabled: true,
              providers,
            }),
          () =>
            run(caller, 'core.catalog.source.delete', {
              sourceId: SOURCE,
              expectedRevision: null,
              providers,
            }),
          () => install(caller),
        ])
          await write().catch((error: unknown) => refusals.push(error));
        return refusals;
      };
      return { ran, run, install, writeAll };
    }

    it.each(['latched', 'host_unavailable', 'lease_lapsed'] as const)(
      'refuses a window’s change with a retry and does nothing itself (%s)',
      async (service) => {
        const { CORE_CATALOG_SOURCE_INSTRUCTION_DEFINITIONS } =
          await import('@canopy/protocol/canopy-core');
        for (const caller of ['window', 'window relay'] as const) {
          const { ran, writeAll } = await catalog(service);
          const refusals = await writeAll(caller);
          expect(ran).toEqual([]);
          expect(refusals).toHaveLength(3);
          for (const refusal of refusals)
            expect(refusal).toMatchObject({
              payload: {
                kind: 'unavailable',
                details: { reason: service },
                retry: {
                  kind: 'after_refresh',
                  resource: 'core.catalog.source',
                },
              },
            });
          expect(
            CORE_CATALOG_SOURCE_INSTRUCTION_DEFINITIONS[
              'core.catalog.plugin.install'
            ].error.safeParse(Reflect.get(Object(refusals.at(-1)), 'payload'))
              .success,
          ).toBe(true);
        }
      },
    );

    it('still changes plugins for Remote Control and agents while the service is latched', async () => {
      for (const caller of ['Remote Control', 'agent'] as const) {
        const { ran, writeAll } = await catalog('latched');
        expect(await writeAll(caller)).toEqual([]);
        expect(ran.sort()).toEqual([...EVERY_WRITE].sort());
      }
    });

    it('changes plugins itself, for a window too, when the service hands the work back', async () => {
      for (const service of [
        'declines',
        'has no host',
        'lacks the operation',
      ] as const) {
        const { ran, writeAll } = await catalog(service);
        expect(await writeAll('window')).toEqual([]);
        expect(ran.sort()).toEqual([...EVERY_WRITE].sort());
      }
    });

    it('installs nothing for an entry a window’s catalog no longer lists, and repeats a recorded answer', async () => {
      let isListed = true;
      const { ran, install } = await catalog('has no host', {
        findPlugin: () =>
          Promise.resolve(
            isListed
              ? {
                  entryId: 'plugin:market/demo',
                  marketplaceId: 'market',
                  pluginName: 'demo',
                  install: 'managed',
                }
              : null,
          ),
      });
      const first = await install('window', 'same-request');
      isListed = false;
      await expect(install('window', 'same-request')).resolves.toEqual(first);
      await expect(install('window', 'another')).rejects.toMatchObject({
        payload: { code: 'core.catalog.pluginNotFound' },
      });
      expect(ran).toEqual(['install']);
    });

    it('installs nothing for a window whose catalog can’t be read, but still does for Remote Control', async () => {
      for (const caller of ['window', 'Remote Control'] as const) {
        let reads = 0;
        const { ran, install } = await catalog('installs', {
          findPlugin: () => {
            reads += 1;
            return reads === 1
              ? Promise.reject(new Error('unreadable'))
              : Promise.resolve({
                  entryId: 'plugin:market/demo',
                  marketplaceId: 'market',
                  pluginName: 'demo',
                  install: 'managed',
                });
          },
        });
        const answer = install(caller);
        if (caller === 'window')
          await expect(answer).rejects.toMatchObject({
            payload: { code: 'core.catalog.pluginNotFound' },
          });
        else
          await expect(answer).resolves.toMatchObject({
            installedProviders: ['claude'],
          });
        expect(ran).toEqual(caller === 'window' ? [] : ['install']);
      }
    });

    it.each<[Caller, boolean]>([
      ['window', true],
      ['window relay', true],
      ['Remote Control', false],
      ['agent', false],
    ])(
      'a source refresh for %s asks to fail closed while the service is away: %s',
      async (caller, failClosed) => {
        const asked = Promise.withResolvers<object>();
        const { run } = await catalog('installs', {
          refreshSources: (plan) => {
            asked.resolve(plan);
            return Promise.resolve({ refreshed: [SOURCE], failed: [] });
          },
        });
        await run(caller, 'core.catalog.source.refresh', {
          sourceIds: 'all',
          mode: 'scan',
          providers: ['claude', 'codex'],
        });
        expect(await asked.promise).toMatchObject({ failClosed });
      },
    );

    it('answers a window and Remote Control separately when both install at once', async () => {
      for (const order of [
        ['window', 'Remote Control'],
        ['Remote Control', 'window'],
      ] as const) {
        const held = Promise.withResolvers<void>();
        let sends = 0;
        const { ran, install } = await catalog('latched', {
          catalogInstall: async (_request, inProcess) => {
            sends += 1;
            await held.promise;
            return {
              routed: false,
              result: await inProcess({
                daemonDeclined: false,
                outage: 'latched',
              }),
            };
          },
        });
        const answers = Promise.all(
          [...order, 'window' as const].map((caller) => {
            const answer = install(caller);
            return caller === 'window'
              ? expect(answer).rejects.toMatchObject({
                  payload: { details: { reason: 'latched' } },
                })
              : expect(answer).resolves.toMatchObject({
                  installedProviders: ['claude'],
                });
          }),
        );
        await new Promise((resolve) => setImmediate(resolve));
        held.resolve();
        await answers;
        expect(sends).toBe(2);
        expect(ran).toEqual(['install']);
      }
    });

    it('never changes plugins for a service that works in another data folder', async () => {
      const { getDataDir } = await import('../../lib/paths');
      const { createDaemonPluginWriteRoute } = jest.requireActual<
        typeof Writes
      >('../../lib/daemon-plugin-write-route');
      const access = jest.requireMock<typeof DaemonAccess>(
        '../../canopy-runtime/electron-daemon-access',
      );
      const context = jest.spyOn(access, 'getElectronDaemonFilesContext');
      const connections = jest.spyOn(access, 'getElectronDaemonConnections');
      const instruction = jest.fn(() => Promise.resolve({ success: true }));
      connections.mockReturnValue(
        standIn({
          get: () =>
            Promise.resolve({
              client: {
                signal: new AbortController().signal,
                manifest: { has: () => true },
                instruction,
              },
            }),
        }),
      );
      const removeAt = async (canonicalDataRoot: string): Promise<number> => {
        context.mockResolvedValue({ authorityId: 'local', canonicalDataRoot });
        let inMain = 0;
        await createDaemonPluginWriteRoute({
          platform: 'linux',
          reachable: () => true,
          onFallback: () => undefined,
          afterSend: () => Promise.resolve(),
        }).removeMarketplace({ id: SOURCE }, () => {
          inMain += 1;
          return Promise.resolve({ success: true });
        });
        return inMain;
      };
      try {
        mkdirSync(getDataDir(), { recursive: true });
        const alias = join(folder, 'alias');
        symlinkSync(getDataDir(), alias, 'junction');
        expect(await removeAt(alias)).toBe(1);
        const other = join(folder, 'other');
        mkdirSync(other);
        await expect(removeAt(other)).rejects.toMatchObject({
          payload: {
            kind: 'unavailable',
            details: { reason: 'data_root_mismatch' },
            retry: { kind: 'never' },
          },
        });
        expect(instruction).not.toHaveBeenCalled();
      } finally {
        context.mockRestore();
        connections.mockRestore();
      }
    });

    it("publishes a person's own skill for the account that pressed, only as the background service lists it now", async () => {
      const { getDataDir } = await import('../../lib/paths');
      const { OperationService } =
        await import('@canopy/core-runtime/node/operations');
      const { OperationLedger } =
        await import('@canopy/core-runtime/node/operations/ledger');
      const { createCoreCatalogAdapter } =
        await import('../../canopy-runtime/core-catalog-adapter');
      const access = jest.requireMock<typeof DaemonAccess>(
        '../../canopy-runtime/electron-daemon-access',
      );
      const at = '2026-12-25T00:00:00.000Z';
      const entry = { entryId: 'skill:custom/release-notes', kind: 'skill' };
      const snapshot = {
        revision: 1,
        generatedAt: at,
        entries: [
          {
            ...entry,
            name: 'release-notes',
            description: 'Writes the release notes.',
            source: 'user',
            content: {
              kind: 'skill',
              entrypoint: null,
              selectionRef: { sourceId: 'custom', skillName: 'release-notes' },
            },
            availability: 'available',
            revision: 3,
            createdAt: at,
            updatedAt: at,
          },
        ],
      };
      const publication = {
        publicationId: 'cloud-skill',
        remoteEntryId: 'skill:cloud-custom/cloud-skill',
        revision: 'content-hash',
      };
      const publishSkill = jest
        .spyOn(
          await import('../../skills/publish-skill-to-cloud'),
          'publishSkillToCloud',
        )
        .mockResolvedValue(publication);
      const connections: jest.SpyInstance = jest.spyOn(
        access,
        'getElectronDaemonConnections',
      );
      const health: jest.SpyInstance = jest.spyOn(
        await import('../../canopy-runtime/electron-daemon-health'),
        'getElectronDaemonHealth',
      );
      const spies = [
        publishSkill,
        jest.spyOn(access, 'getElectronDaemonFilesContext').mockResolvedValue({
          authorityId: 'local',
          canonicalDataRoot: getDataDir(),
        }),
        connections.mockReturnValue({
          get: () =>
            Promise.resolve({
              client: {
                signal: new AbortController().signal,
                query: () => Promise.resolve(snapshot),
              },
            }),
        }),
        health.mockReturnValue({
          isLatched: () => false,
          setConsumerEnabled: () => undefined,
          noteFallback: () => undefined,
        }),
        jest
          .spyOn(
            await import('../../pipelines/daemon-pipeline-owner'),
            'ensureDaemonPipelineOwnerSettlement',
          )
          .mockResolvedValue(undefined),
      ];
      const operations = new OperationService({
        openLedger: (): OperationLedger =>
          OperationLedger.open(join(folder, 'publish.sqlite')),
      });
      close.push(() => operations.close());
      const { instructions } = createCoreCatalogAdapter({ operations });
      const pkg = {
        analysisId: 'analysis-1',
        selectedOptionalResourceIds: [],
        keepInStep: false,
      };
      const send: jest.Mock<unknown> = jest.fn(
        instructions?.['core.catalog.entry.publish'],
      );
      const publish = async (expectedRevision: number): Promise<unknown> =>
        await send(
          {
            ...entry,
            expectedRevision,
            visibility: 'private',
            teamId: null,
            organizationId: null,
            package: pkg,
            expectedAccountId: 'account-1',
            _meta: { idempotencyKey: `publish-${expectedRevision}` },
          },
          {
            requestId: `publish-${expectedRevision}`,
            caller: CALLERS.window,
            metadata: {},
            signal: new AbortController().signal,
          },
        );
      try {
        await expect(publish(2)).rejects.toMatchObject({
          payload: { code: 'core.catalog.revisionConflict' },
        });
        expect(await publish(3)).toEqual(publication);
        expect(publishSkill.mock.calls).toEqual([
          [entry.entryId, pkg, undefined, { expectedAccountId: 'account-1' }],
        ]);
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    });
  });
}
