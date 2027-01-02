import { z } from 'zod';
import { standIn } from '@canopy/core-runtime/platform/testing';
import { pluginMutationPeer } from './plugin-mutation-peer';
import { createHash, randomUUID } from 'node:crypto';
import type { PluginListResponse } from '@canopy/execution-engine/node/codex-runtime/generated/v2/PluginListResponse';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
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
  createDaemonInstalledItemUninstall,
  type DaemonInstalledItemUninstallOptions,
  type InstalledItemUninstallPreferences,
} from '../../../../../core-daemon/src/installed-item-uninstall';
import type { DaemonWorkspaceContextHeld } from '@canopy/core-runtime/node/workspace/daemon-workspace-context';
import { createInstalledItemHostChannel } from '../../../../../core-daemon/src/installed-item-host-channel';
import {
  CORE_CATALOG_PLUGIN_WRITE_CODES,
  type CatalogPluginHarnessRecordsUpdateResult,
  type InstalledItemHostRequestBody,
} from '@canopy/protocol/canopy-core';
import { harnessInstallItemKey } from '@canopy/protocol/plugins';
import type { PreferencesData } from '@canopy/protocol/preferences';
import { normalizePendingInstalledItemUninstalls } from '@canopy/desktop-shared/node/preferences/record-normalizers';
import { DEFAULT_PREFERENCES } from '@canopy/desktop-shared/node/preferences/defaults';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { createInstalledItemStatusService } from '@canopy/core-runtime/node/catalog/installed-items/installed-item-status-service';
import { installedItemSelectionRules } from '../../installed-items/installed-item-selection-rules';
import type * as PluginMutationRoute from '../../lib/daemon-plugin-mutation-route';
import type * as InstalledItemPolicy from '../../installed-items/installed-item-policy';
import type * as Mutations from '../plugin-mutation-queue';
import type * as MarketplaceScan from '@canopy/execution-engine/node/plugins/builtin-marketplace-scan';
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
import type * as Rejection from '../../ipc/app-error-rejection';
import type * as AddSession from '../../../renderer/src/client/marketplace-source-add-session';
import { PLUGINS_CHANNELS } from '@canopy/desktop-shared/constants/plugin-channels';
import type { ItemHarnessInstalls } from '@canopy/protocol';

const KeyedSchema = z.object({
  _meta: z.object({ idempotencyKey: z.string().optional() }).optional(),
});
const including = (...items: unknown[]): unknown =>
  expect.arrayContaining(items);

type Handler = (event: unknown, ...args: unknown[]) => unknown;
type Mode =
  | 'latched'
  | 'host_unavailable'
  | 'lease_lapsed'
  | 'hostDeclined'
  | 'hostUnattached'
  | 'unadvertised'
  | 'served'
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

const ISOLATED_LOAD_TIMEOUT_MS = 60_000;

function forgetDoMock(path: string): void {
  jest.doMock(path, emptyModule);
  jest.dontMock(path);
}

function codexListing(path: string): { listing: PluginListResponse } {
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

async function refusalOf(change: Promise<unknown>): Promise<unknown> {
  return change.then(
    () => new Error('expected a refusal'),
    (cause: unknown) => cause,
  );
}

const nextTurn = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));

const MARKETPLACE_CALLS = [
  ['addMarketplace', PLUGINS_CHANNELS.ADD, ['acme/market']],
  ['removeMarketplace', PLUGINS_CHANNELS.REMOVE, [{ id: 'market' }]],
  ['updateMarketplace', PLUGINS_CHANNELS.UPDATE, ['market']],
  ['refreshMarketplaces', PLUGINS_CHANNELS.REFRESH, ['always']],
] as const;
const CALLS: ReadonlyArray<readonly [string, string, readonly unknown[]]> = [
  [
    'installExternal',
    PLUGINS_CHANNELS.INSTALL_PLUGIN,
    ['market', 'demo', 'https://github.com/acme/demo.git'],
  ],
  [
    'installBuiltIn',
    PLUGINS_CHANNELS.INSTALL_BUILT_IN_PLUGIN,
    [{ ...target, providers: ['claude'] }],
  ],
  [
    'codexCompat.prepare',
    PLUGINS_CHANNELS.PREPARE_CODEX_COMPATIBILITY,
    ['market', 'demo'],
  ],
  [
    'codexCompat.setDisabled',
    PLUGINS_CHANNELS.SET_CODEX_COMPAT_DISABLED,
    ['market', 'demo', true],
  ],
  ...MARKETPLACE_CALLS,
];
const item = { kind: 'plugin' as const, ...target };
const other = { ...item, pluginName: 'other' };
const HARNESS_CALLS = [
  [
    'Add',
    PLUGINS_CHANNELS.INSTALL_FOR_HARNESSES,
    [{ item, harnesses: ['claude'], mode: 'add' }],
  ],
  [
    'Try again',
    PLUGINS_CHANNELS.RETRY_HARNESS_INSTALL,
    [{ item, harness: 'claude' }],
  ],
] as const;
const MARKETPLACE_REMOVAL = 'core.catalog.pluginMarketplace.remove';
const RECORD_WRITE = 'core.catalog.plugin.harnessRecords.update';
const HARNESS_WRITES = [
  'core.catalog.plugin.installForHarnesses',
  'core.catalog.plugin.retryHarnessInstall',
];
const INSTALLED = { harnesses: { claude: { status: 'installed' } } };
const UNAVAILABLE = { payload: { kind: 'unavailable' } };

const bridgeWindow = (): object => ({
  ...jest.requireActual<object>('../../remote-control/host/bridge-window'),
  isRemoteBridgeSender: (sender: { id: number }): boolean =>
    sender.id === BRIDGE.sender.id,
  resolveRemoteBridgeSender: (sender: { id: number }): string | null =>
    sender.id === BRIDGE.sender.id ? 'phone-1' : null,
  listGoneRemoteBridgeIds: (): number[] => [],
});

export function registerPluginIpcWriteOutageSuite(): void {
  describe('changing plugins over the real connection', () => {
    it.each([
      ['latched', 'external.service_unavailable', 'after_refresh'],
      ['host_unavailable', 'external.service_unavailable', 'after_refresh'],
      ['lease_lapsed', 'external.service_unavailable', 'after_refresh'],
      [
        'data_root_mismatch',
        'external.background_service_unavailable',
        'never',
      ],
    ] as const)(
      'refuses them when the service fails or uses another data folder (%s)',
      async (reason, code, retry) => {
        const real = new Map<string, Handler>();
        const elsewhere = reason === 'data_root_mismatch';
        let dataDir = (): string => '';
        let errors!: typeof Errors;
        const isolated = [
          '../../ipc/register',
          '../../remote-control/host/bridge-window',
          '../../canopy-runtime/electron-daemon-access',
          '../../lib/daemon-catalog-cache-route',
          '../../lib/preferences-store',
          '../../lib/daemon-plugin-write-route',
          '../../lib/daemon-plugin-mutation-route',
        ];
        await jest
          .isolateModulesAsync(async () => {
            jest.doMock(isolated[0], () => ({
              registerIpcHandler: (channel: string, handler: Handler): void => {
                real.set(channel, handler);
              },
            }));
            jest.doMock(isolated[1], bridgeWindow);
            jest.doMock(isolated[2], () => ({
              ...jest.requireActual<object>(isolated[2]),
              getElectronDaemonFilesContext: (): Promise<object> =>
                reason === 'host_unavailable'
                  ? Promise.reject(new Error('host setup failed'))
                  : Promise.resolve({
                      canonicalDataRoot: elsewhere
                        ? '/other/canopy-data'
                        : dataDir(),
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
                      instruction: (): Promise<never> =>
                        Promise.reject(
                          new errors.CanopyOperationError({
                            kind: 'not_found',
                            message: errors.DAEMON_LEASE_REQUIRED_MESSAGE,
                            retry: { kind: 'never' },
                          }),
                        ),
                    },
                  }),
              }),
            }));
            jest.doMock(isolated[3], () => {
              const actual = jest.requireActual<typeof CacheRoute>(isolated[3]);
              return {
                ...actual,
                daemonCatalogCacheRoute: actual.createDaemonCatalogCacheRoute({
                  platform: 'win32',
                  reachable: () => reason !== 'latched',
                }),
              };
            });
            jest.doMock(isolated[4], () => ({
              syncPreferencesFromAuthority: (): Promise<void> =>
                Promise.resolve(),
            }));
            if (!elsewhere)
              jest.doMock(isolated[5], () => {
                const actual = jest.requireActual<typeof Writes>(isolated[5]);
                return {
                  ...actual,
                  daemonPluginWriteRoute: actual.createDaemonPluginWriteRoute({
                    platform: 'win32',
                    reachable: () => true,
                    onFallback: () => undefined,
                    session: () =>
                      Promise.resolve(
                        standIn<Writes.DaemonPluginWriteClient>({
                          signal: new AbortController().signal,
                          manifest: {
                            has: (): boolean => true,
                            schemaRevisions: new Map(),
                          },
                        }),
                      ),
                  }),
                };
              });
            jest.doMock(isolated[6], pluginMutationPeer);
            errors = jest.requireActual<typeof Errors>(
              '@canopy/core-runtime/runtime/errors',
            );
            dataDir = jest.requireActual<{ getDataDir: () => string }>(
              '../../lib/paths',
            ).getDataDir;
            const { registerPluginHandlers } =
              await import('../plugin-handlers');
            const { toIpcRejection } = jest.requireActual<typeof Rejection>(
              '../../ipc/app-error-rejection',
            );
            registerPluginHandlers();
            const attempt = (
              event: typeof WINDOW,
              channel: string,
              args: readonly unknown[],
            ): Promise<unknown> =>
              refusalOf(Promise.resolve(real.get(channel)?.(event, ...args)));
            const share = ['acme/market', SHARE_REF];
            for (const [channel, args] of [
              [PLUGINS_CHANNELS.ADD, share] as const,
              ...(elsewhere
                ? MARKETPLACE_CALLS.map(
                    ([, name, values]) => [name, values] as const,
                  )
                : []),
            ]) {
              const refused = await attempt(WINDOW, channel, args);
              expect(refused).toMatchObject({
                payload: {
                  kind: 'unavailable',
                  details: { reason },
                  retry: { kind: retry },
                },
              });
              expect(
                JSON.parse(toIpcRejection(channel, refused).message),
              ).toHaveProperty('appError.code', code);
            }
            if (!elsewhere)
              await expect(
                attempt(BRIDGE, PLUGINS_CHANNELS.ADD, share),
              ).resolves.toMatchObject({
                cause: {
                  name: 'CatalogPublicationOutageError',
                  outage: reason,
                },
              });
          })
          .finally(() => isolated.forEach(forgetDoMock));
      },
      ISOLATED_LOAD_TIMEOUT_MS,
    );
  });

  describe('changing plugins through the background service', () => {
    const handlers = new Map<string, Handler>();
    let main: typeof Handlers;
    let outage: typeof Outage;
    let catalogStore: typeof CatalogStore;
    let rejection: typeof Rejection;
    let operationErrors: typeof Errors;
    let mutations: typeof Mutations;
    let harnessRuntime: typeof HarnessRuntime;
    interface State {
      mode: Mode;
      hold: string;
      ran: string[];
      followUps: string[];
      operations: string[];
      params: unknown[];
      receipts: Map<string, unknown>;
      journal: unknown[];
      shareRecordError: Error | null;
      duringForget: (() => Promise<unknown>) | null;
      duringSetUp: (() => Promise<unknown>) | null;
      duringInstall: (() => Promise<void>) | null;
      pruneCompletes: boolean;
      removal: object | null;
      repair: (() => Promise<void>) | null;
    }
    const fresh = (): State => ({
      mode: 'served',
      hold: 'none',
      ran: [],
      followUps: [],
      operations: [],
      params: [],
      receipts: new Map(),
      journal: [],
      shareRecordError: null,
      duringForget: null,
      duringSetUp: null,
      duringInstall: null,
      pruneCompletes: true,
      removal: null,
      repair: null,
    });
    let state = fresh();
    const cleanUps: (() => void)[] = [];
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

    async function answer(
      operation: string,
      params: unknown,
    ): Promise<unknown> {
      state.operations.push(operation);
      state.params.push(params);
      const recordWrite = operation === RECORD_WRITE;
      if (state.removal && operation === MARKETPLACE_REMOVAL)
        return state.removal;
      if (recordWrite && state.duringForget) {
        const { duringForget } = state;
        state.duringForget = null;
        await duringForget();
        return { removed: true };
      }
      const key = KeyedSchema.parse(params)._meta?.idempotencyKey;
      if (recordWrite && key !== undefined && state.receipts.has(key))
        return state.receipts.get(key);
      if (recordWrite && key !== undefined && state.mode === 'diskRefuses') {
        state.receipts.set(key, { removed: false });
        return { removed: false };
      }
      if (state.mode === 'served') {
        if (!HARNESS_WRITES.includes(operation)) return { removed: true };
        await state.duringInstall?.();
        const at = '2026-12-17T00:00:00.000Z';
        const claude = { status: 'installed', via: 'native', updatedAt: at };
        return {
          record: {
            version: 1,
            harnesses: { claude },
            createdAt: at,
            updatedAt: at,
          },
        };
      }
      const { CanopyOperationError, DAEMON_LEASE_REQUIRED_MESSAGE } =
        operationErrors;
      throw state.mode === 'lease_lapsed'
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
          });
    }

    beforeAll(() => {
      jest.isolateModules(() => {
        operationErrors = jest.requireActual<typeof Errors>(
          '@canopy/core-runtime/runtime/errors',
        );
        const { markUnreachable } = jest.requireActual<{
          markUnreachable: (error: unknown, reason: string) => Error;
        }>('../../canopy-runtime/electron-daemon-connection');
        jest.doMock(modules[1], bridgeWindow);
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
        const writes = jest.requireActual<typeof Writes>(modules[2]);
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
              : Promise.resolve(
                  standIn<Writes.DaemonPluginWriteClient>({
                    signal: new AbortController().signal,
                    manifest: {
                      has: (): boolean => state.mode !== 'unadvertised',
                      schemaRevisions: new Map([
                        ['core.catalog.plugin.installExternal', 3],
                        ['core.catalog.pluginMarketplace.add', 3],
                        ['core.catalog.plugin.installForHarnesses', 2],
                        ['core.catalog.plugin.retryHarnessInstall', 2],
                      ]),
                    },
                    instruction: answer,
                  }),
                ),
        });
        const ranInMain = (name: string) => (): Promise<object> => {
          state.ran.push(name);
          return Promise.resolve({ success: false, error: MAIN_RAN });
        };
        const followUp = (name: string) => (): Promise<void> => {
          state.followUps.push(name);
          return Promise.resolve();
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
          pruneSelectionRefsForRemovedMarketplace:
            async (): Promise<boolean> => {
              await followUp('prune')();
              return state.pruneCompletes;
            },
          recordSharedPluginRefs: (): Promise<void> => {
            if (state.shareRecordError)
              return Promise.reject(state.shareRecordError);
            state.ran.push('recordShare');
            return Promise.resolve();
          },
          loadMarketplacesForPresentation: (): Promise<object> => {
            state.ran.push('installExternal');
            return Promise.resolve({
              success: true,
              data: { marketplaces: [] },
            });
          },
        }));
        jest.doMock(modules[4], () => ({
          readPreferencesFileDetailed: (): Promise<object> =>
            Promise.resolve({
              authority: 'ok',
              preferences: { pendingInstalledItemUninstalls: state.journal },
            }),
          syncPreferencesFromAuthority: followUp('sync'),
        }));
        jest.doMock(modules[6], () => ({
          ...jest.requireActual<object>(modules[6]),
          restoreForRetry: (
            ...args: Parameters<typeof HarnessRuntime.restoreForRetry>
          ): Promise<void> =>
            state.repair
              ? state.repair()
              : harnessRuntime.restoreForRetry(...args),
          resyncHarnessInstallsAfterUpdate: followUp('resync'),
        }));
        jest.doMock(modules[7], () => ({
          ...jest.requireActual<object>(modules[7]),
          refreshInvocableInventoryAfterMutation: followUp('inventory'),
        }));
        jest.doMock(modules[8], () => ({
          confirmSetUpHarnesses: async (): Promise<object> => {
            await state.duringSetUp?.();
            return { confirmed: [], pending: [] };
          },
        }));
        jest.doMock(modules[9], () => ({
          notifyInstalledItemsChanged: (): void => undefined,
        }));
        jest.doMock(modules[10], pluginMutationPeer);
        mutations = jest.requireActual<typeof Mutations>(
          '../plugin-mutation-queue',
        );
        main = jest.requireActual<typeof Handlers>('../plugin-handlers');
        harnessRuntime = jest.requireActual<typeof HarnessRuntime>(modules[6]);
        outage = jest.requireActual<typeof Outage>('../plugin-write-outage');
        catalogStore = jest.requireActual<typeof CatalogStore>(
          '../plugin-catalog-store',
        );
        rejection = jest.requireActual<typeof Rejection>(
          '../../ipc/app-error-rejection',
        );
        main.registerPluginHandlers();
      });
    });
    beforeEach(() => {
      state = fresh();
    });
    afterEach(() => {
      for (const undo of cleanUps.splice(0)) undo();
    });
    afterAll(() => {
      for (const name of modules) forgetDoMock(name);
    });

    function invoke(
      channel: string,
      event: unknown,
      ...args: readonly unknown[]
    ): Promise<unknown> {
      return new Promise((resolve) => {
        const handler = handlers.get(channel);
        if (!handler) throw new Error(`Missing handler ${channel}`);
        resolve(handler(event, ...args));
      });
    }
    const change = (
      name: 'Add' | 'Try again',
      sender = WINDOW,
    ): Promise<unknown> => {
      const [, channel, args] = HARNESS_CALLS[name === 'Add' ? 0 : 1];
      return invoke(channel, sender, ...args);
    };
    const addSkill = (skill: object): Promise<unknown> =>
      invoke(PLUGINS_CHANNELS.INSTALL_FOR_HARNESSES, WINDOW, {
        item: skill,
        harnesses: ['claude'],
      });
    const skillNamed = (
      skillName: string,
    ): { kind: 'skill'; sourceId: string; skillName: string } => ({
      kind: 'skill',
      sourceId: 'custom',
      skillName,
    });

    it.each([
      ['latched', 'none'],
      ['host_unavailable', 'none'],
      ['lease_lapsed', 'none'],
      ['latched', 'restart_required'],
      ['latched', 'recovery'],
    ] as const)(
      'refuses every change a window makes while the service is out (%s, held for %s) and changes nothing itself',
      async (mode, hold) => {
        const held = hold !== 'none';
        for (const [name, channel, args] of [...CALLS, ...HARNESS_CALLS]) {
          state = { ...fresh(), mode, hold };
          const error = await refusalOf(invoke(channel, WINDOW, ...args));
          expect([name, error]).toMatchObject([
            name,
            {
              message: held
                ? "The background service needs the app to restart, so this change can't be made now."
                : 'The background service is unavailable. Try again.',
              payload: {
                kind: 'unavailable',
                details: { reason: mode },
                retry: held
                  ? { kind: 'never' }
                  : { kind: 'after_refresh', resource: 'core.catalog.source' },
              },
            },
          ]);
          expect(
            JSON.parse(rejection.toIpcRejection(channel, error).message),
          ).toHaveProperty(
            'appError.code',
            held
              ? 'external.background_service_unavailable'
              : 'external.service_unavailable',
          );
          expect([name, state.ran, state.followUps]).toEqual([name, [], []]);
        }
      },
    );

    it.each(['hostDeclined', 'hostUnattached', 'unadvertised'] as const)(
      'makes the change in the app when a running service hands it back (%s), except installs into other tools',
      async (mode) => {
        for (const [name, channel, args] of CALLS) {
          state = { ...fresh(), mode };
          await expect(invoke(channel, WINDOW, ...args)).resolves.toEqual({
            success: false,
            error: MAIN_RAN,
          });
          expect(state.ran).toEqual([name]);
        }
        state = { ...fresh(), mode };
        for (const [, channel, args] of HARNESS_CALLS)
          for (const sender of [WINDOW, BRIDGE])
            await expect(
              invoke(channel, sender, ...args),
            ).rejects.toMatchObject({
              payload: {
                kind: 'failed_precondition',
                code: CORE_CATALOG_PLUGIN_WRITE_CODES.hostUnattached,
              },
            });
        expect(state.ran).toEqual([]);
      },
    );

    it('lets Remote Control, imports and agents make the change in the app only while the service is latched, and Remote Control also when it uses another data folder', async () => {
      const imports = [
        (): Promise<unknown> =>
          main.installPluginForImport({
            ...target,
            sourceUrl: 'https://github.com/acme/demo.git',
            remote: false,
          }),
        (): Promise<unknown> =>
          main.installBuiltInPluginForImport({
            ...target,
            providers: ['claude'],
          }),
      ];
      for (const mode of [
        'latched',
        'host_unavailable',
        'lease_lapsed',
      ] as const) {
        state = { ...fresh(), mode };
        const attempts = [
          ...CALLS.map(
            ([, channel, args]) =>
              (): Promise<unknown> =>
                invoke(channel, BRIDGE, ...args),
          ),
          ...imports,
        ];
        for (const attempt of attempts)
          if (mode === 'latched')
            await expect(attempt()).resolves.toMatchObject({ success: false });
          else
            await expect(attempt()).rejects.toMatchObject({
              payload: { kind: 'unavailable', details: { reason: mode } },
            });
        expect(state.ran).toEqual(
          mode === 'latched'
            ? [
                ...CALLS.map(([name]) => name),
                'installExternal',
                'installBuiltIn',
              ]
            : [],
        );
        for (const [, channel, args] of HARNESS_CALLS)
          await expect(invoke(channel, BRIDGE, ...args)).rejects.toMatchObject(
            UNAVAILABLE,
          );
        state.ran = [];
        await main.addMarketplaceForCaller('acme/market');
        await main.updateMarketplaceForCaller(target.marketplaceId);
        await main.refreshMarketplacesForCaller('always');
        expect(state.ran).toEqual([
          'addMarketplace',
          'updateMarketplace',
          'refreshMarketplaces',
        ]);
      }
      const elsewhere = {
        daemonDeclined: false,
        outage: 'data_root_mismatch',
      } as const;
      const runFor = ({ sender }: typeof WINDOW): Promise<string> =>
        outage.failClosedForSender(sender, () => Promise.resolve('in the app'))(
          elsewhere,
        );
      await expect(runFor(BRIDGE)).resolves.toBe('in the app');
      await expect(runFor(WINDOW)).rejects.toMatchObject(UNAVAILABLE);
    });

    it('does not label an unadvertised or stale catalog write an outage', async (): Promise<void> => {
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
      const instruction = jest.fn();
      const publish = (
        advertised: boolean,
      ): ReturnType<CacheRoute.DaemonCatalogCacheRoute['publishPair']> =>
        createDaemonCatalogCacheRoute({
          platform: 'win32',
          reachable: (): boolean => true,
          session: (): Promise<CacheRoute.DaemonCatalogCacheClient> =>
            Promise.resolve(
              standIn<CacheRoute.DaemonCatalogCacheClient>({
                signal: new AbortController().signal,
                manifest: { has: (): boolean => advertised },
                instruction,
              }),
            ),
        }).publishPair(
          pairParams,
          advertised
            ? (): void => {
                throw new Error('catalog observation stale');
              }
            : undefined,
        );
      const unadvertised = await publish(false);
      expect(unadvertised.kind).toBe('not_sent');
      expect(unadvertised).not.toHaveProperty('outage');
      await expect(publish(true)).resolves.toEqual({
        kind: 'not_sent',
        message: 'catalog observation stale',
      });
      expect(instruction).not.toHaveBeenCalled();
    });

    it('records a share only when the app adds it, and reports a failed record as it happened', async () => {
      const addShare = (): Promise<unknown> =>
        invoke(PLUGINS_CHANNELS.ADD, WINDOW, 'acme/market', SHARE_REF);
      state.mode = 'hostDeclined';
      await expect(addShare()).resolves.toMatchObject({ error: MAIN_RAN });
      expect(state.params).toMatchObject([
        { repo: 'acme/market', fromShare: SHARE_REF },
      ]);
      expect(state.ran).toEqual(['recordShare', 'addMarketplace']);
      for (const failure of [
        new Error('Plugin catalog changed during discovery.'),
        new catalogStore.CatalogPublicationUncertainError(
          'The plugin catalog may have been saved.',
          'plugin_cache_index',
        ),
        new catalogStore.CatalogPublicationError(
          new catalogStore.CatalogPublicationOutageError('later', 'latched'),
          [{ document: 'plugin_cache_index', state: 'installed_uncertain' }],
        ),
      ]) {
        state = { ...fresh(), mode: 'unadvertised', shareRecordError: failure };
        await expect(addShare()).rejects.toBe(failure);
        expect(state.ran).toEqual([]);
      }
    });

    describe('the Add source dialog', () => {
      type Refusal = Parameters<typeof AddSession.preSendAddRefusal>;
      const sessions = jest.requireActual<typeof AddSession>(
        '../../../renderer/src/client/marketplace-source-add-session',
      );
      const received = (error: unknown): Refusal => {
        const { appError, operationFailure } = z
          .object({
            appError: z.custom<Refusal[0]>(),
            operationFailure: z.custom<Refusal[1]>(),
          })
          .parse(
            JSON.parse(
              rejection.toIpcRejection(PLUGINS_CHANNELS.ADD, error).message,
            ),
          );
        return [appError, operationFailure];
      };
      const addThenReopen = async (
        failure: unknown,
      ): Promise<{ first: object; adds: number; second: object }> => {
        const operations: { acquire: () => () => undefined } = {
          acquire: () => () => undefined,
        };
        const options: AddSession.IpcMarketplaceSourceAddOptions = {
          add: jest.fn().mockRejectedValue(failure),
          list: () => Promise.resolve([]),
          upsert: () => undefined,
          operations: standIn(operations),
          readSendRefusal: () =>
            sessions.preSendAddRefusal(...received(failure)),
        };
        const dialog = sessions.createIpcMarketplaceSourceAddSession(options);
        await dialog.submit('acme/market');
        let adds = 0;
        const reopened = sessions.createIpcMarketplaceSourceAddSession({
          ...options,
          add: () => {
            adds += 1;
            return Promise.resolve({ success: false, error: 'offline' });
          },
        });
        await reopened.submit('acme/market');
        return {
          first: dialog.getSnapshot(),
          adds,
          second: reopened.getSnapshot(),
        };
      };

      it('lets the source be added again after a refusal that sent nothing', async () => {
        state.mode = 'latched';
        const refused = await refusalOf(
          invoke(PLUGINS_CHANNELS.ADD, WINDOW, 'acme/market'),
        );
        await expect(addThenReopen(refused)).resolves.toMatchObject({
          first: {
            phase: 'input',
            error:
              "The service didn't respond. It may be busy; try again in a moment.",
          },
          adds: 1,
          second: { phase: 'input', error: 'offline' },
        });
        const restart = outage.pluginWriteOutageError('data_root_mismatch');
        expect(
          sessions.preSendAddRefusal(...received(restart))?.error,
        ).toContain('Restart the app');
      });

      it('never adds the source twice when the first add may have finished', async () => {
        const uncertain = new operationErrors.CanopyOperationError({
          kind: 'unavailable',
          message: 'The plugin change may have completed.',
          details: { idempotencyKey: 'key-1' },
          retry: { kind: 'same_idempotency_key' },
        });
        await expect(addThenReopen(uncertain)).resolves.toMatchObject({
          first: { phase: 'uncertain' },
          adds: 0,
          second: {
            phase: 'uncertain',
            error:
              'Another registration for this source is pending or needs verification.',
          },
        });
        const [appError, failure] = received(
          outage.pluginWriteOutageError('latched'),
        );
        if (!failure) throw new Error('expected an operation failure');
        for (const unclear of [
          undefined,
          { ...failure, effects: 'unknown' as const },
          standIn<typeof failure>({
            ...failure,
            code: 'core.catalog.pluginMarketplace.x',
          }),
          { ...failure, retry: { kind: 'same_idempotency_key' as const } },
        ])
          expect(sessions.preSendAddRefusal(appError, unclear)).toBeNull();
      });
    });

    describe('one change at a time', () => {
      const route = '../../lib/daemon-plugin-mutation-route';
      const actualRoute = (): typeof PluginMutationRoute =>
        jest.requireActual<typeof PluginMutationRoute>(route);

      it('installs through the service without naming a private path, and never replays a lost reply', async () => {
        const root = await mkdtemp(join(tmpdir(), 'codex-listed-'));
        expect(actualRoute().DAEMON_PLUGIN_MUTATION_PLATFORMS.win32).toBe(true);
        const runtime = '../../codex/runtime-service';
        const local = jest.fn();
        cleanUps.push(() => forgetDoMock(runtime));
        try {
          await mkdir(join(root, 'real'));
          await symlink(join(root, 'real'), join(root, 'alias'), 'junction');
          const manifests = [
            [
              join(root, 'alias', '.agents', 'plugins', 'api_marketplace.json'),
              join(root, 'real', '.agents', 'plugins', 'marketplace.json'),
            ],
            ['c:\\Catalog\\marketplace.json', 'C:/Catalog/marketplace.json'],
          ];
          await jest.isolateModulesAsync(async () => {
            jest.doMock(runtime, () => ({ getCodexRuntimeService: local }));
            const { installCodexPlugin, uninstallCodexPlugin } =
              await import('../codex-marketplace-service');
            const sent: PluginMutationRequest[] = [];
            await actualRoute().withPluginMutationTicket(
              (params) => {
                sent.push(params);
                if (
                  params.action === 'codex' &&
                  params.command.kind === 'uninstall'
                )
                  return Promise.reject(new Error('lost reply'));
                return Promise.resolve({
                  held: params.action !== 'release',
                  codexHost: true,
                  outcome: { kind: 'answered' },
                });
              },
              async () => {
                for (const [listed, wanted] of manifests)
                  await expect(
                    installCodexPlugin(
                      { marketplacePath: wanted, pluginName: 'linear' },
                      codexListing(listed),
                    ),
                  ).resolves.toMatchObject({ kind: 'answered' });
                await expect(
                  uninstallCodexPlugin('linear@local'),
                ).rejects.toThrow('lost reply');
                await expect(
                  uninstallCodexPlugin('linear@local', () =>
                    Promise.reject(new Error('stale')),
                  ),
                ).rejects.toThrow('stale');
              },
            );
            expect(local).not.toHaveBeenCalled();
            expect(sent).toMatchObject([
              { action: 'acquire' },
              ...manifests.map(([listed]) => ({
                command: {
                  kind: 'install',
                  marketplace: createHash('sha256')
                    .update(JSON.stringify(listed))
                    .digest('hex'),
                },
              })),
              { command: { kind: 'uninstall' } },
              { action: 'release' },
            ]);
            expect(new Set(sent.map(({ ticket }) => ticket)).size).toBe(1);
            expect(JSON.stringify(sent)).not.toMatch(/marketplace\.json/);
          });
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      });

      it('holds back another install of a plugin until an unknown outcome is settled', async () => {
        const events = '../../installed-items/installed-item-events';
        const store = '../plugin-catalog-store';
        cleanUps.push(() => [events, store].forEach(forgetDoMock));
        const notified = jest.fn();
        const settle = Promise.withResolvers<void>();
        const released = Promise.withResolvers<void>();
        await jest.isolateModulesAsync(async () => {
          jest.doMock(events, () => ({
            notifyInstalledItemsChanged: notified,
          }));
          jest.doMock(store, () => ({ notePluginCatalogEffects: jest.fn() }));
          const { installCodexPlugin, codexPluginInstallConflict } =
            await import('../codex-marketplace-service');
          const manifest = join(tmpdir(), 'marketplace.json');
          const result = await actualRoute().withPluginMutationTicket(
            async (params) => {
              if (params.action === 'release') released.resolve();
              if (params.action !== 'codex')
                return { held: params.action !== 'release', codexHost: true };
              if (params.command.kind !== 'settle')
                return {
                  held: true,
                  outcome: { kind: 'unknown', pending: true },
                };
              await settle.promise;
              return { held: true, outcome: { kind: 'answered' } };
            },
            () =>
              installCodexPlugin(
                { marketplacePath: manifest, pluginName: 'linear' },
                codexListing(manifest),
              ),
          );
          expect(result).toMatchObject({ kind: 'unknown' });
          expect(codexPluginInstallConflict('LINEAR')).not.toBeNull();
          expect(notified).not.toHaveBeenCalled();
          settle.resolve();
          await released.promise;
          await nextTurn();
          expect(codexPluginInstallConflict('linear')).toBeNull();
          expect(notified).toHaveBeenCalledTimes(1);
        });
      });

      it('starts no change without a current turn, and keeps a turn through one failed renewal', async () => {
        const { withPluginMutationTicket } = actualRoute();
        const write = jest.fn();
        for (const granted of [false, true])
          await expect(
            withPluginMutationTicket(
              ({ action }) =>
                Promise.resolve({ held: action === 'acquire' && granted }),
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
        expect(write).not.toHaveBeenCalled();
        jest.useFakeTimers();
        cleanUps.push(() => jest.useRealTimers());
        const sent: string[] = [];
        await withPluginMutationTicket(
          ({ action }) => {
            sent.push(action);
            return sent.length === 2
              ? Promise.reject(new Error('call deadline'))
              : Promise.resolve({ held: sent.length < 4 });
          },
          async () => {
            await jest.advanceTimersByTimeAsync(80_000);
          },
        );
        expect(sent).toEqual(['acquire', 'renew', 'renew', 'renew', 'release']);
      });

      it('runs a change made inside another in the same turn, and later work only after it ends, even when it fails', async () => {
        const events: string[] = [];
        const step = (name: string) => (): Promise<void> => {
          events.push(name);
          return Promise.resolve();
        };
        let later = Promise.resolve();
        await expect(
          mutations.runSerializedPluginMutation(async () => {
            later = mutations.enqueueDetachedPluginMutation(step('later'));
            mutations.afterPluginMutationSettled(() => events.push('ended'));
            await mutations.runSerializedPluginMutation(step('inside'));
            throw new Error('failed change');
          }),
        ).rejects.toThrow('failed change');
        await later;
        expect(events).toEqual(['inside', 'ended', 'later']);
      });

      it('lets at most 64 changes wait, each for a limited time', async () => {
        jest.useFakeTimers();
        const queue = new PluginMutationQueue();
        cleanUps.push(() => {
          queue.close();
          jest.useRealTimers();
        });
        const ask = (
          action: 'acquire' | 'release',
          ticket: string,
        ): Promise<{ held: boolean }> =>
          queue.request(
            'desktop',
            { action, ticket },
            new AbortController().signal,
          );
        await ask('acquire', 'owner');
        const waiting = Promise.all(
          Array.from({ length: 64 }, (_, i) =>
            refusalOf(ask('acquire', String(i))),
          ),
        );
        await expect(ask('acquire', 'overflow')).rejects.toMatchObject({
          payload: {
            kind: 'resource_exhausted',
            code: 'core.catalog.plugin.mutation.waiterCap',
            retry: { kind: 'same_request' },
          },
        });
        jest.setSystemTime(Date.now() + 600_001);
        await ask('release', 'owner');
        for (const refused of await waiting)
          expect(refused).toMatchObject({
            payload: {
              kind: 'deadline_exceeded',
              code: 'core.catalog.plugin.mutation.waitTimeout',
              retry: { kind: 'same_request' },
            },
          });
      });

      it(
        'changes no installed item while the service is unreachable, and never two at once across its restart',
        async () => {
          const root = await mkdtemp(join(tmpdir(), 'plugin-mutation-'));
          const access = '../../canopy-runtime/electron-daemon-access';
          const paths = '../../lib/paths';
          const { signal } = new AbortController();
          let queue = new PluginMutationQueue();
          let online = false;
          cleanUps.push(() => {
            queue.close();
            forgetDoMock(access);
            forgetDoMock(paths);
            jest.doMock(route, pluginMutationPeer);
          });
          try {
            await jest.isolateModulesAsync(async () => {
              jest.dontMock(route);
              jest.doMock(paths, () => ({
                ...jest.requireActual<object>(paths),
                getDataDir: (): string => root,
                isSameDataRoot: (a: string, b: string): Promise<boolean> =>
                  Promise.resolve(a === b),
              }));
              jest.doMock(access, () => ({
                ...jest.requireActual<object>(access),
                getElectronDaemonFilesContext: (): Promise<object> =>
                  online
                    ? Promise.resolve({
                        canonicalDataRoot: root,
                        authorityId: 'root',
                      })
                    : Promise.reject(new Error('offline')),
                getElectronDaemonConnections: (): object => ({
                  get: (): Promise<object> => {
                    const session = queue;
                    return Promise.resolve({
                      client: {
                        signal,
                        instruction: (
                          _name: string,
                          params: PluginMutationRequest,
                        ): Promise<{ held: boolean }> =>
                          session.request('desktop', params, signal),
                      },
                    });
                  },
                }),
              }));
              const validate = jest.fn();
              await expect(
                jest
                  .requireActual<typeof PluginService>('../plugin-service')
                  .setClaudeInstalledItemEnabled('demo', true, validate),
              ).rejects.toMatchObject({
                payload: {
                  code: 'core.catalog.plugin.mutation.daemonUnreachable',
                  retry: { kind: 'after_refresh' },
                },
              });
              expect(validate).not.toHaveBeenCalled();
              online = true;
              const { runDaemonPluginMutation } = actualRoute();
              const overlap = jest.fn(() => Promise.resolve('overlap'));
              await runDaemonPluginMutation(async () => {
                queue.close();
                queue = new PluginMutationQueue();
                await expect(runDaemonPluginMutation(overlap)).rejects.toThrow(
                  'previous plugin mutation',
                );
              });
              expect(overlap).not.toHaveBeenCalled();
              await expect(
                runDaemonPluginMutation(() => Promise.resolve('next')),
              ).resolves.toBe('next');
            });
          } finally {
            await rm(root, { recursive: true, force: true });
          }
        },
        ISOLATED_LOAD_TIMEOUT_MS,
      );
    });

    describe('while the person’s Claude settings file cannot be used', () => {
      const market = { id: 'market', plugins: [] };
      let home: string;
      let settings: string;
      let previous: string | undefined;

      beforeEach(async () => {
        home = await mkdtemp(join(tmpdir(), 'claude-'));
        settings = join(home, 'settings.json');
        previous = process.env.CLAUDE_CONFIG_DIR;
        process.env.CLAUDE_CONFIG_DIR = home;
      });
      afterEach(async () => {
        if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
        else process.env.CLAUDE_CONFIG_DIR = previous;
        await rm(home, { recursive: true, force: true });
      });

      if (process.platform !== 'win32')
        it(
          'still says which items are turned off when it is a socket',
          async () => {
            const server = createServer();
            try {
              await new Promise<void>((resolve, reject) => {
                server.once('error', reject);
                server.listen(settings, resolve);
              });
              await jest.isolateModulesAsync(async () => {
                const service =
                  jest.requireMock<typeof PluginService>('../plugin-service');
                jest
                  .spyOn(service, 'loadMarketplacesCacheOnly')
                  .mockResolvedValue({
                    success: true,
                    data: { version: 2, marketplaces: [], lastRefreshed: '' },
                  });
                const { readInstalledItemPolicy } = jest.requireActual<
                  typeof InstalledItemPolicy
                >('../../installed-items/installed-item-policy');
                await expect(
                  readInstalledItemPolicy(DEFAULT_PREFERENCES, {
                    askCodex: false,
                  }),
                ).resolves.toMatchObject({ disabledPluginRefs: [] });
                await expect(
                  service.readClaudeInstalledItemState(market, 'demo', []),
                ).rejects.toThrow("it isn't a regular file.");
              });
            } finally {
              await new Promise((resolve) => server.close(resolve));
            }
          },
          ISOLATED_LOAD_TIMEOUT_MS,
        );

      it(
        'turns no plugin on or off when it is too large, and still shows the choice in it',
        async () => {
          await writeFile(
            settings,
            JSON.stringify({ enabledPlugins: { 'demo@market': false } }).padEnd(
              8 * 1024 * 1024 + 1,
            ),
          );
          await jest.isolateModulesAsync(async () => {
            const createScan = jest.spyOn(
              jest.requireActual<typeof MarketplaceScan>(
                '@canopy/execution-engine/node/plugins/builtin-marketplace-scan',
              ),
              'createBuiltInMarketplaceScan',
            );
            const queue = jest.requireActual<typeof Mutations>(
              '../plugin-mutation-queue',
            );
            const service =
              jest.requireActual<typeof PluginService>('../plugin-service');
            const scan = createScan.mock.results[0];
            createScan.mockRestore();
            if (scan?.type !== 'return') throw new Error('No scanner');

            const validate = jest.fn();
            await expect(
              queue.runInDaemonHeldPluginMutation(() =>
                service.setClaudeInstalledItemEnabled(
                  'demo@market',
                  true,
                  validate,
                ),
              ),
            ).rejects.toThrow("it's larger than 8 MB.");
            expect(validate).not.toHaveBeenCalled();

            const state = (): Promise<unknown> =>
              service.readClaudeInstalledItemState(market, 'demo', [market]);
            await expect(state()).resolves.toEqual({ ids: [], enabled: true });
            await mkdir(join(home, 'plugins'));
            await writeFile(
              join(home, 'plugins', 'installed_plugins.json'),
              JSON.stringify({
                plugins: {
                  'demo@market': [{ scope: 'user', installPath: home }],
                },
              }),
            );
            await expect(state()).resolves.toEqual({
              ids: ['demo@market'],
              enabled: false,
            });
            await expect(
              scan.value.readClaudeBuiltInPluginInstallStatus(
                'demo',
                undefined,
                'market',
              ),
            ).resolves.toEqual({
              available: true,
              installed: true,
              enabled: false,
              version: undefined,
              installPath: home,
            });
          });
        },
        ISOLATED_LOAD_TIMEOUT_MS,
      );
    });

    describe('removing a marketplace', () => {
      const id = target.marketplaceId;
      const kept = { removed: false, alreadyAbsent: false, error: 'busy' };
      const answered = (marketplace: object | null): object => ({
        success: true,
        data: {
          marketplaceId: id,
          marketplace,
          removedProviders: ['claude'],
          providerOutcomes: {
            claude: { removed: true, alreadyAbsent: false },
            codex: marketplace ? kept : { removed: false, alreadyAbsent: true },
          },
        },
      });
      const remove = (answer: object, pruneCompletes: boolean): unknown => {
        state = { ...fresh(), removal: answer, pruneCompletes };
        return invoke(PLUGINS_CHANNELS.REMOVE, WINDOW, { id });
      };
      const pruned = (): boolean => state.followUps.includes('prune');

      it('says when a project still uses it, and finishes that when it is removed again', async () => {
        const removed = answered(null);
        const gone = {
          success: false,
          error: `Marketplace "${id}" not found.`,
        };
        await expect(remove(removed, false)).resolves.toMatchObject({
          ...removed,
          data: { selectionsIncomplete: true },
        });
        await expect(remove(gone, true)).resolves.toEqual(removed);
        expect(pruned()).toBe(true);
        await expect(remove(gone, true)).resolves.toEqual(gone);
        expect(pruned()).toBe(false);
      });

      it('leaves the saved choices alone when one provider keeps it', async () => {
        const partial = answered({ id });
        await expect(remove(partial, false)).resolves.toEqual(partial);
        expect(pruned()).toBe(false);
      });
    });

    async function forgetAsDaemon(): Promise<void> {
      const snapshotId = harnessRuntime.beginDaemonItemForget(item);
      try {
        const { removed } = await harnessRuntime.updateHarnessRecords({
          kind: 'forget',
          item,
          keep: [],
        });
        if (removed !== true) throw new Error('not removed');
        harnessRuntime.noteDaemonItemForgotten(item, Date.now());
      } finally {
        harnessRuntime.endDaemonItemForget(snapshotId, item);
      }
    }

    describe('uninstalling a plugin around an Add or Try again', () => {
      function installedItems(
        remove: () => Promise<void> = () => Promise.resolve(),
      ): ReturnType<typeof createInstalledItemStatusService> {
        let preferences = DEFAULT_PREFERENCES;
        let present = true;
        const unused = (): Promise<never> =>
          Promise.reject(new Error('unexpected provider call'));
        return createInstalledItemStatusService({
          selectionRules: installedItemSelectionRules,
          serialize: mutations.runSerializedPluginMutation,
          readPreferences: () => Promise.resolve(preferences),
          updatePreferences: async (update) => {
            const patch = await update(preferences);
            const receipts = normalizePendingInstalledItemUninstalls(
              patch.pendingInstalledItemUninstalls,
            );
            preferences = {
              ...preferences,
              ...patch,
              pendingInstalledItemUninstalls: receipts,
            };
            state.journal = [...receipts];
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
          prune: async () => {
            await forgetAsDaemon();
            return { companionsRemoved: [], companionsKept: [] };
          },
          publish: () => Promise.resolve(),
        });
      }
      const INCOMPLETE = { errors: [{ code: 'uninstall_incomplete' }] };

      it('blocks Try again, before it repairs anything, until an unconfirmed uninstall is finished', async () => {
        state.mode = 'latched';
        const service = installedItems();
        await expect(
          service.uninstall({ target: item }),
        ).resolves.toMatchObject(INCOMPLETE);
        state.mode = 'served';
        const repair = jest.fn(() => Promise.resolve());
        state.repair = repair;
        for (const sender of [WINDOW, BRIDGE])
          await expect(change('Try again', sender)).rejects.toMatchObject(
            UNAVAILABLE,
          );
        expect(repair).not.toHaveBeenCalled();
        expect(state.operations).toEqual([]);
        await service.uninstall({ target: item });
        await expect(change('Try again')).resolves.toMatchObject(INSTALLED);
        expect(repair).toHaveBeenCalledTimes(1);
      });

      it.each(['latched', 'diskRefuses'] as const)(
        'blocks an Add when an uninstall during its set-up is not confirmed (%s), until that uninstall is finished',
        async (failure) => {
          const service = installedItems();
          state.duringSetUp = async (): Promise<void> => {
            state.duringSetUp = null;
            state.mode = failure;
            await expect(
              service.uninstall({ target: item }),
            ).resolves.toMatchObject(INCOMPLETE);
            state.mode = 'served';
            state.receipts.clear();
          };
          for (let attempt = 0; attempt < 2; attempt += 1)
            await expect(change('Add')).rejects.toMatchObject(UNAVAILABLE);
          expect(state.operations).not.toContain(HARNESS_WRITES[0]);
          expect(state.journal).toHaveLength(1);
          await service.uninstall({ target: item });
          expect(state.journal).toEqual([]);
          await expect(change('Add')).resolves.toMatchObject(INSTALLED);
        },
      );

      it('blocks both while the saved list of unfinished uninstalls names the plugin, even if it appears midway', async () => {
        const naming = [
          { target: other, refs: [{ ...item, pluginName: 'DEMO' }] },
        ];
        for (const journal of [naming, [{ target: item, refs: [] }]]) {
          state.journal = journal;
          for (const name of ['Add', 'Try again'] as const)
            await expect(change(name)).rejects.toMatchObject(UNAVAILABLE);
        }
        const recover = (): Promise<void> => {
          state.journal = naming;
          return Promise.resolve();
        };
        state.duringSetUp = recover;
        state.repair = recover;
        for (const name of ['Add', 'Try again'] as const) {
          state.journal = [];
          await expect(change(name)).rejects.toMatchObject(UNAVAILABLE);
        }
        expect(state.operations).toEqual([]);
        state.duringSetUp = null;
        state.journal = [{ target: other, refs: [other] }];
        await expect(change('Add')).resolves.toMatchObject(INSTALLED);
      });

      it.each([
        ['Add', 'its set-up'],
        ['Add', 'an earlier queued write'],
        ['Try again', 'an earlier queued write'],
      ] as const)(
        'cancels %s when the plugin is uninstalled during %s',
        async (name, moment) => {
          const uninstall = (): Promise<unknown> =>
            harnessRuntime.forgetItemHarnessInstalls(item);
          const repair = jest.fn(() => Promise.resolve());
          state.repair = repair;
          if (moment === 'its set-up') state.duringSetUp = uninstall;
          else {
            state.mode = 'latched';
            await harnessRuntime.releasePluginCompanionLinks(other);
            state.mode = 'served';
            state.duringForget = uninstall;
          }
          const outcome = change(name);
          if (name === 'Add') await expect(outcome).resolves.toBeNull();
          else await expect(outcome).rejects.toThrow();
          expect(repair).not.toHaveBeenCalled();
          expect(state.operations).toContain(RECORD_WRITE);
          if (name === 'Add' && moment === 'an earlier queued write')
            expect(state.params).toMatchObject([
              {
                change: { kind: 'releaseLinks', item: { pluginName: 'other' } },
              },
              { change: { kind: 'forget', item } },
            ]);
          expect(state.operations).not.toEqual(
            expect.arrayContaining([
              expect.stringMatching(/Harness(es|Install)$/),
            ]),
          );
        },
      );

      it.each(['Add', 'Try again'] as const)(
        'keeps an uninstall waiting for the reply to %s, so the later choice wins',
        async (name) => {
          const entered = Promise.withResolvers<void>();
          const release = Promise.withResolvers<void>();
          state.duringInstall = (): Promise<void> => {
            entered.resolve();
            return release.promise;
          };
          const pending = change(name, BRIDGE);
          await entered.promise;
          const removal = installedItems().uninstall({ target: item });
          await nextTurn();
          expect(state.operations).toHaveLength(1);
          expect(state.journal).toEqual([]);
          release.resolve();
          await pending;
          await expect(removal).resolves.toMatchObject({ removed: [item] });
          expect(state.params.at(-1)).toMatchObject({
            change: { kind: 'forget' },
          });
        },
      );

      it('adds the plugin again when Add is chosen while its removal is still running', async () => {
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const removal = installedItems(() => {
          entered.resolve();
          return release.promise;
        }).uninstall({ target: item });
        await entered.promise;
        expect(state.journal).toHaveLength(1);
        const pending = change('Add');
        release.resolve();
        await expect(removal).resolves.toMatchObject({ removed: [item] });
        await expect(pending).resolves.toMatchObject(INSTALLED);
        expect(state.operations.slice(0, 2)).toEqual([
          RECORD_WRITE,
          HARNESS_WRITES[0],
        ]);
      });

      it('sends a removal the disk refused as a new write, so Add works once the disk recovers', async () => {
        const skill = skillNamed('refused-notes');
        const keys = (): (string | undefined)[] =>
          state.params.map(
            (params) => KeyedSchema.parse(params)._meta?.idempotencyKey,
          );
        state.mode = 'diskRefuses';
        await harnessRuntime.forgetItemHarnessInstalls(skill);
        expect(harnessRuntime.harnessForgetQueued(skill)).toBe(true);
        state.mode = 'served';
        await expect(addSkill(skill)).resolves.toMatchObject(INSTALLED);
        expect(new Set(keys().slice(0, 4)).size).toBe(4);
        expect(state.params.at(-2)).toMatchObject({
          change: { kind: 'forget', item: skill, keep: [] },
        });
        expect(state.operations.at(-1)).toBe(HARNESS_WRITES[0]);
        expect(harnessRuntime.harnessForgetQueued(skill)).toBe(false);
      });

      function holdClock(step: () => number): { wall: number } {
        const clock = { wall: Date.now() };
        let monotonic = performance.now();
        const timers = jest.requireActual<typeof TimersPromises>(
          'node:timers/promises',
        );
        const spies = [
          jest.spyOn(Date, 'now').mockImplementation(() => clock.wall),
          jest.spyOn(performance, 'now').mockImplementation(() => monotonic),
          jest
            .spyOn(timers, 'setTimeout')
            .mockImplementation(async (ms?: number): Promise<undefined> => {
              monotonic += ms ?? 0;
              clock.wall += step();
              await nextTurn();
              return undefined;
            }),
        ];
        cleanUps.push(() => spies.forEach((spy) => spy.mockRestore()));
        return clock;
      }

      it.each([
        ['runs on', [1]],
        ['stops', []],
        ['steps back', [-50]],
      ] as const)(
        'dates a reinstall after the uninstall it follows when the clock %s',
        async (name, steps) => {
          const skill = skillNamed(`reinstall ${name}`);
          const ticks: number[] = [...steps];
          const clock = holdClock(() => ticks.shift() ?? 0);
          const entered = Promise.withResolvers<void>();
          const release = Promise.withResolvers<void>();
          state.duringForget = (): Promise<void> => {
            entered.resolve();
            return release.promise;
          };
          const removal = harnessRuntime.forgetItemHarnessInstalls(skill);
          await entered.promise;
          const reinstall = addSkill(skill);
          await nextTurn();
          expect(state.operations).toEqual([RECORD_WRITE]);
          clock.wall += 5;
          const uninstalledAt = clock.wall;
          release.resolve();
          await removal;
          await expect(reinstall).resolves.toMatchObject(INSTALLED);
          clock.wall = uninstalledAt;
          await addSkill(skill);
          const after = new Date(uninstalledAt + 1).toISOString();
          expect(state.params).toMatchObject([
            { change: { kind: 'forget' } },
            { startedAt: after },
            { startedAt: after },
          ]);
        },
      );

      it('does not bring back a companion copy uninstalled during the set-up of its reinstalled plugin', async () => {
        const parent = skillNamed('parent-rollback');
        const clock = holdClock(() => 1);
        const uninstalledAt = clock.wall;
        await harnessRuntime.forgetItemHarnessInstalls(parent);
        clock.wall = uninstalledAt - 50;
        const stamps: string[] = [];
        await harnessRuntime.runHarnessAdd(
          parent,
          async () => {
            clock.wall = uninstalledAt - 20;
            await harnessRuntime.forgetItemHarnessInstalls(
              skillNamed('copy-rollback'),
            );
          },
          (_prepared, startedAt, admittedAt) => {
            stamps.push(startedAt, admittedAt);
            return Promise.resolve(null);
          },
        );
        expect(stamps).toEqual(
          [uninstalledAt + 1, uninstalledAt - 50].map((at) =>
            new Date(at).toISOString(),
          ),
        );
      });

      describe('with a companion copy, when the disk fails partway', () => {
        const copy = { ...item, pluginName: 'copy' };
        const parentKey = harnessInstallItemKey(item);
        const copyKey = harnessInstallItemKey(copy);
        const records = 'plugin-harness-installs.json';
        const links = 'plugin-stand-ins.json';

        type Uninstall = (
          companions?: readonly (typeof item)[],
        ) => Promise<unknown>;

        function answerAsApp(body: InstalledItemHostRequestBody): unknown {
          if (body.kind === 'inventoryRead')
            return body.read.mode === 'installConflict'
              ? { message: null }
              : { records: [], marketplaces: [], deviceServerIds: [] };
          if (body.kind !== 'companionState') return null;
          const { state: step } = body;
          if (step.mode === 'rollbackAdmit') throw new Error('unexpected');
          if (step.mode === 'admit')
            return {
              admit: harnessRuntime.admitDaemonCompanionRemoval(
                step.snapshotId,
                step.copy,
              ),
            };
          if (step.item.kind !== 'plugin') throw new Error('unexpected');
          if (step.mode === 'begin')
            return {
              snapshotId: harnessRuntime.beginDaemonItemForget(step.item),
            };
          if (step.mode === 'forgotten')
            harnessRuntime.noteDaemonItemForgotten(step.item, step.repliedAt);
          else harnessRuntime.endDaemonItemForget(step.snapshotId, step.item);
          return null;
        }

        function backgroundUninstall(
          options: Pick<
            DaemonInstalledItemUninstallOptions,
            'harnessRecords' | 'readHarnessRecords'
          >,
          installedPlugins: () => Promise<unknown[]>,
          saveFails: boolean,
        ): Uninstall {
          let preferences: PreferencesData = DEFAULT_PREFERENCES;
          const service = createDaemonInstalledItemUninstall({
            ...options,
            dataRoot: 'catalog',
            workspaceContext: () => ({
              hold: <T>(
                work: (held: DaemonWorkspaceContextHeld) => Promise<T>,
              ): Promise<T> =>
                work({
                  snapshot: {
                    context: { kind: 'personal' },
                    revision: 1,
                    organizations: [],
                    accountEpoch: 1,
                  },
                  instanceId: 'core-1',
                  accountId: null,
                  organizationProjectsAvailable: false,
                }),
            }),
            preferences: () => ({
              readTyped: (): ReturnType<
                InstalledItemUninstallPreferences['readTyped']
              > => Promise.resolve({ preferences, authority: 'ok' }),
              updateTyped: (
                update,
              ): ReturnType<
                InstalledItemUninstallPreferences['updateTyped']
              > => {
                const previous = preferences;
                const next = { ...previous, ...update(previous) };
                const receipts = normalizePendingInstalledItemUninstalls(
                  next.pendingInstalledItemUninstalls,
                );
                if (saveFails && receipts.some(({ refs }) => refs.length > 1))
                  return Promise.reject(new Error('authority unavailable'));
                preferences = {
                  ...next,
                  pendingInstalledItemUninstalls: receipts,
                };
                state.journal = [...receipts];
                return Promise.resolve({ previous, next: preferences });
              },
            }),
            slot: {
              run: (operation) => operation(),
              codex: () => Promise.reject(new Error('unexpected')),
            },
            claudeLauncher: () => undefined,
            skillInstallState: () => undefined,
            channel: {
              ...createInstalledItemHostChannel(),
              request: (_initiator, body) =>
                body.kind === 'inventoryRead' && body.read.mode === 'pluginRefs'
                  ? installedPlugins()
                  : Promise.resolve(answerAsApp(body)),
            },
            log: () => undefined,
          });
          cleanUps.push(() => service.close());
          return (companions) =>
            Promise.resolve(
              service.module.handlers.instructions[
                'core.catalog.installedItems.uninstall'
              ](
                {
                  request: { target: item, companions },
                  initiator: 'main',
                  admission: {
                    admissionId: randomUUID(),
                    accountId: null,
                    scope: null,
                    strictRevision: false,
                    recheck: false,
                  },
                },
                {
                  requestId: 'uninstall-1',
                  caller: {
                    principalId: 'local-desktop-user',
                    clientInstanceId: 'electron-main:installed-items',
                    authorityId: 'local-desktop',
                    interfaceKind: 'desktop',
                    grants: [],
                  },
                  metadata: {},
                  signal: new AbortController().signal,
                },
              ),
            );
        }

        async function uninstallHalfway(
          linkOwner: string,
          {
            linksUnreadable = false,
            pluginsUnreadable = false,
            saveFails = false,
          } = {},
        ): Promise<{
          journals: unknown[];
          read: () => Promise<Record<string, ItemHarnessInstalls>>;
          linked: () => unknown;
          restartAndFinish: () => Promise<unknown>;
        }> {
          const now = new Date().toISOString();
          const claude = { status: 'installed', via: 'native', updatedAt: now };
          const record = {
            version: 1,
            createdAt: now,
            updatedAt: now,
            harnesses: { claude },
          };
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
                [linkOwner]: {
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
          const disk: NonNullable<
            DaemonPluginHarnessInstallHostOptions['disk']
          > = {
            withWriteLock: (_file, work) => work(),
            readText: (file) => Promise.resolve(files[basename(file)]),
            writeText: (file, text) => {
              if (refuse && basename(file) === links)
                return Promise.reject(new Error('injected failure'));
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
          const readRecords = jest.fn(() => store.read());
          if (linksUnreadable)
            readRecords.mockRejectedValueOnce(new Error('links unreadable'));
          const installedPlugins = jest.fn((): Promise<never[]> =>
            Promise.resolve([]),
          );
          if (pluginsUnreadable)
            installedPlugins.mockRejectedValueOnce(
              new Error('inventory unavailable'),
            );
          const uninstall = backgroundUninstall(
            {
              harnessRecords: () => ({
                updateHarnessRecords: (
                  change,
                ): Promise<CatalogPluginHarnessRecordsUpdateResult> => {
                  journals.push(structuredClone(state.journal));
                  return daemon.updateHarnessRecords(change);
                },
              }),
              readHarnessRecords: readRecords,
            },
            installedPlugins,
            saveFails,
          );
          await expect(uninstall([copy])).resolves.toMatchObject({
            errors: including(
              expect.objectContaining({ code: 'uninstall_incomplete' }),
            ),
          });
          return {
            journals,
            read: () => store.read(),
            linked: (): unknown => JSON.parse(files[links]),
            restartAndFinish: () => {
              refuse = false;
              daemon = host();
              return uninstall();
            },
          };
        }

        it('finishes removing the copy on the next try, and blocks adding it until then', async () => {
          const left = await uninstallHalfway(copyKey);
          const after = await left.read();
          expect(after[copyKey]).toBeUndefined();
          expect(after[parentKey]?.companions).toBeUndefined();
          expect(left.linked()).toHaveProperty(['items', copyKey]);
          expect(left.journals[0]).toMatchObject([
            { target: item, refs: [item, copy] },
          ]);
          expect(state.journal).toEqual(left.journals[0]);
          await expect(
            harnessRuntime.assertHarnessAddAllowed(copy),
          ).rejects.toMatchObject(UNAVAILABLE);
          await expect(left.restartAndFinish()).resolves.toMatchObject({
            errors: [],
          });
          expect(left.linked()).not.toHaveProperty(['items', copyKey]);
          expect(state.journal).toEqual([]);
        });

        it.each([
          ['which plugins are installed', { pluginsUnreadable: true }],
          ['the install records', { linksUnreadable: true }],
        ])(
          'remembers across a restart that the copy was kept because %s could not be read',
          async (_what, unreadable) => {
            const left = await uninstallHalfway(parentKey, unreadable);
            const kept = (await left.read())[parentKey];
            expect(kept?.companions).toHaveLength(1);
            expect(kept?.harnesses).toEqual({});
            await left.restartAndFinish();
            expect((await left.read())[parentKey]?.companions).toEqual(
              kept?.companions,
            );
            expect(left.linked()).not.toHaveProperty(['items', parentKey]);
            expect(state.journal).toEqual([]);
          },
        );

        it('removes nothing when the uninstall itself cannot be saved', async () => {
          const left = await uninstallHalfway(copyKey, { saveFails: true });
          expect(state.journal).toEqual([{ target: item, refs: [item] }]);
          expect(left.journals).toEqual([]);
          expect((await left.read())[copyKey]).toBeDefined();
        });
      });
    });
  });
}
