import { pluginMutationPeer } from './plugin-mutation-peer';
import { createHash } from 'node:crypto';
import type { PluginListResponse } from '@canopy/execution-engine/node/codex-runtime/generated/v2/PluginListResponse';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { PluginMutationQueue } from '../../../../../core-daemon/src/plugin-mutation';
import type { PluginMutationRequest } from '@canopy/protocol/canopy-core';
import { createItemHarnessInstallStore } from '@canopy/core-runtime/node/catalog/plugin-harness-install';
import {
  createDaemonPluginHarnessInstallHost,
  type DaemonPluginHarnessInstallHostOptions,
} from '../../../../../core-daemon/src/plugin-harness-install-host';
import {
  CORE_CATALOG_PLUGIN_WRITE_CODES,
  CatalogPluginHarnessRecordsUpdateParamsSchema,
} from '@canopy/protocol/canopy-core';
import { harnessInstallItemKey } from '@canopy/protocol/plugins';
import { normalizePendingInstalledItemUninstalls } from '@canopy/desktop-shared/node/preferences/record-normalizers';
import { DEFAULT_PREFERENCES } from '@canopy/desktop-shared/node/preferences/defaults';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { createInstalledItemStatusService } from '../../installed-items/installed-item-status-service';
import { installedItemSelectionRules } from '../../installed-items/installed-item-selection-rules';
import type * as PluginMutationRoute from '../../lib/daemon-plugin-mutation-route';
import type * as Mutations from '../plugin-mutation-queue';
import type * as PluginService from '../plugin-service';
import type * as Writes from '../../lib/daemon-plugin-write-route';
import type * as CacheRoute from '../../lib/daemon-catalog-cache-route';
import type * as DaemonHealth from '../../canopy-runtime/electron-daemon-health';
import type * as CatalogStore from '../plugin-catalog-store';
import type * as Handlers from '../plugin-handlers';
import type * as HarnessRuntime from '../harness-install-runtime';
import type * as TimersPromises from 'node:timers/promises';
import type * as Outage from '../plugin-write-outage';
import type * as Errors from '@canopy/core-runtime/runtime/errors';
import type * as Classification from '@canopy/protocol/app-errors/classification';
import type * as Rejection from '../../ipc/app-error-rejection';
import type * as AddSession from '../../../renderer/src/client/marketplace-source-add-session';
import { PLUGINS_CHANNELS } from '@canopy/desktop-shared/constants/plugin-channels';

type Handler = (event: unknown, ...args: unknown[]) => unknown;
type Mode =
  | 'latched'
  | 'host_unavailable'
  | 'lease_lapsed'
  | 'hostDeclined'
  | 'hostUnattached'
  | 'unadvertised'
  | 'served'
  // Served, but a record removal is refused by the daemon's disk.
  | 'diskRefuses';

const WINDOW = { sender: { id: 7 } };
const BRIDGE = { sender: { id: 8 } };
const MAIN_RAN = 'ran in main';
const target = { marketplaceId: 'market', pluginName: 'demo' };
const SHARE_REF = {
  type: 'plugin' as const,
  plugin_name: 'demo',
  marketplace: { type: 'github' as const, repo: 'acme/market' },
};

const emptyModule = (): Record<string, never> => ({});

function forgetDoMock(path: string): void {
  jest.doMock(path, emptyModule);
  jest.dontMock(path);
}

function checkedListing(path: string): { listing: PluginListResponse } {
  return {
    listing: {
      marketplaceLoadErrors: [],
      featuredPluginIds: [],
      marketplaces: [
        {
          name: 'local',
          path,
          interface: null,
          plugins: [
            {
              id: 'linear@local',
              name: 'linear',
              installed: false,
              enabled: false,
              remotePluginId: null,
              version: '1',
              localVersion: null,
              shareContext: null,
              source: { type: 'local', path },
              installedAt: null,
              installPolicy: 'AVAILABLE',
              installPolicySource: null,
              mustShowInstallationInterstitial: null,
              authPolicy: 'ON_USE',
              availability: 'AVAILABLE',
              disabledReason: null,
              eligiblePlanTypes: null,
              interface: null,
              keywords: [],
            },
          ],
        },
      ],
    },
  };
}

/**
 * CAN-9913 evict10 R2 + evict13: registered by the watcher authorization golden
 * without a new Jest slot. Drives main's plugins IPC writes for
 * installExternal, installBuiltIn, codexCompat.* and marketplace
 * add/remove/update/refresh over the real plugin write route.
 */
export function registerPluginIpcWriteOutageSuite(): void {
  it('uses the admitted Codex writer on Windows and never replays a lost reply in main', async () => {
    await jest.isolateModulesAsync(async () => {
      const { withPluginMutationTicket, DAEMON_PLUGIN_MUTATION_PLATFORMS } =
        jest.requireActual<typeof PluginMutationRoute>(
          '../../lib/daemon-plugin-mutation-route',
        );
      expect(DAEMON_PLUGIN_MUTATION_PLATFORMS.win32).toBe(true);
      const local = jest.fn(() => {
        throw new Error('second writer');
      });
      jest.doMock('../../codex/runtime-service', () => ({
        getCodexRuntimeService: local,
      }));
      try {
        const { installCodexPlugin, uninstallCodexPlugin } =
          await import('../codex-marketplace-service');
        const calls: PluginMutationRequest[] = [];
        await withPluginMutationTicket(
          (params) => {
            calls.push(params);
            if (params.action !== 'codex')
              return Promise.resolve({
                held: params.action !== 'release',
                codexHost: true,
              });
            if (params.command.kind === 'uninstall')
              return Promise.reject(new Error('lost reply'));
            return Promise.resolve({
              held: true,
              outcome: { kind: 'answered' },
            });
          },
          async () => {
            const install = (): ReturnType<typeof installCodexPlugin> =>
              installCodexPlugin(
                {
                  marketplacePath: '/private/plugins/marketplace.json',
                  pluginName: 'linear',
                  remoteMarketplaceName: null,
                },
                checkedListing('/private/plugins/marketplace.json'),
              );
            await expect(install()).resolves.toMatchObject({
              kind: 'answered',
            });
            await expect(uninstallCodexPlugin('linear@local')).rejects.toThrow(
              'lost reply',
            );
            await expect(
              uninstallCodexPlugin('linear@local', () =>
                Promise.reject(new Error('stale')),
              ),
            ).rejects.toThrow('stale');
          },
        );
        expect(local).not.toHaveBeenCalled();
        expect(
          calls.map((p) => (p.action === 'codex' ? p.command.kind : p.action)),
        ).toEqual(['acquire', 'install', 'uninstall', 'release']);
        expect(new Set(calls.map((p) => p.ticket)).size).toBe(1);
        expect(JSON.stringify(calls)).not.toContain('/private/');
      } finally {
        jest.dontMock('../../codex/runtime-service');
      }
    });
  });
  it.each(['win32 drive spelling', 'symlinked root'])(
    'hashes the manifest actually listed by Codex for a %s',
    async (kind) => {
      const root = await mkdtemp(join(tmpdir(), 'codex-listed-'));
      try {
        const windows = kind === 'win32 drive spelling';
        const real = join(root, 'real');
        const alias = join(root, 'alias');
        if (!windows) {
          await mkdir(real);
          await symlink(real, alias, 'junction');
        }
        const listed = windows
          ? 'c:\\Catalog\\marketplace.json'
          : join(alias, '.agents', 'plugins', 'api_marketplace.json');
        const wanted = windows
          ? 'C:/Catalog/marketplace.json'
          : join(real, '.agents', 'plugins', 'marketplace.json');
        await jest.isolateModulesAsync(async () => {
          const { withPluginMutationTicket } = jest.requireActual<
            typeof PluginMutationRoute
          >('../../lib/daemon-plugin-mutation-route');
          const { installCodexPlugin } =
            await import('../codex-marketplace-service');
          const commands: PluginMutationRequest[] = [];
          await expect(
            withPluginMutationTicket(
              (params) => {
                if (params.action === 'codex') commands.push(params);
                return Promise.resolve({
                  held: params.action !== 'release',
                  codexHost: true,
                  outcome: { kind: 'answered' },
                });
              },
              () =>
                installCodexPlugin(
                  { marketplacePath: wanted, pluginName: 'linear' },
                  checkedListing(listed),
                ),
            ),
          ).resolves.toMatchObject({ kind: 'answered' });
          expect(commands).toMatchObject([
            {
              command: {
                kind: 'install',
                marketplace: createHash('sha256')
                  .update(JSON.stringify(listed))
                  .digest('hex'),
              },
            },
          ]);
          expect(JSON.stringify(commands)).not.toContain('marketplace.json');
        });
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
  it('returns unknown promptly but keeps the ticket and main guard until settle replies', async () => {
    await jest.isolateModulesAsync(async () => {
      const { withPluginMutationTicket } = jest.requireActual<
        typeof PluginMutationRoute
      >('../../lib/daemon-plugin-mutation-route');
      const notified = jest.fn();
      jest.doMock('../../installed-items/installed-item-events', () => ({
        notifyInstalledItemsChanged: notified,
      }));
      jest.doMock('../plugin-catalog-store', () => ({
        notePluginCatalogEffects: jest.fn(),
      }));
      const settle = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      try {
        const { installCodexPlugin, codexPluginInstallConflict } =
          await import('../codex-marketplace-service');
        const calls: string[] = [];
        const manifest = join(tmpdir(), 'marketplace.json');
        const result = await withPluginMutationTicket(
          async (params) => {
            if (params.action !== 'codex') {
              calls.push(params.action);
              if (params.action === 'release') released.resolve();
              return { held: params.action !== 'release', codexHost: true };
            }
            calls.push(params.command.kind);
            if (params.command.kind === 'settle') {
              await settle.promise;
              return { held: true, outcome: { kind: 'answered' } };
            }
            return { held: true, outcome: { kind: 'unknown', pending: true } };
          },
          () =>
            installCodexPlugin(
              { marketplacePath: manifest, pluginName: 'linear' },
              checkedListing(manifest),
            ),
        );
        expect(result).toMatchObject({ kind: 'unknown' });
        expect(calls).toEqual(['acquire', 'install', 'settle']);
        expect(codexPluginInstallConflict('LINEAR')).not.toBeNull();
        expect(notified).not.toHaveBeenCalled();
        settle.resolve();
        await released.promise;
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(calls.at(-1)).toBe('release');
        expect(codexPluginInstallConflict('linear')).toBeNull();
        expect(notified).toHaveBeenCalledTimes(1);
      } finally {
        settle.resolve();
        jest.dontMock('../plugin-catalog-store');
        jest.dontMock('../../installed-items/installed-item-events');
      }
    });
  });
  describe('CAN-9913 evict10/evict13: plugins IPC writes fail closed for this computer’s windows', () => {
    const handlers = new Map<string, Handler>();
    let main: typeof Handlers;
    let outage: typeof Outage;
    let catalogStore: typeof CatalogStore;
    let classification: typeof Classification;
    let rejection: typeof Rejection;
    let operationErrors: typeof Errors;
    let mutations: typeof Mutations;
    let harnessRuntime: typeof HarnessRuntime;
    const state = {
      mode: 'latched' as Mode,
      ran: [] as string[],
      sent: 0,
      syncs: 0,
      resyncs: 0,
      prunes: 0,
      inventoryRefreshes: 0,
      shareRecordError: null as Error | null,
      hold: 'none' as string,
      params: [] as unknown[],
      operations: [] as string[],
      duringFlush: null as (() => Promise<void>) | null,
      duringProbe: null as (() => Promise<unknown>) | null,
      // The daemon's settled record-write answers, by idempotency key.
      receipts: new Map<string, unknown>(),
      journal: [] as unknown[],
      duringAdd: null as (() => Promise<void>) | null,
      installed: false,
      update: null as ((params: unknown) => Promise<unknown>) | null,
      repair: null as (() => Promise<void>) | null,
    };
    const modules = [
      '../../ipc/register',
      '../../remote-control/host/bridge-window',
      '../../lib/daemon-plugin-write-route',
      '../plugin-service',
      '../../lib/preferences-store',
      '../../canopy-runtime/electron-daemon-health',
      '../harness-install-runtime',
      '../invocable-inventory-service',
      '../../lib/confirm-set-up-harnesses',
      '../../installed-items/installed-item-events',
      '../../lib/daemon-plugin-mutation-route',
    ];

    beforeAll(() => {
      jest.isolateModules(() => {
        // The route's own error class, from this registry, so its instanceof
        // checks see the daemon's typed refusals.
        const { CanopyOperationError, DAEMON_LEASE_REQUIRED_MESSAGE } =
          jest.requireActual<typeof Errors>(
            '@canopy/core-runtime/runtime/errors',
          );
        const { markUnreachable } = jest.requireActual<{
          markUnreachable: (error: unknown, reason: string) => Error;
        }>('../../canopy-runtime/electron-daemon-connection');
        jest.doMock(modules[1], () => ({
          ...jest.requireActual<object>(modules[1]),
          isRemoteBridgeSender: (sender: { id: number }): boolean =>
            sender.id === BRIDGE.sender.id,
          resolveRemoteBridgeSender: (sender: { id: number }): string | null =>
            sender.id === BRIDGE.sender.id ? 'phone-1' : null,
          listGoneRemoteBridgeIds: (): number[] => [],
        }));
        // Only the hold is overridden: whether a restart is needed to reconnect.
        jest.doMock(modules[5], () => {
          const actual = jest.requireActual<typeof DaemonHealth>(modules[5]);
          const realHealth = actual.getElectronDaemonHealth();
          return {
            ...actual,
            getElectronDaemonHealth: (): object => ({
              ...realHealth,
              getHold: (): string => state.hold,
            }),
          };
        });
        const writes = jest.requireActual<typeof Writes>(
          '../../lib/daemon-plugin-write-route',
        );
        const route = writes.createDaemonPluginWriteRoute({
          platform: 'win32',
          reachable: () => state.mode !== 'latched',
          onFallback: () => undefined,
          afterSend: () => Promise.resolve(),
          unreachableReason: (error) =>
            error instanceof Error && error.message === 'host down'
              ? 'host_unavailable'
              : null,
          session: () =>
            state.mode === 'host_unavailable'
              ? Promise.reject(
                  markUnreachable(new Error('host down'), 'host_unavailable'),
                )
              : Promise.resolve({
                  signal: new AbortController().signal,
                  manifest: {
                    has: (): boolean => state.mode !== 'unadvertised',
                    schemaRevisions: new Map([
                      // Revision 3 serves callerless imports too.
                      ['core.catalog.plugin.installExternal', 3],
                      // CAN-9911 A2: the add takes `fromShare`.
                      ['core.catalog.pluginMarketplace.add', 3],
                      // The harness writes carry `origin` from revision 2.
                      ['core.catalog.plugin.installForHarnesses', 2],
                      ['core.catalog.plugin.retryHarnessInstall', 2],
                    ]),
                  },
                  instruction: async (
                    operation: string,
                    params: unknown,
                  ): Promise<unknown> => {
                    state.sent += 1;
                    state.operations.push(operation);
                    state.params.push(params);
                    if (
                      operation ===
                        'core.catalog.plugin.harnessRecords.update' &&
                      state.update
                    )
                      return state.update(params);
                    const harnessWrite =
                      operation === 'core.catalog.plugin.installForHarnesses' ||
                      operation === 'core.catalog.plugin.retryHarnessInstall';
                    if (state.duringFlush) {
                      const duringFlush = state.duringFlush;
                      state.duringFlush = null;
                      return duringFlush().then(() => ({ removed: true }));
                    }
                    // A settled record write replays its answer for its key.
                    const receiptKey =
                      operation === 'core.catalog.plugin.harnessRecords.update'
                        ? (params as { _meta?: { idempotencyKey?: string } })
                            ._meta?.idempotencyKey
                        : undefined;
                    if (
                      receiptKey !== undefined &&
                      state.receipts.has(receiptKey)
                    )
                      return Promise.resolve(state.receipts.get(receiptKey));
                    if (
                      state.mode === 'diskRefuses' &&
                      receiptKey !== undefined
                    ) {
                      const refused = { removed: false };
                      state.receipts.set(receiptKey, refused);
                      return Promise.resolve(refused);
                    }
                    if (state.mode === 'served' && harnessWrite) {
                      if (state.duringAdd) await state.duringAdd();
                      state.installed = true;
                    }
                    // The daemon answers the harness writes.
                    if (state.mode === 'served')
                      return Promise.resolve(
                        harnessWrite
                          ? {
                              record: {
                                version: 1,
                                harnesses: {
                                  claude: {
                                    status: 'installed',
                                    via: 'native',
                                    updatedAt: '2026-12-17T00:00:00.000Z',
                                  },
                                },
                                createdAt: '2026-12-17T00:00:00.000Z',
                                updatedAt: '2026-12-17T00:00:00.000Z',
                              },
                            }
                          : { removed: true },
                      );
                    return Promise.reject(
                      state.mode === 'lease_lapsed'
                        ? new CanopyOperationError({
                            kind: 'not_found',
                            message: DAEMON_LEASE_REQUIRED_MESSAGE,
                            retry: { kind: 'never' },
                          })
                        : new CanopyOperationError({
                            kind: 'capability_unavailable',
                            code:
                              state.mode === 'hostUnattached'
                                ? CORE_CATALOG_PLUGIN_WRITE_CODES.hostUnattached
                                : CORE_CATALOG_PLUGIN_WRITE_CODES.hostDeclined,
                            message: 'Declined',
                            retry: { kind: 'never' },
                          }),
                    );
                  },
                } as unknown as Writes.DaemonPluginWriteClient),
        });
        const ranInMain = (name: string) => (): Promise<object> => {
          state.ran.push(name);
          return Promise.resolve({ success: false, error: MAIN_RAN });
        };
        jest.doMock(modules[0], () => ({
          registerIpcHandler: (channel: string, handler: Handler): void => {
            handlers.set(channel, handler);
          },
        }));
        jest.doMock(modules[2], () => ({
          ...writes,
          daemonPluginWriteRoute: route,
        }));
        jest.doMock(modules[3], () => ({
          ...jest.requireActual<object>(modules[3]),
          installPlugin: ranInMain('installExternal'),
          installBuiltInPlugin: ranInMain('installBuiltIn'),
          selectedOfficialCodexListing: (): null => null,
          prepareCodexCompatibilityPlugin: ranInMain('codexCompat.prepare'),
          setCodexCompatDisabled: ranInMain('codexCompat.setDisabled'),
          addMarketplace: ranInMain('addMarketplace'),
          removeMarketplace: ranInMain('removeMarketplace'),
          updateMarketplace: ranInMain('updateMarketplace'),
          refreshMarketplaces: ranInMain('refreshMarketplaces'),
          codexPinnedRemoveRefusal: (): Promise<undefined> =>
            Promise.resolve(undefined),
          codexPinnedMarketplaceNames: (): Promise<ReadonlySet<string>> =>
            Promise.resolve(new Set()),
          scheduleSelectionRefsPruneForMarketplace: (): void => {
            state.prunes += 1;
          },
          recordSharedPluginRefs: (): Promise<void> => {
            if (state.shareRecordError)
              return Promise.reject(state.shareRecordError);
            state.ran.push('recordShare');
            return Promise.resolve();
          },
          // A bridge's in-process install reads main's cached source first;
          // with none cached it refuses there, before installing.
          loadMarketplacesForPresentation: (): Promise<object> => {
            state.ran.push('installExternal:source');
            return Promise.resolve({
              success: true,
              data: { marketplaces: [] },
            });
          },
        }));
        // Main's real store opens a daemon session as it loads; the handlers
        // read the uninstall journal and sync after a codexCompat save.
        jest.doMock(modules[4], () => ({
          readPreferencesFileDetailed: (): Promise<object> =>
            Promise.resolve({
              authority: 'ok',
              preferences: { pendingInstalledItemUninstalls: state.journal },
            }),
          syncPreferencesFromAuthority: (): Promise<void> => {
            state.syncs += 1;
            return Promise.resolve();
          },
        }));
        jest.doMock(modules[6], () => ({
          ...jest.requireActual<object>(modules[6]),
          restoreForRetry: (
            ...args: Parameters<typeof HarnessRuntime.restoreForRetry>
          ): Promise<void> =>
            state.repair
              ? state.repair()
              : harnessRuntime.restoreForRetry(...args),
          resyncHarnessInstallsAfterUpdate: (): Promise<void> => {
            state.resyncs += 1;
            return Promise.resolve();
          },
        }));
        jest.doMock(modules[7], () => ({
          ...jest.requireActual<object>(modules[7]),
          refreshInvocableInventoryAfterMutation: (): void => {
            state.inventoryRefreshes += 1;
          },
        }));
        // Main's own set-up checks answer at once: nothing is set up.
        jest.doMock(modules[8], () => ({
          confirmSetUpHarnesses: async (): Promise<object> => {
            await state.duringProbe?.();
            return { confirmed: [], pending: [] };
          },
        }));
        // A served Add tells every window that installed items changed.
        jest.doMock(modules[9], () => ({
          notifyInstalledItemsChanged: (): void => undefined,
        }));
        jest.doMock(modules[10], pluginMutationPeer);
        mutations = jest.requireActual<typeof Mutations>(
          '../plugin-mutation-queue',
        );
        main = jest.requireActual<typeof Handlers>('../plugin-handlers');
        harnessRuntime = jest.requireActual<typeof HarnessRuntime>(
          '../harness-install-runtime',
        );
        outage = jest.requireActual<typeof Outage>('../plugin-write-outage');
        catalogStore = jest.requireActual<typeof CatalogStore>(
          '../plugin-catalog-store',
        );
        classification = jest.requireActual<typeof Classification>(
          '@canopy/protocol/app-errors/classification',
        );
        rejection = jest.requireActual<typeof Rejection>(
          '../../ipc/app-error-rejection',
        );
        operationErrors = jest.requireActual<typeof Errors>(
          '@canopy/core-runtime/runtime/errors',
        );
        main.registerPluginHandlers();
      });
    });
    function invoke(
      channel: string,
      event: unknown,
      ...args: unknown[]
    ): unknown {
      const handler = handlers.get(channel);
      if (handler === undefined) throw new Error(`Missing handler ${channel}`);
      return handler(event, ...args);
    }
    afterAll(() => {
      for (const name of modules) forgetDoMock(name);
    });
    beforeEach(() => {
      state.ran = [];
      state.sent = 0;
      state.syncs = 0;
      state.resyncs = 0;
      state.prunes = 0;
      state.inventoryRefreshes = 0;
      state.shareRecordError = null;
      state.hold = 'none';
      state.params = [];
      state.operations = [];
      state.duringAdd = null;
      state.duringProbe = null;
      state.duringFlush = null;
      state.receipts.clear();
      state.journal = [];
      state.installed = false;
      state.update = null;
      state.repair = null;
    });

    const CALLS: ReadonlyArray<
      readonly [string, string, (event: unknown) => unknown]
    > = [
      [
        'installExternal',
        PLUGINS_CHANNELS.INSTALL_PLUGIN,
        (event) =>
          invoke(
            PLUGINS_CHANNELS.INSTALL_PLUGIN,
            event,
            target.marketplaceId,
            target.pluginName,
            'https://github.com/acme/demo.git',
          ),
      ],
      [
        'installBuiltIn',
        PLUGINS_CHANNELS.INSTALL_BUILT_IN_PLUGIN,
        (event) =>
          invoke(PLUGINS_CHANNELS.INSTALL_BUILT_IN_PLUGIN, event, {
            ...target,
            providers: ['claude'],
          }),
      ],
      [
        'codexCompat.prepare',
        PLUGINS_CHANNELS.PREPARE_CODEX_COMPATIBILITY,
        (event) =>
          invoke(
            PLUGINS_CHANNELS.PREPARE_CODEX_COMPATIBILITY,
            event,
            target.marketplaceId,
            target.pluginName,
          ),
      ],
      [
        'codexCompat.setDisabled',
        PLUGINS_CHANNELS.SET_CODEX_COMPAT_DISABLED,
        (event) =>
          invoke(
            PLUGINS_CHANNELS.SET_CODEX_COMPAT_DISABLED,
            event,
            target.marketplaceId,
            target.pluginName,
            true,
          ),
      ],
      [
        'addMarketplace',
        PLUGINS_CHANNELS.ADD,
        (event) => invoke(PLUGINS_CHANNELS.ADD, event, 'acme/market'),
      ],
      [
        'removeMarketplace',
        PLUGINS_CHANNELS.REMOVE,
        (event) =>
          invoke(PLUGINS_CHANNELS.REMOVE, event, {
            id: target.marketplaceId,
          }),
      ],
      [
        'updateMarketplace',
        PLUGINS_CHANNELS.UPDATE,
        (event) => invoke(PLUGINS_CHANNELS.UPDATE, event, target.marketplaceId),
      ],
      [
        'refreshMarketplaces',
        PLUGINS_CHANNELS.REFRESH,
        (event) => invoke(PLUGINS_CHANNELS.REFRESH, event, 'always'),
      ],
    ];
    const OUTAGES = ['latched', 'host_unavailable', 'lease_lapsed'] as const;

    it.each(
      CALLS.flatMap(([op, channel, call]) =>
        OUTAGES.map((mode) => [op, mode, call, channel] as const),
      ),
    )(
      'a window’s %s refuses a %s outage, writing nothing in main',
      async (_op, mode, call, channel) => {
        state.mode = mode;
        const error: unknown = await Promise.resolve(call(WINDOW)).then(
          () => new Error('expected the write to refuse'),
          (cause: unknown) => cause,
        );
        expect(error).toMatchObject({
          message: 'The background service is unavailable. Try again.',
          payload: {
            kind: 'unavailable',
            details: { reason: mode },
            retry: { kind: 'after_refresh', resource: 'core.catalog.source' },
          },
        });
        expect(
          (error as { payload: { code?: string } }).payload.code,
        ).toBeUndefined();
        // IPC presents it as the service's retryable outage.
        expect(classification.readErrorClassification(error)).toMatchObject({
          code: 'external.service_unavailable',
        });
        expect(outage.isWriteOutage(error)).toBe(true);
        // What the window receives over IPC: the outage's copy, by code.
        expect(
          JSON.parse(rejection.toIpcRejection(channel, error).message),
        ).toHaveProperty('appError.code', 'external.service_unavailable');
        expect(state.ran).toEqual([]);
        expect(state.sent).toBe(mode === 'lease_lapsed' ? 1 : 0);
        // Nothing was saved, so set-disabled doesn't resync preferences, and
        // marketplace writes don't refresh inventory, resync harnesses or prune selections.
        expect(state.syncs).toBe(0);
        expect(state.resyncs).toBe(0);
        expect(state.prunes).toBe(0);
        expect(state.inventoryRefreshes).toBe(0);
      },
    );

    // CAN-9911: the core daemon is the one writer of the install records, so
    // One Add for every harness and Try again have no in-process path at
    // all: every outage, hand-back and earlier daemon refuses, for this
    // computer's windows and Remote Control bridges alike.
    const HARNESS_CALLS: ReadonlyArray<
      readonly [string, (event: unknown) => unknown]
    > = [
      [
        'installForHarnesses',
        (event) =>
          invoke(PLUGINS_CHANNELS.INSTALL_FOR_HARNESSES, event, {
            item: { kind: 'plugin', ...target },
            harnesses: ['claude'],
          }),
      ],
      [
        'retryHarnessInstall',
        (event) =>
          invoke(PLUGINS_CHANNELS.RETRY_HARNESS_INSTALL, event, {
            item: { kind: 'plugin', ...target },
            harness: 'claude',
          }),
      ],
    ];
    const ALL_MODES = [
      'latched',
      'host_unavailable',
      'lease_lapsed',
      'hostDeclined',
      'hostUnattached',
      'unadvertised',
    ] as const;

    it.each(
      HARNESS_CALLS.flatMap(([op, call]) =>
        ALL_MODES.flatMap((mode) =>
          (['window', 'bridge'] as const).map(
            (caller) => [op, mode, caller, call] as const,
          ),
        ),
      ),
    )(
      '%s never runs in main on a %s (%s): the daemon is the one writer',
      async (op, mode, caller, call) => {
        state.mode = mode;
        const error: unknown = await Promise.resolve(
          call(caller === 'window' ? WINDOW : BRIDGE),
        ).then(
          () => new Error('expected the harness write to refuse'),
          (cause: unknown) => cause,
        );
        const outageMode = (OUTAGES as readonly string[]).includes(mode);
        expect(error).toMatchObject(
          outageMode
            ? {
                payload: {
                  kind: 'unavailable',
                  details: { reason: mode },
                },
              }
            : {
                payload: {
                  kind: 'failed_precondition',
                  code: CORE_CATALOG_PLUGIN_WRITE_CODES.hostUnattached,
                },
              },
        );
        expect(outage.isWriteOutage(error)).toBe(outageMode);
        expect(state.ran).toEqual([]);
        // Whatever reached the daemon was the harness write itself.
        expect(state.operations).toEqual(
          state.sent === 0
            ? []
            : [
                op === 'installForHarnesses'
                  ? 'core.catalog.plugin.installForHarnesses'
                  : 'core.catalog.plugin.retryHarnessInstall',
              ],
        );
        expect(state.sent).toBe(
          mode === 'hostDeclined' ||
            mode === 'hostUnattached' ||
            mode === 'lease_lapsed'
            ? 1
            : 0,
        );
      },
    );

    it('main holds only a reader of the install records, and sends every record change to the daemon', async () => {
      // No write, update or remove: main cannot be a second writer.
      expect(Object.keys(harnessRuntime.itemHarnessInstallStore)).toEqual([
        'read',
      ]);
      state.mode = 'hostUnattached';
      const skill = {
        kind: 'skill' as const,
        sourceId: 'custom',
        skillName: 'notes',
      };
      // An uninstall's record write goes to the daemon, tried three times; a
      // refusal is never run in process. Outside a journaled uninstall it is
      // logged and the uninstall settles.
      await expect(
        harnessRuntime.forgetItemHarnessInstalls(skill),
      ).resolves.toEqual({ removed: [], failed: [] });
      expect(state.sent).toBe(3);
      expect(state.operations).toEqual([
        'core.catalog.plugin.harnessRecords.update',
        'core.catalog.plugin.harnessRecords.update',
        'core.catalog.plugin.harnessRecords.update',
      ]);
      expect(state.params[0]).toMatchObject({
        change: { kind: 'forget', item: skill, keep: [] },
      });
      // A journaled uninstall (installed-item prune) fails instead, so it
      // keeps its recovery receipt and its retry sends the write again.
      await expect(
        harnessRuntime.forgetItemHarnessInstalls(skill, {}, { required: true }),
      ).rejects.toBeInstanceOf(
        harnessRuntime.HarnessRecordForgetUnconfirmedError,
      );
      expect(state.ran).toEqual([]);
      // A link release the daemon could not take is applied to reads here
      // and sent first by the next harness write.
      state.operations = [];
      state.params = [];
      await harnessRuntime.releasePluginCompanionLinks({
        kind: 'plugin',
        ...target,
      });
      state.mode = 'served';
      state.operations = [];
      state.params = [];
      await expect(
        Promise.resolve(
          invoke(PLUGINS_CHANNELS.INSTALL_FOR_HARNESSES, WINDOW, {
            item: skill,
            harnesses: ['claude'],
          }),
        ),
      ).resolves.toMatchObject({
        harnesses: { claude: { status: 'installed' } },
      });
      expect(state.operations).toEqual([
        'core.catalog.plugin.harnessRecords.update',
        'core.catalog.plugin.installForHarnesses',
      ]);
      expect(state.params[0]).toMatchObject({
        change: { kind: 'releaseLinks', item: { kind: 'plugin', ...target } },
      });
    });

    it('a queued skill-removal write the daemon refused is sent as a new write, so Add works once its disk recovers', async () => {
      const skill = {
        kind: 'skill' as const,
        sourceId: 'custom',
        skillName: 'refused-notes',
      };
      // The daemon answers every try, but its disk refuses the removal.
      state.mode = 'diskRefuses';
      await expect(
        harnessRuntime.forgetItemHarnessInstalls(skill),
      ).resolves.toEqual({ removed: [], failed: [] });
      const keys = (
        state.params as Array<{ _meta: { idempotencyKey: string } }>
      ).map((params) => params._meta.idempotencyKey);
      // Each settled refusal is answered under its key: every try is new.
      expect(keys).toHaveLength(3);
      expect(new Set(keys).size).toBe(3);
      expect(harnessRuntime.harnessForgetQueued(skill)).toBe(true);
      // Storage recovers: the next Add sends the removal as a new write,
      // not a replay of a refused one, and then installs.
      state.mode = 'served';
      state.operations = [];
      state.params = [];
      await expect(
        Promise.resolve(
          invoke(PLUGINS_CHANNELS.INSTALL_FOR_HARNESSES, WINDOW, {
            item: skill,
            harnesses: ['claude'],
          }),
        ),
      ).resolves.toMatchObject({
        harnesses: { claude: { status: 'installed' } },
      });
      expect(state.operations).toEqual([
        'core.catalog.plugin.harnessRecords.update',
        'core.catalog.plugin.installForHarnesses',
      ]);
      expect(state.params[0]).toMatchObject({
        change: { kind: 'forget', item: skill, keep: [] },
      });
      expect(keys).not.toContain(
        (state.params[0] as { _meta: { idempotencyKey: string } })._meta
          .idempotencyKey,
      );
      expect(harnessRuntime.harnessForgetQueued(skill)).toBe(false);
    });

    it('keeps nested writes in one daemon slot and defers detached work past a failed parent', async () => {
      const events: string[] = [];
      let detached: Promise<void> | undefined;
      await expect(
        mutations.runSerializedPluginMutation(async () => {
          detached = mutations.enqueueDetachedPluginMutation(() => {
            events.push('detached');
            return Promise.resolve();
          });
          mutations.afterPluginMutationSettled(() => events.push('settled'));
          await mutations.runSerializedPluginMutation(() => {
            events.push('nested');
            return Promise.resolve();
          });
          throw new Error('failed owner');
        }),
      ).rejects.toThrow('failed owner');
      await detached;
      expect(events).toEqual(['nested', 'settled', 'detached']);
    });

    it('never enters a plugin writer on missing or expired daemon admission', async () => {
      const { withPluginMutationTicket } = jest.requireActual<
        typeof PluginMutationRoute
      >('../../lib/daemon-plugin-mutation-route');
      const write = jest.fn();
      for (const grant of [false, true]) {
        await expect(
          withPluginMutationTicket(
            ({ action }) =>
              Promise.resolve({ held: action === 'acquire' && grant }),
            async (confirm) => {
              await confirm();
              write();
            },
          ),
        ).rejects.toMatchObject({
          payload: {
            kind: 'unavailable',
            code: 'core.catalog.plugin.mutation.ticketLost',
            retry: { kind: 'after_refresh' },
          },
        });
      }
      expect(write).not.toHaveBeenCalled();
    });

    it('retries a transient plugin renewal until the daemon reports the ticket lost', async () => {
      const { withPluginMutationTicket } = jest.requireActual<
        typeof PluginMutationRoute
      >('../../lib/daemon-plugin-mutation-route');
      jest.useFakeTimers();
      const calls: string[] = [];
      let renewals = 0;
      try {
        await withPluginMutationTicket(
          ({ action }) => {
            calls.push(action);
            if (action === 'renew' && ++renewals === 1)
              return Promise.reject(new Error('call deadline'));
            return Promise.resolve({ held: renewals < 3 });
          },
          async () => {
            await jest.advanceTimersByTimeAsync(80_000);
          },
        );
        await jest.advanceTimersByTimeAsync(20_000);
        expect(calls).toEqual([
          'acquire',
          'renew',
          'renew',
          'renew',
          'release',
        ]);
      } finally {
        jest.useRealTimers();
      }
    });

    it('distinguishes a full plugin queue from a waiter past its deadline', async () => {
      jest.useFakeTimers();
      const queue = new PluginMutationQueue();
      const signal = new AbortController().signal;
      const acquire = (ticket: string): Promise<{ held: boolean }> =>
        queue.request('desktop', { action: 'acquire', ticket }, signal);
      try {
        await acquire('owner');
        const waiting = Promise.allSettled(
          Array.from({ length: 64 }, (_, i) => acquire(String(i))),
        );
        await expect(acquire('overflow')).rejects.toMatchObject({
          payload: {
            kind: 'resource_exhausted',
            code: 'core.catalog.plugin.mutation.waiterCap',
            retry: { kind: 'same_request' },
          },
        });
        jest.setSystemTime(Date.now() + 600_001);
        await queue.request(
          'desktop',
          { action: 'release', ticket: 'owner' },
          signal,
        );
        for (const result of await waiting) {
          expect(result).toMatchObject({
            status: 'rejected',
            reason: {
              payload: {
                kind: 'deadline_exceeded',
                code: 'core.catalog.plugin.mutation.waitTimeout',
                retry: { kind: 'same_request' },
              },
            },
          });
        }
      } finally {
        queue.close();
        jest.useRealTimers();
      }
    });

    it('refuses a direct installed-item write when the daemon cannot be reached', async () => {
      const access = '../../canopy-runtime/electron-daemon-access';
      const route = '../../lib/daemon-plugin-mutation-route';
      try {
        await jest.isolateModulesAsync(async () => {
          jest.dontMock(route);
          jest.doMock(access, () => ({
            ...jest.requireActual<object>(access),
            getElectronDaemonFilesContext: (): Promise<never> =>
              Promise.reject(new Error('offline')),
          }));
          const service =
            jest.requireActual<typeof PluginService>('../plugin-service');
          const validate = jest.fn();
          await expect(
            service.setClaudeInstalledItemEnabled('demo', true, validate),
          ).rejects.toMatchObject({
            payload: {
              code: 'core.catalog.plugin.mutation.daemonUnreachable',
              retry: { kind: 'after_refresh' },
            },
          });
          expect(validate).not.toHaveBeenCalled();
        });
      } finally {
        forgetDoMock(access);
        jest.doMock(route, pluginMutationPeer);
      }
    });

    it('reconfirms admission inside the owner lock across a daemon restart', async () => {
      const root = await mkdtemp(join(tmpdir(), 'plugin-mutation-'));
      const access = '../../canopy-runtime/electron-daemon-access';
      const paths = '../../lib/paths';
      const signal = new AbortController().signal;
      const calls: string[] = [];
      let queue = new PluginMutationQueue();
      try {
        await jest.isolateModulesAsync(async () => {
          jest.doMock(paths, () => ({
            getDataDir: (): string => root,
            isSameDataRoot: (a: string, b: string): Promise<boolean> =>
              Promise.resolve(a === b),
          }));
          jest.doMock(access, () => ({
            getElectronDaemonFilesContext: (): Promise<object> =>
              Promise.resolve({
                canonicalDataRoot: root,
                authorityId: 'root',
              }),
            getElectronDaemonConnections: (): object => ({
              get: (): Promise<object> => {
                const session = queue;
                return Promise.resolve({
                  client: {
                    signal,
                    instruction: (
                      name: string,
                      params: PluginMutationRequest,
                    ): Promise<{ held: boolean }> => {
                      expect(name).toBe('core.catalog.plugin.mutation');
                      calls.push(params.action);
                      return session.request('desktop', params, signal);
                    },
                  },
                });
              },
            }),
          }));
          const { runDaemonPluginMutation } = jest.requireActual<
            typeof PluginMutationRoute
          >('../../lib/daemon-plugin-mutation-route');
          const overlap = jest.fn(() => Promise.resolve('overlap'));
          await runDaemonPluginMutation(async () => {
            queue.close();
            queue = new PluginMutationQueue();
            await expect(runDaemonPluginMutation(overlap)).rejects.toThrow(
              'previous plugin mutation',
            );
            expect(overlap).not.toHaveBeenCalled();
          });
          await expect(
            runDaemonPluginMutation(() => Promise.resolve('next')),
          ).resolves.toBe('next');
          expect(calls).toEqual([
            'acquire',
            'renew',
            'acquire',
            'release',
            'release',
            'acquire',
            'renew',
            'release',
          ]);
        });
      } finally {
        queue.close();
        forgetDoMock(access);
        forgetDoMock(paths);
        await rm(root, { recursive: true, force: true });
      }
    });

    describe('harness interleaving matrix', () => {
      const item = { kind: 'plugin' as const, ...target };
      const add = (): Promise<unknown> =>
        Promise.resolve(
          invoke(PLUGINS_CHANNELS.INSTALL_FOR_HARNESSES, WINDOW, {
            item,
            harnesses: ['claude'],
            mode: 'add',
          }),
        );
      // Use the installed-item service's real receipt creation, retry and
      // removal, in the same mutation scope as the isolated IPC handlers.
      function installedItems(
        remove: () => Promise<void>,
        onAppend?: (conditional: boolean, projected: unknown[]) => void,
      ): ReturnType<typeof createInstalledItemStatusService> {
        let preferences = DEFAULT_PREFERENCES;
        let present = true;
        const unused = (): Promise<never> =>
          Promise.reject(new Error('unexpected provider call'));
        return createInstalledItemStatusService({
          selectionRules: installedItemSelectionRules,
          serialize: mutations.runSerializedPluginMutation,
          readPreferences: () => Promise.resolve(preferences),
          updatePreferences: async (
            update,
            _observer?: undefined,
            options?: { conditional: boolean },
          ) => {
            const patch = await update(preferences);
            const receipts = normalizePendingInstalledItemUninstalls(
              patch.pendingInstalledItemUninstalls,
            );
            if (receipts.some((entry) => entry.refs.length > 1))
              onAppend?.(options?.conditional === true, receipts);
            preferences = {
              ...preferences,
              ...patch,
              pendingInstalledItemUninstalls: receipts,
            };
            state.journal = [
              ...(preferences.pendingInstalledItemUninstalls ?? []),
            ];
            return preferences;
          },
          list: () =>
            Promise.resolve(
              present ? [{ ref: item, enabled: true, removable: true }] : [],
            ),
          canonical: (ref) => Promise.resolve(ref),
          scopeSelections: () =>
            Promise.resolve(normalizePluginSelections(undefined)),
          codexInstallConflict: () => null,
          setClaudeEnabled: unused,
          parkCodex: unused,
          restoreCodex: unused,
          setMcpEnabled: unused,
          removeDeviceServer: unused,
          remove: async () => {
            await remove();
            present = false;
          },
          prune: async (
            _refs,
            _target,
            validateCurrent,
            context,
            companions,
            recordOnly,
          ) => {
            const report = await harnessRuntime.forgetItemHarnessInstalls(
              item,
              { validateCurrent, context, companions, recordOnly },
              { required: true },
            );
            return {
              companionsRemoved: report.removed,
              companionsKept: report.failed,
            };
          },
          publish: () => Promise.resolve(),
        });
      }

      const retry = (sender = WINDOW): Promise<unknown> =>
        Promise.resolve(
          invoke(PLUGINS_CHANNELS.RETRY_HARNESS_INSTALL, sender, {
            item,
            harness: 'claude',
          }),
        );

      it('blocks Try again before repair when forget never reached the daemon', async () => {
        state.mode = 'latched';
        const service = installedItems(() => Promise.resolve());
        await expect(
          service.uninstall({ target: item }),
        ).resolves.toMatchObject({
          errors: [{ code: 'uninstall_incomplete' }],
        });
        state.mode = 'served';
        const repair = jest.fn(() => Promise.resolve());
        state.repair = repair;
        for (const sender of [WINDOW, BRIDGE])
          await expect(retry(sender)).rejects.toMatchObject({
            payload: { kind: 'unavailable' },
          });
        expect(repair).not.toHaveBeenCalled();
        expect(state.operations).toEqual([]);
        await service.uninstall({ target: item });
        await expect(retry()).resolves.toMatchObject({
          harnesses: { claude: { status: 'installed' } },
        });
        expect(repair).toHaveBeenCalledTimes(1);
      });

      it('rechecks Try again after repair against a recovered reference', async () => {
        state.mode = 'served';
        state.repair = (): Promise<void> => {
          state.journal = [
            { target: { ...item, pluginName: 'parent' }, refs: [item] },
          ];
          return Promise.resolve();
        };
        await expect(retry()).rejects.toMatchObject({
          payload: { kind: 'unavailable' },
        });
        expect(state.operations).toEqual([]);
      });

      it('cancels Try again before repair if a newer forget settles during the flush', async () => {
        state.mode = 'latched';
        await harnessRuntime.releasePluginCompanionLinks({
          ...item,
          pluginName: 'other',
        });
        state.mode = 'served';
        const repair = jest.fn(() => Promise.resolve());
        state.repair = repair;
        state.duringFlush = async (): Promise<void> => {
          await harnessRuntime.forgetItemHarnessInstalls(item);
        };
        await expect(retry()).rejects.toThrow();
        expect(repair).not.toHaveBeenCalled();
        expect(state.operations).not.toContain(
          'core.catalog.plugin.retryHarnessInstall',
        );
      });

      it('holds a newer uninstall behind a delayed Try again reply', async () => {
        state.mode = 'served';
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        state.duringAdd = (): Promise<void> => {
          entered.resolve();
          return release.promise;
        };
        const service = installedItems(() => Promise.resolve());
        const pending = retry(BRIDGE);
        await entered.promise;
        const removal = service.uninstall({ target: item });
        await new Promise<void>((resolve) => setImmediate(resolve));
        const beforeReply = [...state.operations];
        const journal = [...state.journal];
        release.resolve();
        await pending;
        await expect(removal).resolves.toMatchObject({ removed: [item] });
        expect(journal).toEqual([]);
        expect(beforeReply).toEqual([
          'core.catalog.plugin.retryHarnessInstall',
        ]);
      });

      const listInstalledPluginRefs = jest.fn(
        (): Promise<never[]> => Promise.resolve([]),
      );
      it('replays a record-only companion after a partial forget loses both its record and link', () =>
        exerciseRecovery('companion'));
      it.each(['parent', 'all'] as const)(
        'preserves the parent keep decision after a partial forget and restart without companions (%s)',
        exerciseRecovery,
      );
      it('never queues a companion append over intervening recovery or forgets before confirmation', () =>
        exerciseRecovery('outbox'));

      async function exerciseRecovery(
        scenario: 'companion' | 'parent' | 'all' | 'outbox',
      ): Promise<void> {
        state.mode = 'served';
        const copy = { ...item, pluginName: 'copy' };
        const parentKey = harnessInstallItemKey(item);
        const keepParentLinks = scenario === 'parent' || scenario === 'all';
        const copyKey = harnessInstallItemKey(copy);
        const now = new Date().toISOString();
        const record = {
          version: 1,
          createdAt: now,
          updatedAt: now,
          harnesses: {
            claude: { status: 'installed', via: 'native', updatedAt: now },
          },
        };
        const records = 'plugin-harness-installs.json';
        const links = 'plugin-stand-ins.json';
        const files: Record<string, string> = {
          [records]: JSON.stringify({
            version: 1,
            items: {
              [parentKey]: {
                ...record,
                companions: [{ item: copy, harnesses: ['claude'] }],
              },
              [copyKey]: record,
            },
          }),
          [links]: JSON.stringify({
            version: 1,
            items: {
              [keepParentLinks ? parentKey : copyKey]: {
                version: 1,
                candidate: {
                  name: 'Copy',
                  endpoint: 'https://copy.example/mcp',
                },
                harnesses: ['claude'],
                createdAt: now,
                updatedAt: now,
              },
            },
          }),
        };
        let refuse = true;
        const disk: NonNullable<DaemonPluginHarnessInstallHostOptions['disk']> =
          {
            withWriteLock: (_file, work) => work(),
            readText: (file) => Promise.resolve(files[basename(file)]),
            writeText: (file, text) => {
              if (refuse && basename(file) === links)
                return Promise.reject(new Error('injected stand-in failure'));
              files[basename(file)] = text;
              return Promise.resolve();
            },
          };
        const store = createItemHarnessInstallStore(() => records, disk);
        const host = (): ReturnType<
          typeof createDaemonPluginHarnessInstallHost
        > =>
          createDaemonPluginHarnessInstallHost({
            dataRoot: 'catalog',
            os: process.platform,
            bundledSkillsDir: () => undefined,
            readPreferences: () => Promise.resolve({}),
            log: () => undefined,
            disk,
          });
        let daemon = host();
        const journals: unknown[] = [];
        state.update = (params): Promise<unknown> => {
          journals.push(structuredClone(state.journal));
          return daemon.updateHarnessRecords(
            CatalogPluginHarnessRecordsUpdateParamsSchema.parse(params),
          );
        };
        const read = jest
          .spyOn(harnessRuntime.itemHarnessInstallStore, 'read')
          .mockImplementation(() => store.read());
        if (scenario === 'all')
          read.mockRejectedValueOnce(new Error('links unreadable'));
        const provider = '../../installed-items/installed-item-service';
        if (scenario === 'parent')
          listInstalledPluginRefs.mockRejectedValueOnce(
            new Error('inventory unavailable'),
          );
        jest.doMock(provider, () => ({ listInstalledPluginRefs }));
        try {
          const queued: unknown[][] = [];
          const service = installedItems(
            () => Promise.resolve(),
            (conditional, projected) => {
              if (scenario !== 'outbox') return;
              if (conditional) throw new Error('authority unavailable');
              queued.push(projected);
            },
          );
          const first = await service.uninstall({
            target: item,
            companions: [copy],
          });
          const after = await store.read();
          if (scenario === 'outbox') {
            // Another recovery changes the receipt before the outbox drains.
            const intervening = [
              { target: item, refs: [item, { ...copy, pluginName: 'newer' }] },
            ];
            state.journal = intervening;
            for (const patch of queued) state.journal = patch;
            expect(state.journal).toEqual(intervening);
            expect(journals).toEqual([]);
            expect(after[copyKey]).toBeDefined();
            expect(first.errors).toMatchObject([
              { code: 'uninstall_incomplete' },
            ]);
            return;
          }
          if (keepParentLinks) {
            expect(after[parentKey]?.companions).toHaveLength(1);
            expect(after[parentKey]?.harnesses).toEqual({});
            expect(first.errors).toEqual(
              expect.arrayContaining([
                expect.objectContaining({ code: 'uninstall_incomplete' }),
              ]),
            );
            refuse = false;
            daemon = host();
            state.receipts.clear();
            await service.uninstall({ target: item });
            expect((await store.read())[parentKey]?.companions).toEqual(
              after[parentKey]?.companions,
            );
            expect(JSON.parse(files[links])).not.toHaveProperty([
              'items',
              parentKey,
            ]);
            expect(state.journal).toEqual([]);
            return;
          }
          expect(after[copyKey]).toBeUndefined();
          expect(after[parentKey]?.companions).toBeUndefined();
          expect(JSON.parse(files[links])).toHaveProperty(['items', copyKey]);
          expect(journals[0]).toMatchObject([
            { target: item, refs: [item, copy] },
          ]);
          expect(first.errors).toMatchObject([
            { code: 'uninstall_incomplete' },
          ]);
          expect(state.journal).toEqual(journals[0]);
          await expect(
            harnessRuntime.assertHarnessAddAllowed(copy),
          ).rejects.toMatchObject({
            payload: { kind: 'unavailable' },
          });
          refuse = false;
          daemon = host();
          state.receipts.clear();
          await expect(
            service.uninstall({ target: item }),
          ).resolves.toMatchObject({ errors: [] });
          expect(JSON.parse(files[links])).not.toHaveProperty([
            'items',
            copyKey,
          ]);
          expect(state.journal).toEqual([]);
        } finally {
          read.mockRestore();
          forgetDoMock(provider);
        }
      }

      it('admits Add queued during earlier provider removal after prune clears its receipt', async () => {
        state.mode = 'served';
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const service = installedItems(() => {
          entered.resolve();
          return release.promise;
        });
        const removal = service.uninstall({ target: item });
        await entered.promise;
        expect(state.journal).toHaveLength(1);
        const pending = add();
        release.resolve();
        await expect(removal).resolves.toMatchObject({ removed: [item] });
        expect(state.journal).toEqual([]);
        await expect(pending).resolves.toMatchObject({
          harnesses: { claude: { status: 'installed' } },
        });
        expect(state.operations.slice(0, 2)).toEqual([
          'core.catalog.plugin.harnessRecords.update',
          'core.catalog.plugin.installForHarnesses',
        ]);
      });

      it.each(['latched', 'diskRefuses'] as const)(
        'blocks an Add spanning a %s uninstall and reconnect until journal recovery',
        async (failure) => {
          state.mode = 'served';
          const service = installedItems(() => Promise.resolve());
          state.duringProbe = async (): Promise<void> => {
            state.duringProbe = null;
            state.mode = failure;
            await expect(
              service.uninstall({ target: item }),
            ).resolves.toMatchObject({
              errors: [{ code: 'uninstall_incomplete' }],
            });
            expect(state.journal).toHaveLength(1);
            state.mode = 'served';
            state.receipts.clear();
          };
          const outcome = await add().catch((error: unknown) => error);
          expect(state.operations).not.toContain(
            'core.catalog.plugin.installForHarnesses',
          );
          expect(outcome).toMatchObject({ payload: { kind: 'unavailable' } });
          await expect(add()).rejects.toMatchObject({
            payload: { kind: 'unavailable' },
          });
          expect(state.journal).toHaveLength(1);
          await expect(
            service.uninstall({ target: item }),
          ).resolves.toMatchObject({ removed: [item] });
          expect(state.journal).toEqual([]);
          await expect(add()).resolves.toMatchObject({
            harnesses: { claude: { status: 'installed' } },
          });
        },
      );

      it('rechecks a recovered receipt even without a local generation change', async () => {
        state.mode = 'served';
        state.duringProbe = (): Promise<void> => {
          state.journal = [{ target: item, refs: [item] }];
          return Promise.resolve();
        };
        await expect(add()).rejects.toMatchObject({
          payload: { kind: 'unavailable' },
        });
        expect(state.operations).toEqual([]);
        state.duringProbe = null;
        state.journal = [];
        await expect(add()).resolves.toMatchObject({
          harnesses: { claude: { status: 'installed' } },
        });
      });

      it('holds a newer uninstall behind a delayed Add reply', async () => {
        state.mode = 'served';
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        state.duringAdd = (): Promise<void> => {
          entered.resolve();
          return release.promise;
        };
        const service = installedItems(() => Promise.resolve());
        const pending = add();
        await entered.promise;
        const removal = service.uninstall({ target: item });
        await new Promise<void>((resolve) => setImmediate(resolve));
        const beforeReply = [...state.operations];
        const receiptsBeforeReply = [...state.journal];
        release.resolve();
        await pending;
        await expect(removal).resolves.toMatchObject({ removed: [item] });
        expect(receiptsBeforeReply).toEqual([]);
        expect(beforeReply).toEqual([
          'core.catalog.plugin.installForHarnesses',
        ]);
        expect(state.params.at(-1)).toMatchObject({
          change: { kind: 'forget' },
        });
      });
    });

    /**
     * Holds the wall clock (Date only; promise turns and real timers keep
     * running) and the monotonic clock (`performance.now()`), and routes
     * production's forget barrier `delay` through `onWait`. Each barrier wait
     * moves the monotonic clock by its 1 ms and the wall clock only as
     * `onWait` does, so no clock moves by load or luck.
     */
    const withHeldClock = async (
      onWait: () => void,
      run: (
        barrierWaits: { at: number; dispatched: boolean }[],
      ) => Promise<void>,
    ): Promise<void> => {
      const timers = jest.requireActual<typeof TimersPromises>(
        'node:timers/promises',
      );
      const barrierWaits: { at: number; dispatched: boolean }[] = [];
      let monotonic = performance.now();
      const monotonicClock = jest
        .spyOn(performance, 'now')
        .mockImplementation(() => monotonic);
      jest.useFakeTimers({
        now: Date.now(),
        doNotFake: [
          'hrtime',
          'nextTick',
          'performance',
          'queueMicrotask',
          'requestAnimationFrame',
          'cancelAnimationFrame',
          'requestIdleCallback',
          'cancelIdleCallback',
          'setImmediate',
          'clearImmediate',
          'setInterval',
          'clearInterval',
          'setTimeout',
          'clearTimeout',
        ],
      });
      const wait = jest
        .spyOn(timers, 'setTimeout')
        .mockImplementation(async (ms?: number): Promise<undefined> => {
          monotonic += ms ?? 0;
          barrierWaits.push({
            at: Date.now(),
            dispatched: state.operations.includes(
              'core.catalog.plugin.installForHarnesses',
            ),
          });
          onWait();
          // A real turn, so a reinstall the barrier failed to hold could run.
          await new Promise<void>((resolve) => setImmediate(resolve));
          return undefined;
        });
      try {
        await run(barrierWaits);
      } finally {
        wait.mockRestore();
        monotonicClock.mockRestore();
        jest.useRealTimers();
      }
    };

    const sentStartedAts = (): string[] =>
      state.params.flatMap((params) =>
        typeof params === 'object' && params !== null && 'startedAt' in params
          ? [String(params.startedAt)]
          : [],
      );
    const sentStartedAt = (): string => sentStartedAts()[0] ?? '';

    it('orders a reinstall behind the same item’s delayed forget reply', async () => {
      const item = {
        kind: 'skill' as const,
        sourceId: 'custom',
        skillName: 'reinstall',
      };
      state.mode = 'served';
      // The clock advances only through production's forget barrier, one
      // millisecond per wait, so the ordering below never rests on luck.
      await withHeldClock(
        () => jest.setSystemTime(Date.now() + 1),
        async (barrierWaits) => {
          const sent = Promise.withResolvers<void>();
          const release = Promise.withResolvers<void>();
          let forgottenAt = '';
          state.duringFlush = async (): Promise<void> => {
            sent.resolve();
            await release.promise;
            state.installed = false;
            forgottenAt = new Date().toISOString();
          };
          const removal = harnessRuntime.forgetItemHarnessInstalls(item);
          await sent.promise;
          const add = invoke(PLUGINS_CHANNELS.INSTALL_FOR_HARNESSES, WINDOW, {
            item,
            harnesses: ['claude'],
          });
          // Give a racing Add a turn to reach the daemon before cleanup lands.
          await new Promise<void>((resolve) => setImmediate(resolve));
          const beforeReply = [...state.operations];
          // The forget lands in a later millisecond than the Add was invoked.
          const releaseMs = Date.now() + 5;
          jest.setSystemTime(releaseMs);
          release.resolve();
          await removal;
          await expect(add).resolves.toMatchObject({
            harnesses: { claude: { status: 'installed' } },
          });
          expect(state.installed).toBe(true);
          expect(beforeReply).toEqual([
            'core.catalog.plugin.harnessRecords.update',
          ]);
          expect(forgottenAt).toBe(new Date(releaseMs).toISOString());
          // The reinstall stayed held while the clock sat on the release
          // millisecond and went through once it ticked over.
          expect(barrierWaits[0]).toEqual({ at: releaseMs, dispatched: false });
          expect(sentStartedAt()).toBe(new Date(releaseMs + 1).toISOString());
          expect(sentStartedAt() > forgottenAt).toBe(true);
        },
      );
    });

    it('never holds the plugin queue on a stalled or backwards clock and still stamps a reinstall after the forget', async () => {
      const item = {
        kind: 'skill' as const,
        sourceId: 'custom',
        skillName: 'reinstall-stalled-clock',
      };
      state.mode = 'served';
      let steppedBack = false;
      // The clock steps back 50 ms on the barrier's first wait, then stalls.
      await withHeldClock(
        () => {
          if (steppedBack) return;
          steppedBack = true;
          jest.setSystemTime(Date.now() - 50);
        },
        async (barrierWaits) => {
          let forgottenAt = '';
          state.duringFlush = (): Promise<void> => {
            state.installed = false;
            forgottenAt = new Date().toISOString();
            return Promise.resolve();
          };
          const forgetThenReinstall = async (): Promise<unknown> => {
            await harnessRuntime.forgetItemHarnessInstalls(item);
            return invoke(PLUGINS_CHANNELS.INSTALL_FOR_HARNESSES, WINDOW, {
              item,
              harnesses: ['claude'],
            });
          };
          // A real-timer guard over the forget and the reinstall, so a
          // barrier that never lets go fails here rather than as a timeout.
          let guard: ReturnType<typeof setTimeout> | undefined;
          const outcome = await Promise.race([
            forgetThenReinstall().then(
              () => 'settled' as const,
              () => 'settled' as const,
            ),
            new Promise<'held'>((resolve) => {
              guard = setTimeout(() => resolve('held'), 2_000);
            }),
          ]);
          clearTimeout(guard);
          expect(outcome).toBe('settled');
          // The barrier kept waiting while the wall clock was stuck, then
          // its 50 ms monotonic cap let go: 50 waits of 1 ms.
          expect(barrierWaits).toHaveLength(50);
          expect(Date.now()).toBeLessThan(Date.parse(forgottenAt));
          // The stamp floor keeps the reinstall after the forget anyway.
          expect(sentStartedAt()).toBe(
            new Date(Date.parse(forgottenAt) + 1).toISOString(),
          );
          expect(sentStartedAt() > forgottenAt).toBe(true);
        },
      );
    }, 10_000);

    it('keeps a forget’s stamp floor after a reinstall, so a clock rollback cannot tie the next Add with the forget', async () => {
      const item = {
        kind: 'skill' as const,
        sourceId: 'custom',
        skillName: 'reinstall-rollback',
      };
      state.mode = 'served';
      await withHeldClock(
        () => jest.setSystemTime(Date.now() + 1),
        async () => {
          let forgottenAt = '';
          state.duringFlush = (): Promise<void> => {
            state.installed = false;
            forgottenAt = new Date().toISOString();
            return Promise.resolve();
          };
          await harnessRuntime.forgetItemHarnessInstalls(item);
          const reinstall = (): Promise<unknown> =>
            Promise.resolve(
              invoke(PLUGINS_CHANNELS.INSTALL_FOR_HARNESSES, WINDOW, {
                item,
                harnesses: ['claude'],
              }),
            );
          // The first reinstall goes through a millisecond after the forget.
          await reinstall();
          // Then the wall clock steps back onto the forget's millisecond.
          jest.setSystemTime(Date.parse(forgottenAt));
          await reinstall();
          const after = new Date(Date.parse(forgottenAt) + 1).toISOString();
          expect(sentStartedAts()).toEqual([after, after]);
        },
      );
    });

    it('keeps a companion copy’s writes on the unadjusted admission time, so a copy uninstalled during setup is not overridden by the item’s forget floor', async () => {
      const parent = {
        kind: 'skill' as const,
        sourceId: 'custom',
        skillName: 'parent-rollback',
      };
      const copy = {
        kind: 'skill' as const,
        sourceId: 'custom',
        skillName: 'copy-rollback',
      };
      state.mode = 'served';
      await withHeldClock(
        () => jest.setSystemTime(Date.now() + 1),
        async () => {
          const stamps: string[] = [];
          state.duringFlush = (): Promise<void> => {
            stamps.push(new Date().toISOString());
            return Promise.resolve();
          };
          // The item's forget lands at T; its floor is T.
          await harnessRuntime.forgetItemHarnessInstalls(parent);
          const parentForgottenAt = stamps[0] ?? '';
          const forgotAt = Date.parse(parentForgottenAt);
          // The clock rolls back 50 ms before the item's Add is admitted.
          jest.setSystemTime(forgotAt - 50);
          let copyForgottenAt = '';
          const handed: { startedAt: string; admittedAt: string }[] = [];
          await harnessRuntime.runHarnessAdd(
            parent,
            async () => {
              // During setup, 30 ms after admission, the copy is uninstalled.
              jest.setSystemTime(forgotAt - 20);
              state.duringFlush = (): Promise<void> => {
                copyForgottenAt = new Date().toISOString();
                return Promise.resolve();
              };
              await harnessRuntime.forgetItemHarnessInstalls(copy);
            },
            (_prepared, startedAt, admittedAt) => {
              handed.push({ startedAt, admittedAt });
              return Promise.resolve(null);
            },
          );
          expect(copyForgottenAt).toBe(new Date(forgotAt - 20).toISOString());
          // The item's own writes stay after its forget (the floor) ...
          expect(handed).toEqual([
            {
              startedAt: new Date(forgotAt + 1).toISOString(),
              admittedAt: new Date(forgotAt - 50).toISOString(),
            },
          ]);
          // ... while the copy's writes keep the admission time, before the
          // copy's own uninstall, so that uninstall still wins over the Add.
          expect(handed[0]?.admittedAt < copyForgottenAt).toBe(true);
          expect(handed[0]?.startedAt > parentForgottenAt).toBe(true);
        },
      );
    });

    it('blocks a reinstall until journal recovery clears the affected record', async () => {
      const item = { kind: 'plugin' as const, ...target };
      state.mode = 'diskRefuses';
      await expect(
        harnessRuntime.forgetItemHarnessInstalls(item, {}, { required: true }),
      ).rejects.toBeInstanceOf(
        harnessRuntime.HarnessRecordForgetUnconfirmedError,
      );
      state.mode = 'served';
      state.operations = [];
      const add = (): unknown =>
        invoke(PLUGINS_CHANNELS.INSTALL_FOR_HARNESSES, WINDOW, {
          item,
          harnesses: ['claude'],
        });
      const other = { ...item, pluginName: 'other' };
      state.journal = [
        { target: other, refs: [{ ...item, pluginName: 'DEMO' }] },
      ];
      await expect(add()).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      state.journal = [{ target: item, refs: [] }];
      await expect(add()).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      expect(state.operations).toEqual([]);
      state.journal = [{ target: other, refs: [other] }];
      await expect(add()).resolves.toMatchObject({
        harnesses: { claude: { status: 'installed' } },
      });
    });

    it('an uninstall during an unrelated queued release cancels the pending Add', async () => {
      const plugin = { kind: 'plugin' as const, ...target };
      state.mode = 'latched';
      await harnessRuntime.releasePluginCompanionLinks({
        ...plugin,
        pluginName: 'other',
      });
      state.mode = 'served';
      state.duringFlush = async (): Promise<void> => {
        await harnessRuntime.forgetItemHarnessInstalls(
          plugin,
          {},
          { required: true },
        );
      };
      await expect(
        invoke(PLUGINS_CHANNELS.INSTALL_FOR_HARNESSES, WINDOW, {
          item: plugin,
          harnesses: ['claude'],
        }),
      ).resolves.toBeNull();
      expect(state.params).toMatchObject([
        { change: { kind: 'releaseLinks', item: { pluginName: 'other' } } },
        { change: { kind: 'forget', item: plugin } },
      ]);
    });

    it('an Add sends when it began, before its set-up checks', async () => {
      state.mode = 'served';
      const plugin = { kind: 'plugin' as const, ...target };
      let probedAt = '';
      state.duringProbe = (): Promise<void> => {
        probedAt = new Date().toISOString();
        return Promise.resolve();
      };
      await invoke(PLUGINS_CHANNELS.INSTALL_FOR_HARNESSES, WINDOW, {
        item: plugin,
        harnesses: ['claude'],
      });
      expect(state.operations[0]).toBe(
        'core.catalog.plugin.installForHarnesses',
      );
      const sent = state.params[0] as { startedAt?: string };
      expect(typeof sent.startedAt).toBe('string');
      expect((sent.startedAt ?? '') <= probedAt).toBe(true);
      expect(state.ran).toEqual([]);
    });

    it('harness interleaving matrix cancels Add before dispatch when a newer forget settles during setup', async () => {
      state.mode = 'served';
      const plugin = { kind: 'plugin' as const, ...target };
      state.duringProbe = (): Promise<unknown> =>
        harnessRuntime.forgetItemHarnessInstalls(plugin);
      await expect(
        invoke(PLUGINS_CHANNELS.INSTALL_FOR_HARNESSES, WINDOW, {
          item: plugin,
          harnesses: ['claude'],
        }),
      ).resolves.toBeNull();
      expect(state.operations).toEqual([
        'core.catalog.plugin.harnessRecords.update',
      ]);
      expect(state.ran).toEqual([]);
    });

    it.each(
      CALLS.flatMap(([op, , call]) =>
        OUTAGES.map((mode) => [op, mode, call] as const),
      ),
    )(
      'a Remote Control bridge’s %s respects the daemon admission boundary on %s',
      async (op, mode, call) => {
        state.mode = mode;
        if (mode !== 'latched') {
          await expect(Promise.resolve(call(BRIDGE))).rejects.toMatchObject({
            payload: { kind: 'unavailable', details: { reason: mode } },
          });
          expect(state.ran).toEqual([]);
          expect(state.sent).toBe(mode === 'lease_lapsed' ? 1 : 0);
          return;
        }
        await expect(Promise.resolve(call(BRIDGE))).resolves.toMatchObject({
          success: false,
        });
        expect(state.ran).toEqual([
          op === 'installExternal' ? 'installExternal:source' : op,
        ]);
      },
    );

    it.each(
      CALLS.flatMap(([op, , call]) =>
        (['hostDeclined', 'hostUnattached', 'unadvertised'] as const).map(
          (mode) => [op, mode, call] as const,
        ),
      ),
    )(
      'a window’s %s still runs in main on a %s hand-back',
      async (op, mode, call) => {
        state.mode = mode;
        await expect(Promise.resolve(call(WINDOW))).resolves.toEqual({
          success: false,
          error: MAIN_RAN,
        });
        expect(state.ran).toEqual([op]);
        expect(state.sent).toBe(
          mode === 'hostDeclined' || mode === 'hostUnattached' ? 1 : 0,
        );
      },
    );

    it.each(
      CALLS.flatMap(([op, channel, call]) =>
        (['restart_required', 'recovery'] as const).map(
          (hold) => [op, hold, call, channel] as const,
        ),
      ),
    )(
      'a window’s %s refuses a latch held for %s with retry never',
      async (_op, hold, call, channel) => {
        state.mode = 'latched';
        state.hold = hold;
        const error: unknown = await Promise.resolve(call(WINDOW)).then(
          () => new Error('expected the write to refuse'),
          (cause: unknown) => cause,
        );
        expect(error).toMatchObject({
          message:
            "The background service needs the app to restart, so this change can't be made now.",
          payload: {
            kind: 'unavailable',
            details: { reason: 'latched' },
            retry: { kind: 'never' },
          },
        });
        // Only a restart reconnects, so a Try again would always fail.
        expect(
          JSON.parse(rejection.toIpcRejection(channel, error).message),
        ).toHaveProperty(
          'appError.code',
          'external.background_service_unavailable',
        );
        expect(state.ran).toEqual([]);
      },
    );

    it('a window refuses a daemon on another data folder with retry never', async () => {
      const run = outage.failClosedForSender(WINDOW.sender, () =>
        Promise.resolve('main'),
      );
      await expect(
        run({ daemonDeclined: false, outage: 'data_root_mismatch' }),
      ).rejects.toMatchObject({
        message:
          "The background service uses another data folder, so this change can't be made now.",
        payload: {
          kind: 'unavailable',
          details: { reason: 'data_root_mismatch' },
          retry: { kind: 'never' },
        },
      });
      const refused: unknown = await run({
        daemonDeclined: false,
        outage: 'data_root_mismatch',
      }).catch((cause: unknown) => cause);
      // Only a restart reconnects, so IPC presents the background service.
      expect(classification.readErrorClassification(refused)).toMatchObject({
        code: 'external.background_service_unavailable',
      });
      expect(
        JSON.parse(
          rejection.toIpcRejection(PLUGINS_CHANNELS.INSTALL_PLUGIN, refused)
            .message,
        ),
      ).toHaveProperty(
        'appError.code',
        'external.background_service_unavailable',
      );
      const bridge = outage.failClosedForSender(BRIDGE.sender, () =>
        Promise.resolve('main'),
      );
      await expect(
        bridge({ daemonDeclined: false, outage: 'data_root_mismatch' }),
      ).resolves.toBe('main');
    });

    describe('the Add dialog over a window’s add rejection (renderer session)', () => {
      let session: typeof AddSession;
      beforeAll(() => {
        session = jest.requireActual<typeof AddSession>(
          '../../../renderer/src/client/marketplace-source-add-session',
        );
      });

      /** What the renderer resolves from main's IPC rejection. */
      function received(error: unknown): {
        appError: Parameters<typeof AddSession.preSendAddRefusal>[0];
        operationFailure: Parameters<typeof AddSession.preSendAddRefusal>[1];
      } {
        return JSON.parse(
          rejection.toIpcRejection(PLUGINS_CHANNELS.ADD, error).message,
        ) as ReturnType<typeof received>;
      }

      async function addRejectedWith(error: Error): Promise<{
        added: AddSession.IpcMarketplaceSourceAddOptions;
        first: string | undefined;
        phases: string[];
      }> {
        const { appError, operationFailure } = received(error);
        const phases: string[] = [];
        const added: AddSession.IpcMarketplaceSourceAddOptions = {
          add: () => Promise.reject(error),
          list: () => Promise.resolve([]),
          upsert: () => undefined,
          operations: { acquire: () => () => undefined } as never,
          readSendRefusal: () =>
            session.preSendAddRefusal(appError, operationFailure),
        };
        const dialog = session.createIpcMarketplaceSourceAddSession(added);
        dialog.subscribe(() => phases.push(dialog.getSnapshot().phase));
        await dialog.submit('acme/market');
        const snapshot = dialog.getSnapshot();
        return {
          added,
          first: 'error' in snapshot ? snapshot.error : undefined,
          phases,
        };
      }

      it.each(OUTAGES)(
        'releases the source’s reservation when main refuses a window’s add on a %s outage before sending',
        async (mode) => {
          state.mode = mode;
          const refused = await Promise.resolve(
            invoke(PLUGINS_CHANNELS.ADD, WINDOW, 'acme/market'),
          ).then(
            () => new Error('expected the add to refuse'),
            (cause: unknown) =>
              cause instanceof Error ? cause : new Error(String(cause)),
          );
          expect(outage.isWriteOutage(refused)).toBe(true);
          expect(state.ran).toEqual([]);
          const { added, first, phases } = await addRejectedWith(refused);
          expect(phases.at(-1)).toBe('input');
          expect(phases).not.toContain('uncertain');
          expect(first).toBe(
            "The service didn't respond. It may be busy; try again in a moment.",
          );
          // Reopened after recovery, the same source can be added again.
          let adds = 0;
          const retry = session.createIpcMarketplaceSourceAddSession({
            ...added,
            add: () => {
              adds += 1;
              return Promise.resolve({ success: false, error: 'offline' });
            },
          });
          await retry.submit('acme/market');
          expect(adds).toBe(1);
          expect(retry.getSnapshot()).toMatchObject({
            phase: 'input',
            error: 'offline',
          });
        },
      );

      it('releases the reservation on a refusal held until restart', () => {
        const refused = outage.pluginWriteOutageError('data_root_mismatch');
        const { appError, operationFailure } = received(refused);
        expect(
          session.preSendAddRefusal(appError, operationFailure),
        ).toMatchObject({
          error: expect.stringContaining('Restart the app') as string,
        });
      });

      it('keeps the reservation when the add may have completed', async () => {
        const uncertain = new operationErrors.CanopyOperationError({
          kind: 'unavailable',
          message:
            'The plugin change may have completed. Refresh your plugins before trying again.',
          details: { idempotencyKey: 'key-1' },
          retry: { kind: 'same_idempotency_key' },
        });
        const { appError, operationFailure } = received(uncertain);
        expect(session.preSendAddRefusal(appError, operationFailure)).toBe(
          null,
        );
        const { added, phases } = await addRejectedWith(uncertain);
        expect(phases.at(-1)).toBe('uncertain');
        // Reopening keeps the source reserved until a read settles it.
        let adds = 0;
        const reopened = session.createIpcMarketplaceSourceAddSession({
          ...added,
          add: () => {
            adds += 1;
            return Promise.reject(uncertain);
          },
        });
        await reopened.submit('acme/market');
        expect(adds).toBe(0);
        expect(reopened.getSnapshot()).toMatchObject({
          phase: 'uncertain',
          error:
            'Another registration for this source is pending or needs verification.',
        });
      });

      it('keeps any refusal that names effects or an operation code as uncertain', () => {
        const refused = outage.pluginWriteOutageError('latched');
        const { appError, operationFailure } = received(refused);
        if (!operationFailure) throw new Error('expected an operation failure');
        expect(session.preSendAddRefusal(appError, operationFailure)).not.toBe(
          null,
        );
        expect(
          session.preSendAddRefusal(appError, {
            ...operationFailure,
            effects: 'unknown',
          }),
        ).toBe(null);
        expect(
          session.preSendAddRefusal(appError, {
            ...operationFailure,
            code: 'core.catalog.pluginMarketplace.unavailable' as never,
          }),
        ).toBe(null);
        expect(session.preSendAddRefusal(appError, undefined)).toBe(null);
        expect(
          session.preSendAddRefusal(appError, {
            ...operationFailure,
            retry: { kind: 'same_idempotency_key' },
          }),
        ).toBe(null);
      });
    });

    it.each(OUTAGES)(
      'a share or Bot import with no caller checks the session before installing (%s)',
      async (mode) => {
        state.mode = mode;
        if (mode !== 'latched') {
          const refusal = {
            payload: { kind: 'unavailable', details: { reason: mode } },
          };
          await expect(
            main.installPluginForImport({
              ...target,
              sourceUrl: 'https://github.com/acme/demo.git',
              remote: false,
            }),
          ).rejects.toMatchObject(refusal);
          await expect(
            main.installBuiltInPluginForImport({
              ...target,
              providers: ['claude'],
            }),
          ).rejects.toMatchObject(refusal);
          expect(state.ran).toEqual([]);
          expect(state.sent).toBe(mode === 'lease_lapsed' ? 2 : 0);
          return;
        }
        await expect(
          main.installPluginForImport({
            ...target,
            sourceUrl: 'https://github.com/acme/demo.git',
            remote: false,
          }),
        ).resolves.toEqual({ success: false, error: MAIN_RAN });
        await expect(
          main.installBuiltInPluginForImport({
            ...target,
            providers: ['claude'],
          }),
        ).resolves.toEqual({ success: false, error: MAIN_RAN });
        expect(state.ran).toEqual(['installExternal', 'installBuiltIn']);
        expect(state.sent).toBe(0);
      },
    );

    it.each(OUTAGES)(
      'main and agent marketplace callers keep their in-process path on a %s outage',
      async (mode) => {
        state.mode = mode;
        await expect(
          main.addMarketplaceForCaller('acme/market'),
        ).resolves.toEqual({ success: false, error: MAIN_RAN });
        await expect(
          main.updateMarketplaceForCaller(target.marketplaceId),
        ).resolves.toEqual({ success: false, error: MAIN_RAN });
        await expect(
          main.refreshMarketplacesForCaller('always'),
        ).resolves.toEqual({ success: false, error: MAIN_RAN });
        expect(state.ran).toEqual([
          'addMarketplace',
          'updateMarketplace',
          'refreshMarketplaces',
        ]);
      },
    );

    it('CAN-9911 A2: sends a share add to the daemon, and records it in main only when main runs the add', async () => {
      state.mode = 'hostDeclined';
      await expect(
        Promise.resolve(
          invoke(PLUGINS_CHANNELS.ADD, WINDOW, 'acme/market', SHARE_REF),
        ),
      ).resolves.toEqual({ success: false, error: MAIN_RAN });
      expect(state.sent).toBe(1);
      expect(state.params).toEqual([
        expect.objectContaining({ repo: 'acme/market', fromShare: SHARE_REF }),
      ]);
      // The hand-back's in-process add records the ref before it fetches.
      expect(state.ran).toEqual(['recordShare', 'addMarketplace']);
    });

    it('a first-time fromShare add keeps genuine publication failures and uncertain outcomes distinct from outages', async () => {
      // A daemon without the add's revision 3: main records, then adds.
      state.mode = 'unadvertised';
      const genuine = new Error('Plugin catalog changed during discovery.');
      state.shareRecordError = genuine;
      await expect(
        Promise.resolve(
          invoke(PLUGINS_CHANNELS.ADD, WINDOW, 'acme/market', SHARE_REF),
        ),
      ).rejects.toBe(genuine);
      const uncertain = new catalogStore.CatalogPublicationUncertainError(
        'The plugin catalog may have been saved.',
        'plugin_cache_index',
      );
      state.shareRecordError = uncertain;
      await expect(
        Promise.resolve(
          invoke(PLUGINS_CHANNELS.ADD, WINDOW, 'acme/market', SHARE_REF),
        ),
      ).rejects.toBe(uncertain);
      // An outage after something may have installed keeps the store's error.
      const wrapped = new catalogStore.CatalogPublicationError(
        new catalogStore.CatalogPublicationOutageError(
          'later outage',
          'latched',
        ),
        [{ document: 'plugin_cache_index', state: 'installed_uncertain' }],
      );
      state.shareRecordError = wrapped;
      await expect(
        Promise.resolve(
          invoke(PLUGINS_CHANNELS.ADD, WINDOW, 'acme/market', SHARE_REF),
        ),
      ).rejects.toBe(wrapped);
      expect(state.ran).toEqual([]);
      expect(state.sent).toBe(0);
    });
  });

  describe('CAN-9913 evict13: data-root mismatch and catalog cache route outage tagging', () => {
    it('daemon-catalog-cache-route tags pre-send outages on not_sent and leaves unadvertised and guard failures untagged', async () => {
      const pairParams: Parameters<
        CacheRoute.DaemonCatalogCacheRoute['publishPair']
      >[0] = {
        index: { version: 1, entries: {} },
        expected: null,
        roots: { data: '0'.repeat(64) },
      };
      const { createDaemonCatalogCacheRoute } = jest.requireActual<
        typeof CacheRoute
      >('../../lib/daemon-catalog-cache-route');
      const { markUnreachable } = jest.requireActual<{
        markUnreachable: (error: unknown, reason: string) => Error;
      }>('../../canopy-runtime/electron-daemon-connection');

      const latchedRoute = createDaemonCatalogCacheRoute({
        platform: 'win32',
        reachable: () => false,
      });
      await expect(latchedRoute.publishPair(pairParams)).resolves.toMatchObject(
        {
          kind: 'not_sent',
          outage: 'latched',
        },
      );

      const unreachableRoute = createDaemonCatalogCacheRoute({
        platform: 'win32',
        reachable: () => true,
        session: () =>
          Promise.reject(
            markUnreachable(new Error('host down'), 'host_unavailable'),
          ),
      });
      await expect(
        unreachableRoute.publishPair(pairParams),
      ).resolves.toMatchObject({
        kind: 'not_sent',
        outage: 'host_unavailable',
      });

      const unadvertisedRoute = createDaemonCatalogCacheRoute({
        platform: 'win32',
        reachable: () => true,
        session: () =>
          Promise.resolve({
            signal: new AbortController().signal,
            manifest: { has: () => false },
            query: () => Promise.reject(new Error('unused')),
            instruction: () => Promise.reject(new Error('unused')),
          } as unknown as CacheRoute.DaemonCatalogCacheClient),
      });
      const unadvertised = await unadvertisedRoute.publishPair(pairParams);
      expect(unadvertised.kind).toBe('not_sent');
      expect('outage' in unadvertised).toBe(false);

      const guardedRoute = createDaemonCatalogCacheRoute({
        platform: 'win32',
        reachable: () => true,
        session: () =>
          Promise.resolve({
            signal: new AbortController().signal,
            manifest: { has: () => true },
            query: () => Promise.reject(new Error('unused')),
            instruction: () => Promise.reject(new Error('unused')),
          } as unknown as CacheRoute.DaemonCatalogCacheClient),
      });
      const guarded = await guardedRoute.publishPair(pairParams, () => {
        throw new Error('catalog observation stale');
      });
      expect(guarded).toEqual({
        kind: 'not_sent',
        message: 'catalog observation stale',
      });
    });

    it.each([
      ['addMarketplace', PLUGINS_CHANNELS.ADD, ['acme/market']],
      ['removeMarketplace', PLUGINS_CHANNELS.REMOVE, [{ id: 'market' }]],
      ['updateMarketplace', PLUGINS_CHANNELS.UPDATE, ['market']],
      ['refreshMarketplaces', PLUGINS_CHANNELS.REFRESH, ['always']],
    ] as const)(
      'a window’s %s refuses a daemon on another data folder through the real route with retry never',
      async (_op, channel, args) => {
        const localHandlers = new Map<string, Handler>();
        const localRan: string[] = [];
        let localRefreshes = 0;
        let localResyncs = 0;
        let localPrunes = 0;
        let localRejection!: typeof Rejection;
        const isolatedModules = [
          '../../ipc/register',
          '../../remote-control/host/bridge-window',
          '../../canopy-runtime/electron-daemon-access',
          '../../canopy-runtime/electron-daemon-health',
          '../../lib/paths',
          '../../lib/preferences-store',
          '../plugin-service',
          '../harness-install-runtime',
          '../invocable-inventory-service',
        ];
        try {
          await jest.isolateModulesAsync(async () => {
            jest.doMock(isolatedModules[0], () => ({
              registerIpcHandler: (ch: string, fn: Handler): void => {
                localHandlers.set(ch, fn);
              },
            }));
            jest.doMock(isolatedModules[1], () => ({
              ...jest.requireActual<object>(isolatedModules[1]),
              resolveRemoteBridgeSender: (): null => null,
              listGoneRemoteBridgeIds: (): number[] => [],
            }));
            jest.doMock(isolatedModules[2], () => ({
              ...jest.requireActual<object>(isolatedModules[2]),
              getElectronDaemonFilesContext: (): Promise<object> =>
                Promise.resolve({
                  canonicalDataRoot: '/other/canopy-data',
                  authorityId: 'auth-1',
                }),
            }));
            jest.doMock(isolatedModules[3], () => ({
              ...jest.requireActual<object>(isolatedModules[3]),
              getElectronDaemonHealth: (): object => ({
                setConsumerEnabled: (): void => undefined,
                isLatched: (): boolean => false,
                getHold: (): string => 'none',
              }),
            }));
            jest.doMock(isolatedModules[4], () => ({
              ...jest.requireActual<object>(isolatedModules[4]),
              getDataDir: (): string => '/this/canopy-data',
              isSameDataRoot: (): Promise<boolean> => Promise.resolve(false),
            }));
            jest.doMock(isolatedModules[5], () => ({
              syncPreferencesFromAuthority: (): Promise<void> =>
                Promise.resolve(),
            }));
            const recordRan = (name: string) => (): Promise<object> => {
              localRan.push(name);
              return Promise.resolve({ success: false, error: MAIN_RAN });
            };
            jest.doMock(isolatedModules[6], () => ({
              ...jest.requireActual<object>(isolatedModules[6]),
              addMarketplace: recordRan('addMarketplace'),
              removeMarketplace: recordRan('removeMarketplace'),
              updateMarketplace: recordRan('updateMarketplace'),
              refreshMarketplaces: recordRan('refreshMarketplaces'),
              codexPinnedRemoveRefusal: (): Promise<undefined> =>
                Promise.resolve(undefined),
              codexPinnedMarketplaceNames: (): Promise<ReadonlySet<string>> =>
                Promise.resolve(new Set()),
              scheduleSelectionRefsPruneForMarketplace: (): void => {
                localPrunes += 1;
              },
            }));
            jest.doMock(isolatedModules[7], () => ({
              ...jest.requireActual<object>(isolatedModules[7]),
              resyncHarnessInstallsAfterUpdate: (): Promise<void> => {
                localResyncs += 1;
                return Promise.resolve();
              },
            }));
            jest.doMock(isolatedModules[8], () => ({
              ...jest.requireActual<object>(isolatedModules[8]),
              refreshInvocableInventoryAfterMutation: (): void => {
                localRefreshes += 1;
              },
            }));
            const isolatedHandlers = await import('../plugin-handlers');
            localRejection = jest.requireActual<typeof Rejection>(
              '../../ipc/app-error-rejection',
            );
            isolatedHandlers.registerPluginHandlers();
          });
          const fn = localHandlers.get(channel);
          if (!fn) throw new Error(`Missing handler ${channel}`);
          const refused: unknown = await Promise.resolve(
            fn(WINDOW, ...args),
          ).then(
            () => new Error('expected data_root_mismatch to refuse'),
            (cause: unknown) => cause,
          );
          expect(refused).toMatchObject({
            message:
              "The background service uses another data folder, so this change can't be made now.",
            payload: {
              kind: 'unavailable',
              details: { reason: 'data_root_mismatch' },
              retry: { kind: 'never' },
            },
          });
          expect(
            JSON.parse(localRejection.toIpcRejection(channel, refused).message),
          ).toHaveProperty(
            'appError.code',
            'external.background_service_unavailable',
          );
          expect(localRan).toEqual([]);
          expect(localRefreshes).toBe(0);
          expect(localResyncs).toBe(0);
          expect(localPrunes).toBe(0);
        } finally {
          for (const mod of isolatedModules) forgetDoMock(mod);
        }
      },
    );

    it.each([
      ['latched', 'external.service_unavailable', 'after_refresh', 0],
      // getElectronDaemonFilesContext rejects untagged, before any connection.
      ['host_unavailable', 'external.service_unavailable', 'after_refresh', 0],
      ['lease_lapsed', 'external.service_unavailable', 'after_refresh', 1],
      [
        'data_root_mismatch',
        'external.background_service_unavailable',
        'never',
        0,
      ],
    ] as const)(
      'a first-time fromShare add refuses a %s outage through the real share record, publication wrapper and default cache session',
      async (reason, expectedCode, expectedRetry, sends) => {
        const localHandlers = new Map<string, Handler>();
        let sent = 0;
        // Bound inside the isolate: the route's error class and data folder.
        let errors!: typeof Errors;
        let getDataDir!: () => string;
        let local!: {
          outage: typeof Outage;
          rejection: typeof Rejection;
          store: typeof CatalogStore;
        };
        const isolatedModules = [
          '../../ipc/register',
          '../../remote-control/host/bridge-window',
          '../../canopy-runtime/electron-daemon-access',
          '../../lib/daemon-catalog-cache-route',
          '../../lib/preferences-store',
          '../../lib/daemon-plugin-write-route',
          '../../lib/daemon-plugin-mutation-route',
        ];
        try {
          await jest.isolateModulesAsync(async () => {
            // Admit the writer first. Only the cache session below is down.
            jest.doMock(isolatedModules[6], pluginMutationPeer);
            // CAN-9911 A2: a daemon before the add's revision 3 leaves the
            // share's add to main, which records the ref first.
            jest.doMock(isolatedModules[5], () => {
              const actual = jest.requireActual<typeof Writes>(
                isolatedModules[5],
              );
              return {
                ...actual,
                daemonPluginWriteRoute: actual.createDaemonPluginWriteRoute({
                  platform: 'win32',
                  reachable: () => true,
                  onFallback: () => undefined,
                  session: () =>
                    Promise.resolve({
                      signal: new AbortController().signal,
                      manifest: {
                        has: (): boolean => true,
                        schemaRevisions: new Map(),
                      },
                    } as unknown as Writes.DaemonPluginWriteClient),
                }),
              };
            });
            jest.doMock(isolatedModules[0], () => ({
              registerIpcHandler: (ch: string, fn: Handler): void => {
                localHandlers.set(ch, fn);
              },
            }));
            jest.doMock(isolatedModules[1], () => ({
              ...jest.requireActual<object>(isolatedModules[1]),
              isRemoteBridgeSender: (sender: { id: number }): boolean =>
                sender.id === BRIDGE.sender.id,
              resolveRemoteBridgeSender: (sender: {
                id: number;
              }): string | null =>
                sender.id === BRIDGE.sender.id ? 'phone-1' : null,
              listGoneRemoteBridgeIds: (): number[] => [],
            }));
            jest.doMock(isolatedModules[2], () => ({
              ...jest.requireActual<object>(isolatedModules[2]),
              getElectronDaemonFilesContext: (): Promise<object> =>
                reason === 'host_unavailable'
                  ? Promise.reject(new Error('host setup failed'))
                  : Promise.resolve({
                      canonicalDataRoot:
                        reason === 'data_root_mismatch'
                          ? '/other/canopy-data'
                          : getDataDir(),
                      authorityId: 'auth-1',
                    }),
              getElectronDaemonConnections: (): object => ({
                get: (): Promise<object> =>
                  Promise.resolve({
                    client: {
                      signal: new AbortController().signal,
                      manifest: { has: (): boolean => true },
                      query: (): Promise<never> =>
                        Promise.reject(new Error('unused')),
                      instruction: (): Promise<never> => {
                        sent += 1;
                        return Promise.reject(
                          new errors.CanopyOperationError({
                            kind: 'not_found',
                            message: errors.DAEMON_LEASE_REQUIRED_MESSAGE,
                            retry: { kind: 'never' },
                          }),
                        );
                      },
                    },
                  }),
              }),
            }));
            // The real route and its default session, on a daemon platform.
            jest.doMock(isolatedModules[3], () => {
              const actual = jest.requireActual<typeof CacheRoute>(
                isolatedModules[3],
              );
              return {
                ...actual,
                daemonCatalogCacheRoute: actual.createDaemonCatalogCacheRoute({
                  platform: 'win32',
                  reachable: () => reason !== 'latched',
                }),
              };
            });
            jest.doMock(isolatedModules[4], () => ({
              syncPreferencesFromAuthority: (): Promise<void> =>
                Promise.resolve(),
            }));
            errors = jest.requireActual<typeof Errors>(
              '@canopy/core-runtime/runtime/errors',
            );
            ({ getDataDir } = jest.requireActual<{
              getDataDir: () => string;
            }>('../../lib/paths'));
            const isolatedHandlers = await import('../plugin-handlers');
            local = {
              outage: jest.requireActual<typeof Outage>(
                '../plugin-write-outage',
              ),
              rejection: jest.requireActual<typeof Rejection>(
                '../../ipc/app-error-rejection',
              ),
              store: jest.requireActual<typeof CatalogStore>(
                '../plugin-catalog-store',
              ),
            };
            isolatedHandlers.registerPluginHandlers();
          });
          const add = localHandlers.get(PLUGINS_CHANNELS.ADD);
          if (!add) throw new Error('Missing add handler');
          const settle = (event: typeof WINDOW): Promise<unknown> =>
            Promise.resolve(add(event, 'acme/market', SHARE_REF)).then(
              () => new Error('expected fromShare add to refuse'),
              (cause: unknown) => cause,
            );
          const refused = await settle(WINDOW);
          expect(refused).toMatchObject({
            payload: {
              kind: 'unavailable',
              details: { reason },
              retry: { kind: expectedRetry },
            },
          });
          expect(local.outage.isWriteOutage(refused)).toBe(true);
          expect(
            JSON.parse(
              local.rejection.toIpcRejection(PLUGINS_CHANNELS.ADD, refused)
                .message,
            ),
          ).toHaveProperty('appError.code', expectedCode);
          // A Remote Control bridge keeps the store's own publication error.
          const bridged = await settle(BRIDGE);
          expect(bridged).toBeInstanceOf(local.store.CatalogPublicationError);
          expect(
            (
              bridged as InstanceType<
                typeof CatalogStore.CatalogPublicationError
              >
            ).cause,
          ).toMatchObject({
            name: 'CatalogPublicationOutageError',
            outage: reason,
          });
          expect(local.outage.isWriteOutage(bridged)).toBe(false);
          expect(sent).toBe(sends * 2);
        } finally {
          for (const mod of isolatedModules) forgetDoMock(mod);
        }
      },
    );
  });
}
