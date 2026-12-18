import type * as Writes from '../../lib/daemon-plugin-write-route';
import type * as CacheRoute from '../../lib/daemon-catalog-cache-route';
import type * as DaemonHealth from '../../canopy-runtime/electron-daemon-health';
import type * as CatalogStore from '../plugin-catalog-store';
import type * as Handlers from '../plugin-handlers';
import type * as Outage from '../plugin-write-outage';
import type * as Errors from '@canopy/core-runtime/runtime/errors';
import type * as Classification from '@canopy/protocol/app-errors/classification';
import type * as Rejection from '../../ipc/app-error-rejection';
import type * as AddSession from '../../../renderer/src/client/marketplace-source-add-session';
import { PLUGINS_CHANNELS } from '@canopy/desktop-shared/constants/plugin-channels';
import { CORE_CATALOG_PLUGIN_WRITE_CODES } from '@canopy/protocol/canopy-core';

type Handler = (event: unknown, ...args: unknown[]) => unknown;
type Mode =
  | 'latched'
  | 'host_unavailable'
  | 'lease_lapsed'
  | 'hostDeclined'
  | 'hostUnattached'
  | 'unadvertised';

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

/**
 * CAN-9913 evict10 R2 + evict13: registered by the watcher authorization golden
 * without a new Jest slot. Drives main's plugins IPC writes for
 * installExternal, installBuiltIn, codexCompat.* and marketplace
 * add/remove/update/refresh over the real plugin write route.
 */
export function registerPluginIpcWriteOutageSuite(): void {
  describe('CAN-9913 evict10/evict13: plugins IPC writes fail closed for this computer’s windows', () => {
    const handlers = new Map<string, Handler>();
    let main: typeof Handlers;
    let outage: typeof Outage;
    let catalogStore: typeof CatalogStore;
    let classification: typeof Classification;
    let rejection: typeof Rejection;
    let operationErrors: typeof Errors;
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
                    ]),
                  },
                  instruction: (
                    _operation: string,
                    params: unknown,
                  ): Promise<unknown> => {
                    state.sent += 1;
                    state.params.push(params);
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
        jest.doMock(modules[1], () => ({
          ...jest.requireActual<object>(modules[1]),
          isRemoteBridgeSender: (sender: { id: number }): boolean =>
            sender.id === BRIDGE.sender.id,
          resolveRemoteBridgeSender: (sender: { id: number }): string | null =>
            sender.id === BRIDGE.sender.id ? 'phone-1' : null,
          listGoneRemoteBridgeIds: (): number[] => [],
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
        // only need the codexCompat save's sync.
        jest.doMock(modules[4], () => ({
          syncPreferencesFromAuthority: (): Promise<void> => {
            state.syncs += 1;
            return Promise.resolve();
          },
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
        jest.doMock(modules[6], () => ({
          ...jest.requireActual<object>(modules[6]),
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
        main = jest.requireActual<typeof Handlers>('../plugin-handlers');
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

    it.each(
      CALLS.flatMap(([op, , call]) =>
        OUTAGES.map((mode) => [op, mode, call] as const),
      ),
    )(
      'a Remote Control bridge’s %s keeps its in-process path on a %s outage',
      async (op, mode, call) => {
        state.mode = mode;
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
      'a share or Bot import with no caller keeps its in-process install on a %s outage',
      async (mode) => {
        state.mode = mode;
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
        // A lapsed lease is the daemon's refusal of both sends.
        expect(state.sent).toBe(mode === 'lease_lapsed' ? 2 : 0);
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
        ];
        try {
          await jest.isolateModulesAsync(async () => {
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
