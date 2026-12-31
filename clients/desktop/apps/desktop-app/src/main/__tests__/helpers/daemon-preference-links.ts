import type * as DaemonAccessModule from '../../canopy-runtime/electron-daemon-access';

type PreferenceSessions = ReturnType<
  typeof DaemonAccessModule.getElectronDaemonPreferenceSessions
>;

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
