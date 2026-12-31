import type * as Imports from '../../plugins/plugin-import-install';
import type * as Writes from '../../lib/daemon-plugin-write-route';
import type * as MutationHost from '../../canopy-runtime/core-catalog-mutation-host';
import type * as DaemonAccess from '../../canopy-runtime/electron-daemon-access';
import { CORE_CATALOG_PLUGIN_WRITE_CODES } from '@canopy/protocol/canopy-core';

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

export function registerPluginImportInstallSuite(): void {
  describe('CAN-9911 I4: main plugin imports', () => {
    const target = { marketplaceId: 'market', pluginName: 'demo' };
    const sourceUrl = 'https://github.com/acme/demo.git';
    const modules = [
      '../../plugins/harness-install-runtime',
      '../../plugins/invocable-inventory-service',
      '../../lib/daemon-plugin-write-route',
    ];
    afterEach(() => {
      for (const name of modules) jest.dontMock(name);
    });

    async function run(
      caller: 'share' | 'recommendation' | 'advisor' | 'backfill',
      mode: 'served' | 'unreachable' | 'skills' | 'lost' | 'old' | 'pinned',
    ): Promise<string[]> {
      const events: string[] = [];
      const { CanopyOperationError } =
        await import('@canopy/core-runtime/runtime/errors');
      const { createDaemonPluginWriteRoute } = jest.requireActual<
        typeof Writes
      >('../../lib/daemon-plugin-write-route');
      await jest.isolateModulesAsync(async () => {
        const route = createDaemonPluginWriteRoute({
          platform: 'win32',
          reachable: () => mode !== 'unreachable',
          onFallback: () => undefined,
          unreachableReason: (error) =>
            error instanceof Error && error.message === 'dropped'
              ? 'host_unavailable'
              : null,
          session: () =>
            Promise.resolve({
              signal: new AbortController().signal,
              manifest: {
                has: () => true,
                schemaRevisions: new Map([
                  [
                    'core.catalog.plugin.installExternal',
                    mode === 'old' ? 2 : 3,
                  ],
                ]),
              },
              instruction: (op: string, params: unknown): Promise<unknown> => {
                events.push(op);
                expect(params).toMatchObject(
                  caller === 'backfill' || caller === 'advisor'
                    ? { ...target, providers: ['claude'] }
                    : {
                        ...target,
                        sourceUrl,
                        remote: caller === 'share',
                        origin: { kind: 'main', strict: caller === 'share' },
                      },
                );
                if (mode === 'skills')
                  throw new CanopyOperationError({
                    kind: 'capability_unavailable',
                    code: CORE_CATALOG_PLUGIN_WRITE_CODES.hostDeclined,
                    message: 'Requires skills',
                    retry: { kind: 'never' },
                  });
                if (mode === 'lost') throw new Error('dropped');
                return Promise.resolve({ success: true });
              },
            } as unknown as Writes.DaemonPluginWriteClient),
        });
        jest.doMock(modules[0], () => ({
          noteDirectPluginAdd: (): number => events.push('fence'),
          releasePluginCompanionLinks: (): Promise<number> =>
            Promise.resolve(events.push('release')),
          resyncHarnessInstallsAfterUpdate: (): Promise<number> =>
            Promise.resolve(events.push('resync')),
        }));
        jest.doMock(modules[1], () => ({
          refreshInvocableInventoryAfterMutation: (): number =>
            events.push('refresh'),
        }));
        jest.doMock(modules[2], () => ({ daemonPluginWriteRoute: route }));
        const imports = jest.requireActual<typeof Imports>(
          '../../plugins/plugin-import-install',
        );
        const fallback = (): Promise<{ success: true }> => {
          events.push('main');
          return Promise.resolve({ success: true });
        };
        const attempt =
          caller === 'backfill' || caller === 'advisor'
            ? imports.installImportedBuiltIn(
                { ...target, providers: ['claude'] },
                fallback,
                caller === 'advisor'
                  ? (): void => {
                      events.push('refresh');
                    }
                  : undefined,
              )
            : imports.installImportedPlugin(
                {
                  ...target,
                  sourceUrl,
                  remote: caller === 'share',
                  ...(mode === 'pinned' && { revision: 'a'.repeat(40) }),
                },
                fallback,
              );
        if (mode === 'lost')
          await expect(attempt).rejects.toMatchObject({
            payload: { retry: { kind: 'same_idempotency_key' } },
          });
        else await expect(attempt).resolves.toMatchObject({ success: true });
      });
      return events;
    }

    it.each(['share', 'recommendation', 'advisor', 'backfill'] as const)(
      '%s fences before send, falls back only before effects, and settles once',
      async (caller) => {
        const op =
          caller === 'backfill' || caller === 'advisor'
            ? 'core.catalog.plugin.installBuiltIn'
            : 'core.catalog.plugin.installExternal';
        const post =
          caller === 'backfill' || caller === 'advisor'
            ? caller === 'advisor'
              ? ['release', 'refresh']
              : ['release']
            : ['refresh', 'release', 'resync'];
        expect(await run(caller, 'served')).toEqual(['fence', op, ...post]);
        expect(await run(caller, 'unreachable')).toEqual(['fence', 'main']);
        expect(await run(caller, 'skills')).toEqual(['fence', op, 'main']);
        expect(await run(caller, 'lost')).toEqual(['fence', op]);
      },
    );

    it('never sends a share pin as HEAD or invents a window for a revision 2 peer', async () => {
      expect(await run('share', 'pinned')).toEqual(['fence', 'main']);
      expect(await run('share', 'old')).toEqual(['fence', 'main']);
    });
  });

  describe('CAN-9913: window source writes refuse a daemon outage before the send', () => {
    const KEY_REASONS = [
      'latched',
      'host_unavailable',
      'lease_lapsed',
    ] as const;
    type HandBackCode = (typeof CORE_CATALOG_PLUGIN_WRITE_CODES)[
      | 'hostDeclined'
      | 'hostUnattached'];

    async function routeIn(
      state:
        | (typeof KEY_REASONS)[number]
        | 'hostDeclined'
        | 'hostUnattached'
        | 'unadvertised',
    ): Promise<Writes.DaemonPluginWriteRoute> {
      const { CanopyOperationError, DAEMON_LEASE_REQUIRED_MESSAGE } =
        await import('@canopy/core-runtime/runtime/errors');
      const { createDaemonPluginWriteRoute } = jest.requireActual<
        typeof Writes
      >('../../lib/daemon-plugin-write-route');
      const refusal = (code?: HandBackCode): Error =>
        new CanopyOperationError({
          kind: code === undefined ? 'not_found' : 'capability_unavailable',
          ...(code !== undefined && { code }),
          message:
            code === undefined ? DAEMON_LEASE_REQUIRED_MESSAGE : 'declined',
          retry: { kind: 'never' },
        });
      return createDaemonPluginWriteRoute({
        platform: 'linux',
        reachable: () => state !== 'latched',
        onFallback: () => undefined,
        afterSend: () => Promise.resolve(),
        unreachableReason: (error) =>
          error instanceof Error && error.message === 'dropped'
            ? 'host_unavailable'
            : null,
        session: (): Promise<Writes.DaemonPluginWriteClient> =>
          state === 'host_unavailable'
            ? Promise.reject(new Error('dropped'))
            : Promise.resolve({
                signal: new AbortController().signal,
                manifest: { has: () => state !== 'unadvertised' },
                instruction: (): Promise<never> =>
                  Promise.reject(
                    refusal(
                      state === 'lease_lapsed'
                        ? undefined
                        : CORE_CATALOG_PLUGIN_WRITE_CODES[
                            state === 'hostDeclined'
                              ? 'hostDeclined'
                              : 'hostUnattached'
                          ],
                    ),
                  ),
              } as unknown as Writes.DaemonPluginWriteClient),
      });
    }

    async function fallbackFor(
      state: Parameters<typeof routeIn>[0],
    ): Promise<unknown[]> {
      const seen: unknown[] = [];
      const route = await routeIn(state);
      await route.removeMarketplace({ id: 'acme/plugins' }, (fallback) => {
        seen.push(fallback);
        return Promise.resolve({ success: true });
      });
      return seen;
    }

    it.each(KEY_REASONS)(
      'the route refuses session failures before any local write (%s)',
      async (reason) => {
        if (reason === 'latched') {
          expect(await fallbackFor(reason)).toEqual([
            { daemonDeclined: false, outage: reason },
          ]);
          return;
        }
        await expect(fallbackFor(reason)).rejects.toMatchObject({
          payload: { kind: 'unavailable', details: { reason } },
        });
      },
    );

    it('a decline or an unadvertised op stays an untagged hand-back', async () => {
      expect(await fallbackFor('hostDeclined')).toEqual([
        { daemonDeclined: false },
      ]);
      expect(await fallbackFor('hostUnattached')).toEqual([
        { daemonDeclined: true },
      ]);
      expect(await fallbackFor('unadvertised')).toEqual([
        { daemonDeclined: false },
      ]);
    });

    type Host = ReturnType<
      typeof MutationHost.createDesktopCatalogMutationHost
    >;
    const SOURCE = 'acme/plugins';
    const BOTH = ['claude', 'codex'] as const;

    async function mutationHost(
      fallback: Writes.InProcessFallback | Writes.DaemonPluginWriteRoute,
      events: string[],
    ): Promise<Host> {
      const { createDesktopCatalogMutationHost } =
        await import('../../canopy-runtime/core-catalog-mutation-host');
      const handBack = <T>(
        _input: unknown,
        inProcess: (f?: Writes.InProcessFallback) => Promise<T>,
      ): Promise<{ routed: false; result: T }> =>
        inProcess(fallback as Writes.InProcessFallback).then((result) => ({
          routed: false,
          result,
        }));
      const record = { sourceId: SOURCE, locator: { kind: 'git' } };
      const main =
        (name: string, value: unknown): (() => Promise<unknown>) =>
        () => {
          events.push(name);
          return Promise.resolve(value);
        };
      const removed = {
        success: true,
        data: {
          removedProviders: [...BOTH],
          providerOutcomes: {
            claude: { removed: true },
            codex: { removed: true },
          },
        },
      };
      return createDesktopCatalogMutationHost(
        { listSources: () => Promise.resolve([record]) } as never,
        {
          route:
            'addMarketplace' in fallback
              ? fallback
              : { addMarketplace: handBack },
          removeRoute:
            'addMarketplace' in fallback
              ? fallback
              : { removeMarketplace: handBack },
          portal: {
            addRemoteControlMarketplace: main('main:add', {
              marketplace: { id: SOURCE },
            }),
          } as never,
          service: {
            codexPinnedRemoveRefusal: () => Promise.resolve(undefined),
            removeMarketplace: main('main:remove', removed),
          } as never,
          handlers: {
            refreshAfterSuccess: (_reason: string, run: () => unknown) => run(),
          } as never,
          runSerialized: (run) => run(),
          refreshInventory: () => undefined,
        },
      );
    }

    async function writeAll(host: Host, failClosed?: boolean): Promise<void> {
      await host.addGitSource(SOURCE, {
        idempotencyKey: 'upsert',
        ...(failClosed !== undefined && { failClosed }),
      });
      await host.deleteSource({
        sourceId: SOURCE,
        providers: BOTH,
        guard: () => 'proceed',
        ...(failClosed !== undefined && { failClosed }),
      });
    }

    it.each(KEY_REASONS)(
      'a fail-closed upsert and delete refuse a %s outage with nothing run in main',
      async (reason) => {
        const events: string[] = [];
        const host = await mutationHost(
          { daemonDeclined: false, outage: reason },
          events,
        );
        const refused = {
          payload: {
            kind: 'unavailable',
            details: { reason },
            retry: { kind: 'after_refresh', resource: 'core.catalog.source' },
          },
        };
        await expect(
          host.addGitSource(SOURCE, { idempotencyKey: 'k', failClosed: true }),
        ).rejects.toMatchObject(refused);
        await expect(
          host.deleteSource({
            sourceId: SOURCE,
            providers: BOTH,
            guard: () => 'proceed',
            failClosed: true,
          }),
        ).rejects.toMatchObject(refused);
        expect(events).toEqual([]);
        await writeAll(host);
        await writeAll(host, false);
        expect(events).toEqual(
          Array.from({ length: 2 }, () => ['main:add', 'main:remove']).flat(),
        );
      },
    );

    it('a fail-closed write still runs a daemon hand-back in main', async () => {
      for (const fallback of [
        { daemonDeclined: false },
        { daemonDeclined: true },
      ]) {
        const events: string[] = [];
        await writeAll(await mutationHost(fallback, events), true);
        expect(events).toEqual(['main:add', 'main:remove']);
      }
    });

    it.each(KEY_REASONS)(
      'over the real route, a %s session failure refuses before the writer',
      async (reason) => {
        const events: string[] = [];
        const host = await mutationHost(await routeIn(reason), events);
        const refused = {
          payload: { kind: 'unavailable', details: { reason } },
        };
        await expect(
          host.addGitSource(SOURCE, { idempotencyKey: 'k', failClosed: true }),
        ).rejects.toMatchObject(refused);
        await expect(
          host.deleteSource({
            sourceId: SOURCE,
            providers: BOTH,
            guard: () => 'proceed',
            failClosed: true,
          }),
        ).rejects.toMatchObject(refused);
        expect(events).toEqual([]);
        if (reason !== 'latched') {
          await expect(writeAll(host)).rejects.toMatchObject(refused);
          expect(events).toEqual([]);
          return;
        }
        await writeAll(host);
        expect(events).toEqual(['main:add', 'main:remove']);
      },
    );

    it('the default session keeps a symlinked data dir in main for every caller and refuses only another folder', async () => {
      const fs = await import('node:fs');
      const os = await import('node:os');
      const path = await import('node:path');
      const access = jest.requireMock<typeof DaemonAccess>(
        '../../canopy-runtime/electron-daemon-access',
      );
      const { getDataDir } = await import('../../lib/paths');
      const { createDaemonPluginWriteRoute } = jest.requireActual<
        typeof Writes
      >('../../lib/daemon-plugin-write-route');
      const dataDir = getDataDir();
      fs.mkdirSync(dataDir, { recursive: true });
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'can9913-data-root-'));
      const alias = path.join(tmp, 'alias');
      fs.symlinkSync(dataDir, alias, 'junction');
      const other = path.join(tmp, 'other');
      fs.mkdirSync(other);
      const filesContext = jest.spyOn(access, 'getElectronDaemonFilesContext');
      const connections = jest.spyOn(access, 'getElectronDaemonConnections');
      const sent = jest.fn(() => Promise.resolve({ success: true }));
      const routeAt = (
        root: string,
        up: boolean,
      ): Writes.DaemonPluginWriteRoute => {
        filesContext.mockResolvedValue({
          authorityId: 'local',
          canonicalDataRoot: root,
        });
        connections.mockReturnValue({
          get: (): Promise<unknown> =>
            up
              ? Promise.resolve({
                  client: {
                    signal: new AbortController().signal,
                    manifest: { has: () => true },
                    instruction: sent,
                  },
                })
              : Promise.reject(new Error('dropped')),
        } as never);
        return createDaemonPluginWriteRoute({
          platform: 'linux',
          reachable: () => true,
          onFallback: () => undefined,
          afterSend: () => Promise.resolve(),
          unreachableReason: (error) =>
            error instanceof Error && error.message === 'dropped'
              ? 'host_unavailable'
              : null,
        });
      };
      const fallbackAt = async (
        root: string,
        up: boolean,
      ): Promise<unknown[]> => {
        const seen: unknown[] = [];
        await routeAt(root, up).removeMarketplace({ id: SOURCE }, (f) => {
          seen.push(f);
          return Promise.resolve({ success: true });
        });
        return seen;
      };
      try {
        expect(await fallbackAt(alias, false)).toEqual([
          { daemonDeclined: false },
        ]);
        expect(await fallbackAt(alias, true)).toEqual([
          { daemonDeclined: false },
        ]);
        expect(sent).not.toHaveBeenCalled();
        await expect(fallbackAt(other, true)).rejects.toMatchObject({
          payload: {
            kind: 'unavailable',
            details: { reason: 'data_root_mismatch' },
            retry: { kind: 'never' },
          },
        });
        const remove = (host: Host): Promise<unknown> =>
          host.deleteSource({
            sourceId: SOURCE,
            providers: BOTH,
            guard: () => 'proceed',
            failClosed: true,
          });
        const events: string[] = [];
        await expect(
          remove(await mutationHost(routeAt(other, true), events)),
        ).rejects.toMatchObject({
          payload: {
            kind: 'unavailable',
            retry: { kind: 'never' },
            details: { reason: 'data_root_mismatch' },
          },
        });
        expect(events).toEqual([]);
        await remove(await mutationHost(routeAt(alias, false), events));
        expect(events).toEqual(['main:remove']);
        expect(sent).not.toHaveBeenCalled();
      } finally {
        filesContext.mockRestore();
        connections.mockRestore();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it("only main's own windows ask the catalog host to fail closed", async () => {
      const { mkdtempSync, rmSync } = await import('node:fs');
      const { tmpdir } = await import('node:os');
      const path = await import('node:path');
      const { OperationService } =
        await import('@canopy/core-runtime/node/operations');
      const { OperationLedger } =
        await import('@canopy/core-runtime/node/operations/ledger');
      const { createCoreCatalogAdapter } =
        await import('../../canopy-runtime/core-catalog-adapter');
      const dir = mkdtempSync(path.join(tmpdir(), 'can9913-plugin-writes-'));
      const flags: Record<string, unknown[]> = {
        upsert: [],
        delete: [],
        refresh: [],
      };
      let refreshed = (): void => undefined;
      const host = {
        listSources: (): Promise<never[]> => Promise.resolve([]),
        addGitSource: (
          _repo: string,
          options?: { failClosed?: boolean },
        ): Promise<object> => {
          flags.upsert.push(options?.failClosed);
          return Promise.resolve({ sourceId: SOURCE });
        },
        deleteSource: (request: { failClosed?: boolean }): Promise<object> => {
          flags.delete.push(request.failClosed);
          return Promise.resolve({ removedProviders: [], alreadyAbsent: true });
        },
        refreshSources: (plan: { failClosed?: boolean }): Promise<object> => {
          flags.refresh.push(plan.failClosed);
          refreshed();
          return Promise.resolve({ refreshed: [], failed: [] });
        },
      };
      const operations = new OperationService({
        openLedger: (): ReturnType<typeof OperationLedger.open> =>
          OperationLedger.open(path.join(dir, 'operations.sqlite')),
      });
      const adapter = createCoreCatalogAdapter({
        operations,
        host: host as never,
      });
      const callers = {
        window: {
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-web-contents:1',
          authorityId: 'local-desktop',
          interfaceKind: 'desktop',
          grants: [],
        },
        relay: {
          principalId: 'local-desktop-renderer:main',
          clientInstanceId: 'renderer-relay:main',
          authorityId: 'local-desktop',
          interfaceKind: 'desktop',
          grants: [],
        },
        remoteControl: {
          principalId: 'remote-device:controller',
          clientInstanceId: 'remote-bridge:7',
          authorityId: 'local-desktop',
          interfaceKind: 'desktop',
          grants: [],
        },
        agent: {
          principalId: 'local-desktop-user',
          clientInstanceId: 'agent-chat-send',
          authorityId: 'local-desktop',
          interfaceKind: 'mcp',
          grants: [],
        },
      };
      const instructions = adapter.instructions as Record<
        string,
        (params: unknown, context: unknown) => Promise<unknown>
      >;
      try {
        for (const [name, caller] of Object.entries(callers)) {
          const context = {
            requestId: name,
            caller,
            metadata: {},
            signal: new AbortController().signal,
          };
          const meta = (op: string): object => ({
            _meta: { idempotencyKey: `${name}:${op}` },
          });
          await instructions['core.catalog.source.upsert']?.(
            {
              sourceId: null,
              expectedRevision: null,
              locator: { kind: 'git', repository: SOURCE, ref: null },
              enabled: true,
              providers: [...BOTH],
              ...meta('upsert'),
            },
            context,
          );
          await instructions['core.catalog.source.delete']?.(
            {
              sourceId: SOURCE,
              providers: [...BOTH],
              expectedRevision: null,
              ...meta('delete'),
            },
            context,
          );
          const ran = new Promise<void>((resolve) => {
            refreshed = resolve;
          });
          const ack = (await instructions['core.catalog.source.refresh']?.(
            {
              sourceIds: 'all',
              mode: 'scan',
              providers: [...BOTH],
              ...meta('refresh'),
            },
            context,
          )) as { operationId: string };
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            ran,
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(
                () => reject(new Error(`${name}: refresh never ran`)),
                2_000,
              );
            }),
          ]).finally(() => clearTimeout(timer));
          await operations.waitForTerminal(ack.operationId);
        }
        const expected = [true, true, false, false];
        expect(flags).toEqual({
          upsert: expected,
          delete: expected,
          refresh: expected,
        });
        const { CanopyOperationError } =
          await import('@canopy/core-runtime/runtime/errors');
        host.addGitSource = (): Promise<never> =>
          Promise.reject(
            new CanopyOperationError({
              kind: 'unavailable',
              message: 'The background service is unavailable. Try again.',
              details: { reason: 'latched' },
              retry: { kind: 'after_refresh', resource: 'core.catalog.source' },
            }),
          );
        const upsert = (name: keyof typeof callers): Promise<unknown> =>
          Promise.resolve(
            instructions['core.catalog.source.upsert']?.(
              {
                sourceId: null,
                expectedRevision: null,
                locator: { kind: 'git', repository: SOURCE, ref: null },
                enabled: true,
                providers: [...BOTH],
                _meta: { idempotencyKey: `${name}:refused` },
              },
              {
                requestId: `${name}:refused`,
                caller: callers[name],
                metadata: {},
                signal: new AbortController().signal,
              },
            ),
          );
        await expect(upsert('window')).rejects.toMatchObject({
          payload: {
            kind: 'unavailable',
            retry: { kind: 'after_refresh' },
            details: { reason: 'latched' },
          },
        });
        await expect(upsert('remoteControl')).rejects.toMatchObject({
          payload: {
            message: 'The source could not be added.',
            retry: { kind: 'never' },
          },
        });
      } finally {
        operations.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("only main's own windows refuse core.catalog.plugin.install on a pre-send outage", async () => {
      const { CORE_CATALOG_SOURCE_INSTRUCTION_DEFINITIONS } =
        await import('@canopy/protocol/canopy-core');
      const { withDaemonCatalogPluginInstall } =
        await import('../../canopy-runtime/daemon-catalog-plugin-install-route');
      type Install = ReturnType<typeof withDaemonCatalogPluginInstall>;
      type Context = Parameters<Install>[1];
      const shape = (
        principalId: string,
        clientInstanceId: string,
      ): {
        principalId: string;
        clientInstanceId: string;
        authorityId: string;
        interfaceKind: string;
        grants: never[];
      } => ({
        principalId,
        clientInstanceId,
        authorityId: 'local-desktop',
        interfaceKind: 'desktop',
        grants: [],
      });
      const callers = {
        window: shape('local-desktop-user', 'electron-web-contents:1'),
        relay: shape('local-desktop-renderer:main', 'renderer-relay:main'),
        remoteControl: shape('remote-device:controller', 'remote-bridge:7'),
        agent: {
          ...shape('local-desktop-user', 'agent-chat-send'),
          interfaceKind: 'mcp',
        },
      };
      type Caller = keyof typeof callers;
      const contextOf = (name: Caller, key: string): Context =>
        ({
          requestId: key,
          caller: callers[name],
          metadata: {},
          signal: new AbortController().signal,
        }) as unknown as Context;

      const { isDaemonRoutableCaller } =
        await import('../../canopy-runtime/daemon-routable-caller');
      const failClosed = (context: Context): boolean =>
        isDaemonRoutableCaller(context.caller);
      expect(
        (Object.keys(callers) as Caller[]).map((name) =>
          failClosed(contextOf(name, name)),
        ),
      ).toEqual([true, true, false, false]);

      const { mkdtempSync, rmSync } = await import('node:fs');
      const { tmpdir } = await import('node:os');
      const path = await import('node:path');
      const { OperationService } =
        await import('@canopy/core-runtime/node/operations');
      const { OperationLedger } =
        await import('@canopy/core-runtime/node/operations/ledger');
      const { CatalogMutationRuns, createCoreCatalogHandlers } =
        await import('@canopy/core-runtime/node/catalog');
      const { catalogPluginInstallAlias } =
        await import('../../canopy-runtime/daemon-catalog-plugin-install-route');
      const dir = mkdtempSync(path.join(tmpdir(), 'can9913-plugin-install-'));
      const operations = new OperationService({
        openLedger: (): ReturnType<typeof OperationLedger.open> =>
          OperationLedger.open(path.join(dir, 'operations.sqlite')),
      });
      try {
        const calls = { find: 0, install: 0, send: 0 };
        let missNext = 0;
        const host = {
          findPlugin: (entryId: string): Promise<object | null> => {
            calls.find += 1;
            if (missNext > 0) {
              missNext -= 1;
              return Promise.resolve(null);
            }
            return Promise.resolve({
              entryId,
              marketplaceId: 'market',
              pluginName: 'demo',
              install: 'managed' as const,
            });
          },
          installPlugin: (): Promise<object> => {
            calls.install += 1;
            return Promise.resolve({ installed: ['claude'] });
          },
        } as never;
        const runs = new CatalogMutationRuns({ operations });
        const normal = createCoreCatalogHandlers({ host, runs, failClosed })
          .instructions['core.catalog.plugin.install'];
        const alias = catalogPluginInstallAlias(normal, {
          host,
          runs,
          failClosed,
          route: {
            catalogInstall: (async (
              _input: unknown,
              inProcess: (
                fallback?: Writes.InProcessFallback,
              ) => Promise<unknown>,
            ) => {
              calls.send += 1;
              return {
                routed: false,
                result: await inProcess({
                  daemonDeclined: false,
                  outage: 'latched',
                }),
              };
            }) as unknown as Writes.DaemonPluginWriteRoute['catalogInstall'],
          },
        });
        const request = (key: string): never =>
          ({
            entryId: 'plugin:market/demo',
            providers: ['claude'],
            _meta: { idempotencyKey: key },
          }) as never;
        const run = (name: Caller, key: string): Promise<unknown> =>
          Promise.resolve(alias(request(key), contextOf(name, key)));

        missNext = 1;
        await expect(run('window', 'window:miss')).rejects.toMatchObject({
          payload: { code: 'core.catalog.pluginNotFound' },
        });
        expect(calls).toEqual({ find: 1, install: 0, send: 0 });

        await expect(run('window', 'window:found')).rejects.toMatchObject({
          payload: { kind: 'unavailable', details: { reason: 'latched' } },
        });
        expect(calls).toEqual({ find: 2, install: 0, send: 1 });
        await expect(
          run('remoteControl', 'remoteControl:found'),
        ).resolves.toMatchObject({ installedProviders: ['claude'] });
        expect(calls).toEqual({ find: 4, install: 1, send: 2 });

        const recorded = await Promise.resolve(
          normal(request('window:recorded'), contextOf('window', 'recorded')),
        );
        expect(calls).toEqual({ find: 5, install: 2, send: 2 });
        missNext = 1;
        await expect(run('window', 'window:recorded')).resolves.toEqual(
          recorded,
        );
        expect(calls).toEqual({ find: 6, install: 2, send: 2 });
      } finally {
        operations.close();
        rmSync(dir, { recursive: true, force: true });
      }

      const ran: string[] = [];
      const missed: string[] = [];
      let sends = 0;
      const install = (
        fallback: Writes.InProcessFallback,
        hold?: Promise<void>,
        find: Parameters<
          typeof withDaemonCatalogPluginInstall
        >[1]['find'] = () =>
          Promise.resolve({
            marketplaceId: 'market',
            pluginName: 'demo',
          } as never),
      ): Install =>
        withDaemonCatalogPluginInstall(
          ((params: { _meta: { idempotencyKey: string } }) => {
            ran.push(params._meta.idempotencyKey);
            return Promise.resolve({ installed: true });
          }) as unknown as Parameters<typeof withDaemonCatalogPluginInstall>[0],
          {
            find,
            failClosed,
            missed: (params: { _meta: { idempotencyKey: string } }) => {
              missed.push(params._meta.idempotencyKey);
              return Promise.reject(new Error('not found'));
            },
            route: {
              catalogInstall: (async (
                _input: unknown,
                inProcess: (
                  fallback?: Writes.InProcessFallback,
                ) => Promise<unknown>,
              ) => {
                sends += 1;
                await hold;
                return { routed: false, result: await inProcess(fallback) };
              }) as unknown as Writes.DaemonPluginWriteRoute['catalogInstall'],
            },
          },
        );
      const call = (
        handler: Install,
        name: Caller,
        key: string,
      ): Promise<unknown> =>
        Promise.resolve(
          handler(
            {
              entryId: 'plugin:market/demo',
              providers: ['claude'],
              _meta: { idempotencyKey: key },
            } as never,
            contextOf(name, key),
          ),
        );
      const errorSchema =
        CORE_CATALOG_SOURCE_INSTRUCTION_DEFINITIONS[
          'core.catalog.plugin.install'
        ].error;
      const refusal = async (
        promise: Promise<unknown>,
        outage: string,
        retry: string,
      ): Promise<void> => {
        const error: unknown = await promise.then(
          () => undefined,
          (thrown: unknown) => thrown,
        );
        const payload = (error as { payload?: unknown } | undefined)?.payload;
        expect(payload).toMatchObject({
          kind: 'unavailable',
          details: { reason: outage },
          retry: { kind: retry },
        });
        expect(errorSchema.safeParse(payload).success).toBe(true);
      };

      for (const outage of ['latched', 'host_unavailable', 'lease_lapsed']) {
        const handler = install({ daemonDeclined: false, outage });
        for (const name of ['window', 'relay'] as const) {
          await refusal(
            call(handler, name, `${name}:${outage}`),
            outage,
            'after_refresh',
          );
        }
        for (const name of ['remoteControl', 'agent'] as const) {
          await expect(
            call(handler, name, `${name}:${outage}`),
          ).resolves.toEqual({ installed: true });
        }
      }
      for (const name of ['window', 'relay'] as const) {
        await refusal(
          call(
            install({ daemonDeclined: false, outage: 'data_root_mismatch' }),
            name,
            `${name}:root`,
          ),
          'data_root_mismatch',
          'never',
        );
      }
      for (const fallback of [
        { daemonDeclined: true },
        { daemonDeclined: false },
      ]) {
        await expect(
          call(
            install(fallback),
            'window',
            `window:${fallback.daemonDeclined}`,
          ),
        ).resolves.toEqual({ installed: true });
      }
      for (const find of [
        (): Promise<null> => Promise.resolve(null),
        (): Promise<never> => Promise.reject(new Error('cache unreadable')),
      ]) {
        sends = 0;
        for (const name of ['window', 'relay'] as const) {
          await expect(
            call(
              install({ daemonDeclined: true }, undefined, find),
              name,
              `${name}:miss`,
            ),
          ).rejects.toThrow('not found');
        }
        await expect(
          call(
            install({ daemonDeclined: true }, undefined, find),
            'remoteControl',
            'remoteControl:miss',
          ),
        ).resolves.toEqual({ installed: true });
        expect(sends).toBe(0);
      }
      expect(missed).toEqual([
        'window:miss',
        'relay:miss',
        'window:miss',
        'relay:miss',
      ]);
      expect(ran).toEqual([
        'remoteControl:latched',
        'agent:latched',
        'remoteControl:host_unavailable',
        'agent:host_unavailable',
        'remoteControl:lease_lapsed',
        'agent:lease_lapsed',
        'window:true',
        'window:false',
        'remoteControl:miss',
        'remoteControl:miss',
      ]);

      const realRoute = async (
        state: Parameters<typeof routeIn>[0],
      ): Promise<Install> =>
        withDaemonCatalogPluginInstall(
          ((params: { _meta: { idempotencyKey: string } }) => {
            ran.push(params._meta.idempotencyKey);
            return Promise.resolve({ installed: true });
          }) as unknown as Parameters<typeof withDaemonCatalogPluginInstall>[0],
          {
            find: () =>
              Promise.resolve({
                marketplaceId: 'market',
                pluginName: 'demo',
              } as never),
            failClosed,
            route: await routeIn(state),
          },
        );
      ran.length = 0;
      await expect(
        call(await realRoute('latched'), 'window', 'window:real-latched'),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          details: { reason: 'latched' },
          retry: { kind: 'after_refresh', resource: 'core.catalog.source' },
        },
      });
      await expect(
        call(
          await realRoute('hostUnattached'),
          'window',
          'window:real-unattached',
        ),
      ).resolves.toEqual({ installed: true });
      expect(ran).toEqual(['window:real-unattached']);

      for (const order of [
        ['window', 'remoteControl'],
        ['remoteControl', 'window'],
      ] as const) {
        ran.length = 0;
        sends = 0;
        let release = (): void => undefined;
        const hold = new Promise<void>((resolve) => {
          release = resolve;
        });
        const handler = install(
          { daemonDeclined: false, outage: 'latched' },
          hold,
        );
        const pending = Object.fromEntries(
          order.map((name) => [name, call(handler, name, `${name}:overlap`)]),
        ) as Record<(typeof order)[number], Promise<unknown>>;
        const secondWindow = call(handler, 'window', 'window:overlap-2');
        const answers = Promise.all([
          refusal(pending.window, 'latched', 'after_refresh'),
          refusal(secondWindow, 'latched', 'after_refresh'),
          expect(pending.remoteControl).resolves.toEqual({ installed: true }),
        ]);
        await new Promise((resolve) => setImmediate(resolve));
        release();
        await answers;
        expect(ran).toEqual(['remoteControl:overlap']);
        expect(sends).toBe(2);
      }
    });
  });

  describe('CAN-9913: a desktop skill is added to the cloud from main', () => {
    it("checks the skill against core-daemon's catalog, then publishes it", async () => {
      const { mkdtempSync, rmSync } = await import('node:fs');
      const { tmpdir } = await import('node:os');
      const path = await import('node:path');
      const { CatalogSnapshotGetResultSchema } =
        await import('@canopy/protocol/canopy-core');
      const { OperationService } =
        await import('@canopy/core-runtime/node/operations');
      const { OperationLedger } =
        await import('@canopy/core-runtime/node/operations/ledger');
      const { getDataDir } = await import('../../lib/paths');
      const access = jest.requireMock<typeof DaemonAccess>(
        '../../canopy-runtime/electron-daemon-access',
      );
      const health =
        await import('../../canopy-runtime/electron-daemon-health');
      const owner = await import('../../pipelines/daemon-pipeline-owner');
      const skillPublish = await import('../../skills/publish-skill-to-cloud');
      const { createCoreCatalogAdapter } =
        await import('../../canopy-runtime/core-catalog-adapter');

      const at = '2026-12-25T00:00:00.000Z';
      const entryId = 'skill:custom/release-notes';
      const snapshot = CatalogSnapshotGetResultSchema.parse({
        revision: 1,
        generatedAt: at,
        entries: [
          {
            entryId,
            kind: 'skill',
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
      });
      const query = jest.fn((operation: string) =>
        operation === 'core.catalog.snapshot.get'
          ? Promise.resolve(snapshot)
          : Promise.reject(new Error(`Unexpected query: ${operation}`)),
      );
      const publication = {
        publicationId: 'cloud-skill',
        remoteEntryId: 'skill:cloud-custom/cloud-skill',
        revision: 'content-hash',
      };
      const dir = mkdtempSync(path.join(tmpdir(), 'can9913-skill-publish-'));
      const operations = new OperationService({
        openLedger: (): ReturnType<typeof OperationLedger.open> =>
          OperationLedger.open(path.join(dir, 'operations.sqlite')),
      });
      const filesContext = jest
        .spyOn(access, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: 'local',
          canonicalDataRoot: getDataDir(),
        });
      const connections = jest
        .spyOn(access, 'getElectronDaemonConnections')
        .mockReturnValue({
          get: () =>
            Promise.resolve({
              client: { signal: new AbortController().signal, query },
            }),
        } as never);
      const reachable = jest
        .spyOn(health, 'getElectronDaemonHealth')
        .mockReturnValue({
          isLatched: () => false,
          setConsumerEnabled: () => undefined,
          noteFallback: () => undefined,
        } as never);
      const settlement = jest
        .spyOn(owner, 'ensureDaemonPipelineOwnerSettlement')
        .mockResolvedValue(undefined);
      const publishSkill = jest
        .spyOn(skillPublish, 'publishSkillToCloud')
        .mockResolvedValue(publication);
      try {
        const instructions = createCoreCatalogAdapter({ operations })
          .instructions as Record<
          string,
          (params: unknown, context: unknown) => Promise<unknown>
        >;
        const pkg = {
          analysisId: 'analysis-1',
          selectedOptionalResourceIds: [],
          keepInStep: false,
        };
        const publish = (
          key: string,
          expectedRevision: number,
        ): Promise<unknown> =>
          Promise.resolve(
            instructions['core.catalog.entry.publish']?.(
              {
                entryId,
                kind: 'skill',
                expectedRevision,
                visibility: 'private',
                teamId: null,
                organizationId: null,
                package: pkg,
                expectedAccountId: 'account-1',
                _meta: { idempotencyKey: key },
              },
              {
                requestId: key,
                caller: {
                  principalId: 'local-desktop-user',
                  clientInstanceId: 'electron-web-contents:1',
                  authorityId: 'local-desktop',
                  interfaceKind: 'desktop',
                  grants: [],
                },
                metadata: {},
                signal: new AbortController().signal,
              },
            ),
          );

        await expect(publish('add', 3)).resolves.toEqual(publication);
        expect(query).toHaveBeenCalledTimes(1);
        expect(publishSkill.mock.calls).toEqual([
          [entryId, pkg, undefined, { expectedAccountId: 'account-1' }],
        ]);

        await expect(publish('stale', 2)).rejects.toMatchObject({
          payload: { code: 'core.catalog.revisionConflict' },
        });
        expect(publishSkill).toHaveBeenCalledTimes(1);
      } finally {
        operations.close();
        for (const spy of [
          filesContext,
          connections,
          reachable,
          settlement,
          publishSkill,
        ])
          spy.mockRestore();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
}
