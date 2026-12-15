import type * as Imports from '../../plugins/plugin-import-install';
import type * as Writes from '../../lib/daemon-plugin-write-route';
import { CORE_CATALOG_PLUGIN_WRITE_CODES } from '@canopy/protocol/canopy-core';

/** Standalone suite registered by the Bot sharing golden, without a new Jest slot. */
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
        // Backfill refreshes inventory once at the end of the provider batch.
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
}
