import type * as DaemonAccessModule from '../../canopy-runtime/electron-daemon-access';

type PreferenceSessions = ReturnType<
  typeof DaemonAccessModule.getElectronDaemonPreferenceSessions
>;

/**
 * Cuts what a preferences store holds on the shared daemon access module, for
 * goldens that load main's modules in isolated worlds (CAN-10063, CAN-10069).
 *
 * A world that loads the preferences store gets its daemon sessions through a
 * dynamic import that resolves after `jest.isolateModules` returns, so from
 * the shared registry. The store subscribes to daemon reach, which production
 * never unsubscribes (a process singleton), and awaits the first attach, which
 * never settles in a test. Both links keep the world's whole module graph
 * (hundreds of MB) until the file ends.
 *
 * Wrap the real sessions with `track` in the file's mock of
 * `canopy-runtime/electron-daemon-access`, and call `release` after each test.
 * While a test runs, the daemon path is unchanged: the reach listener is the
 * real one and `attempted` settles with the real outcome.
 */
export interface DaemonPreferenceLinks {
  track(sessions: PreferenceSessions): PreferenceSessions;
  release(): void;
}

export function createDaemonPreferenceLinks(): DaemonPreferenceLinks {
  const cuts = new Set<() => void>();
  function detachable<T>(source: Promise<T>): Promise<T> {
    let settle: {
      resolve: (value: T) => void;
      reject: (cause: unknown) => void;
    } | null = null;
    const own = new Promise<T>((resolve, reject) => {
      settle = { resolve, reject };
    });
    source.then(
      (value) => settle?.resolve(value),
      (cause: unknown) => settle?.reject(cause),
    );
    cuts.add(() => {
      settle = null;
    });
    return own;
  }
  return {
    track: (sessions) => ({
      ...sessions,
      attempted: detachable(sessions.attempted),
      onReached: (listener) => {
        const stop = sessions.onReached(listener);
        cuts.add(stop);
        return () => {
          cuts.delete(stop);
          stop();
        };
      },
    }),
    release: () => {
      for (const cut of cuts) cut();
      cuts.clear();
    },
  };
}
