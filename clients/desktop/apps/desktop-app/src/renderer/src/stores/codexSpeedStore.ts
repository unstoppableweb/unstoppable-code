import { create, type StoreApi, type UseBoundStore } from 'zustand';
import {
  isCodexSpeedCatalog,
  shouldAcceptCodexSpeedCatalog,
} from '@canopy/execution-engine/lib/codex-speed-availability';
import type {
  CodexSpeedApi,
  CodexSpeedCatalog,
  CodexSpeedCatalogRoute,
} from '@canopy/execution-engine/types/codex-speed-capabilities';
import { reportRendererConsoleError } from '../lib/renderer-error-logging';

const READ_FAILURE_MESSAGE =
  "Couldn't check Codex speed availability. Try again.";

export interface CodexSpeedStoreState {
  catalog: CodexSpeedCatalog | null;
  pendingReads: number;
  error: string | null;
  savedRouteSettings: number;
  routeSettingsSaved: () => void;
  applyCatalog: (catalog: CodexSpeedCatalog) => void;
  read: (options?: {
    force?: boolean;
    route?: CodexSpeedCatalogRoute;
  }) => Promise<void>;
  setConsumerActive: (consumerId: string, active: boolean) => Promise<void>;
}

function getCodexSpeedApi(): CodexSpeedApi | undefined {
  return typeof window !== 'undefined' ? window.api?.codexSpeed : undefined;
}

let epoch = 0;
let normalRead: Promise<void> | null = null;
let forcedRead: Promise<void> | null = null;
let accountProxyRouteRequested = false;
let normalReadHasRoute = false;
let forcedReadHasRoute = false;
let subscriptionHolders = 0;
let disposeSubscription: (() => void) | null = null;

export const useCodexSpeedStore: UseBoundStore<StoreApi<CodexSpeedStoreState>> =
  create<CodexSpeedStoreState>((set, get) => {
    const applyCatalog = (catalog: CodexSpeedCatalog): void => {
      if (!isCodexSpeedCatalog(catalog)) {
        reportRendererConsoleError('Ignored an invalid Codex speed catalog');
        return;
      }
      if (!shouldAcceptCodexSpeedCatalog(get().catalog, catalog)) return;
      set({ catalog, error: null });
    };

    const performRead = async (
      api: CodexSpeedApi,
      force: boolean,
      startedEpoch: number,
    ): Promise<void> => {
      try {
        const catalog = await api.readCapabilities(
          force || accountProxyRouteRequested
            ? {
                ...(force ? { force: true } : {}),
                ...(accountProxyRouteRequested
                  ? { route: 'account-proxy' as const }
                  : {}),
              }
            : undefined,
        );
        if (startedEpoch !== epoch) return;
        if (!isCodexSpeedCatalog(catalog)) {
          reportRendererConsoleError(
            'Codex speed capability read returned an invalid catalog',
          );
          set({ error: READ_FAILURE_MESSAGE });
          return;
        }
        applyCatalog(catalog);
        if (get().error !== null) set({ error: null });
      } catch (error) {
        if (startedEpoch !== epoch) return;
        reportRendererConsoleError('Failed to read Codex speed capabilities', {
          error,
        });
        set({ error: READ_FAILURE_MESSAGE });
      }
    };

    const startRead = (api: CodexSpeedApi, force: boolean): Promise<void> => {
      const startedEpoch = epoch;
      set((state) => ({ pendingReads: state.pendingReads + 1 }));
      const flight: Promise<void> = performRead(
        api,
        force,
        startedEpoch,
      ).finally(() => {
        if (normalRead === flight) normalRead = null;
        if (forcedRead === flight) forcedRead = null;
        if (startedEpoch !== epoch) return;
        set((state) => ({ pendingReads: Math.max(0, state.pendingReads - 1) }));
      });
      if (force) {
        forcedRead = flight;
        forcedReadHasRoute = accountProxyRouteRequested;
      } else {
        normalRead = flight;
        normalReadHasRoute = accountProxyRouteRequested;
      }
      return flight;
    };

    return {
      catalog: null,
      pendingReads: 0,
      error: null,
      savedRouteSettings: 0,
      routeSettingsSaved: (): void =>
        set((state) => ({ savedRouteSettings: state.savedRouteSettings + 1 })),
      applyCatalog,
      read: (options): Promise<void> => {
        const force = options?.force === true;
        if (options?.route === 'account-proxy') {
          accountProxyRouteRequested = true;
        }
        const usable = (
          flight: Promise<void> | null,
          hasRoute: boolean,
        ): Promise<void> | null =>
          flight && (hasRoute || !accountProxyRouteRequested) ? flight : null;
        const inFlight = force
          ? usable(forcedRead, forcedReadHasRoute)
          : (usable(normalRead, normalReadHasRoute) ??
            usable(forcedRead, forcedReadHasRoute));
        if (inFlight) return inFlight;
        const api = getCodexSpeedApi();
        if (!api || typeof api.readCapabilities !== 'function') {
          return Promise.resolve();
        }
        return startRead(api, force);
      },
      setConsumerActive: async (consumerId, active): Promise<void> => {
        const api = getCodexSpeedApi();
        if (!api || typeof api.setActive !== 'function') return;
        try {
          await api.setActive({ consumerId, active });
        } catch (error) {
          reportRendererConsoleError('Failed to update Codex speed consumer', {
            consumerId,
            active,
            error,
          });
        }
      },
    };
  });

export function retainCodexSpeedSubscription(): () => void {
  const retainedEpoch = epoch;
  subscriptionHolders += 1;
  if (subscriptionHolders === 1) {
    const api = getCodexSpeedApi();
    if (api && typeof api.onChanged === 'function') {
      disposeSubscription = api.onChanged((catalog) => {
        useCodexSpeedStore.getState().applyCatalog(catalog);
      });
    }
  }
  let released = false;
  return (): void => {
    if (released) return;
    released = true;
    if (retainedEpoch !== epoch) return;
    subscriptionHolders -= 1;
    if (subscriptionHolders > 0) return;
    const dispose = disposeSubscription;
    disposeSubscription = null;
    dispose?.();
  };
}

export function isCodexSpeedCatalogStale(
  catalog: CodexSpeedCatalog | null,
  now: number,
  route?: CodexSpeedCatalogRoute,
): boolean {
  if (
    catalog === null ||
    catalog.expiresAt === null ||
    catalog.expiresAt <= now
  ) {
    return true;
  }
  if (!route) return false;
  const routeCatalog = catalog.routes?.[route];
  return (
    !routeCatalog ||
    routeCatalog.expiresAt === null ||
    routeCatalog.expiresAt <= now
  );
}

export function resetCodexSpeedStoreForTests(): void {
  epoch += 1;
  const dispose = disposeSubscription;
  disposeSubscription = null;
  subscriptionHolders = 0;
  normalRead = null;
  forcedRead = null;
  accountProxyRouteRequested = false;
  normalReadHasRoute = false;
  forcedReadHasRoute = false;
  dispose?.();
  useCodexSpeedStore.setState({ catalog: null, pendingReads: 0, error: null });
}
