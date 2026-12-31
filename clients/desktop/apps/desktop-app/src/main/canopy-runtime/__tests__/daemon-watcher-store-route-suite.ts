import type * as Route from '../../lib/daemon-watcher-store-route';

const READ = 'core.initiatedWork.watcher.store.read';
const LEGACY = { revision: 'a'.repeat(64), raw: '{"version":1}' };
const CANONICAL = { revision: 'b'.repeat(64), rows: [{ id: 'c1' }] };
const CHANGED = { revision: 'c'.repeat(64), rows: [{ id: 'c2' }] };

interface FakeDaemon {
  readonly schemaRevisions?: ReadonlyMap<string, number>;
  canonical: typeof CANONICAL;
  readonly requests: Array<Record<string, unknown>>;
}

function fakeDaemon(revision?: number): FakeDaemon {
  return {
    ...(revision === undefined
      ? {}
      : { schemaRevisions: new Map([[READ, revision]]) }),
    canonical: CANONICAL,
    requests: [],
  };
}

function answer(
  daemon: FakeDaemon,
  params: Record<string, unknown>,
): Record<string, unknown> {
  daemon.requests.push(params);
  const { known } = params as {
    known?: { legacy?: string; canonical?: string };
  };
  if (known && (daemon.schemaRevisions?.get(READ) ?? 1) < 2)
    throw new Error('Unrecognized key: "known"');
  const unchanged = [
    ...(known?.legacy === LEGACY.revision ? ['legacy'] : []),
    ...(known?.canonical === daemon.canonical.revision ? ['canonical'] : []),
  ];
  return {
    ...(unchanged.includes('legacy') ? {} : { legacy: LEGACY }),
    ...(unchanged.includes('canonical') ? {} : { canonical: daemon.canonical }),
    ...(unchanged.length > 0 ? { unchanged } : {}),
  };
}

const MOCKED = [
  '../electron-daemon-access',
  '../electron-daemon-health',
  '../../pipelines/daemon-pipeline-owner',
];

async function loadRoute(connected: () => FakeDaemon): Promise<typeof Route> {
  let route: typeof Route | undefined;
  await jest.isolateModulesAsync(async () => {
    // The route only names the pipeline owner; loading it starts preferences.
    jest.doMock(
      '../../pipelines/daemon-pipeline-owner',
      (): Record<string, unknown> => ({}),
    );
    jest.doMock(
      '../electron-daemon-access',
      (): Record<string, unknown> => ({
        getElectronDaemonFilesContext: (): Promise<unknown> =>
          Promise.resolve({ authorityId: 'authority-1' }),
        getElectronDaemonConnections: (): Record<string, unknown> => ({
          get: (): Promise<unknown> => {
            const daemon = connected();
            return Promise.resolve({
              client: {
                manifest: { schemaRevisions: daemon.schemaRevisions },
                query: async (
                  _name: string,
                  params: Record<string, unknown>,
                ): Promise<unknown> => Promise.resolve(answer(daemon, params)),
              },
            });
          },
        }),
      }),
    );
    jest.doMock(
      '../electron-daemon-health',
      (): Record<string, unknown> => ({
        getElectronDaemonHealth: (): Record<string, unknown> => ({
          setConsumerEnabled: (): void => undefined,
        }),
      }),
    );
    jest.dontMock('../../lib/daemon-watcher-store-route');
    route = await import('../../lib/daemon-watcher-store-route');
  });
  if (!route) throw new Error('The watcher store route did not load');
  return route;
}

export function registerDaemonWatcherStoreRouteSuite(): void {
  describe('watcher store reads from core-daemon (CAN-11204)', () => {
    afterEach(() => {
      for (const path of MOCKED) jest.dontMock(path);
    });

    it('asks a revision 2 daemon only for the files that changed', async () => {
      const daemon = fakeDaemon(2);
      const { readWatcherStore } = await loadRoute(() => daemon);

      const full = { legacy: LEGACY, canonical: CANONICAL };
      expect(await readWatcherStore()).toEqual(full);
      expect(await readWatcherStore()).toEqual(full);
      daemon.canonical = CHANGED;
      expect(await readWatcherStore()).toEqual({
        legacy: LEGACY,
        canonical: CHANGED,
      });

      const known = {
        legacy: LEGACY.revision,
        canonical: CANONICAL.revision,
      };
      expect(daemon.requests).toEqual([
        { scope: 'both' },
        { scope: 'both', known },
        { scope: 'both', known },
      ]);
    });

    it('reads both files in full from an older daemon, also after a newer one', async () => {
      const newer = fakeDaemon(2);
      const older = fakeDaemon();
      let connected = newer;
      const { readWatcherStore } = await loadRoute(() => connected);
      await readWatcherStore();

      connected = older;
      const full = { legacy: LEGACY, canonical: CANONICAL };
      expect(await readWatcherStore()).toEqual(full);
      older.canonical = CHANGED;
      expect(await readWatcherStore()).toEqual({
        legacy: LEGACY,
        canonical: CHANGED,
      });
      expect(older.requests).toEqual([{ scope: 'both' }, { scope: 'both' }]);
    });
  });
}
