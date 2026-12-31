import { create } from 'zustand';
import {
  getClientFeatureFlagDefaultValue,
  getDefaultFeatureFlagSnapshot,
  getLocalOnlyClientFeatureFlagDefaults,
  isCoreFeatureFlagKey,
  type ClientFeatureFlagKey,
  type FeatureFlagSnapshot,
} from '@canopy/protocol/feature-flags';
import { addClientFeatureFlagEvaluation } from '@canopy/desktop-instrumentation/client';
import { toAppError } from '@canopy/protocol/app-errors';
import {
  followCoreFeatureFlags,
  type CoreFeatureFlags,
} from '../client/core-feature-flag-client';
import { isLocalOnlyBuild } from '../lib/local-only-build';
import { reportRendererConsoleError } from '../lib/renderer-error-logging';
import { readRemoteControlContext } from './remoteControlStore';

function initialFeatureFlagSnapshot(): FeatureFlagSnapshot {
  const snapshot = getDefaultFeatureFlagSnapshot();
  return isLocalOnlyBuild()
    ? { ...snapshot, values: getLocalOnlyClientFeatureFlagDefaults() }
    : snapshot;
}

function reportSnapshotToInstrumentation(snapshot: FeatureFlagSnapshot): void {
  for (const [key, value] of Object.entries(snapshot.values)) {
    if (
      typeof value === 'boolean' ||
      typeof value === 'number' ||
      typeof value === 'string' ||
      value === null
    ) {
      addClientFeatureFlagEvaluation(key, value);
    }
  }
}

function withCoreFlags(
  ipc: FeatureFlagSnapshot,
  core: CoreFeatureFlags | null,
): FeatureFlagSnapshot {
  if (core === null) return ipc;
  const flags = Object.fromEntries(
    Object.entries(core.flags).filter(
      ([key, value]) =>
        isCoreFeatureFlagKey(key) && typeof value === typeof ipc.values[key],
    ),
  );
  return {
    ...ipc,
    ...core.provenance,
    values: Object.assign({}, ipc.values, flags),
  };
}

interface FeatureFlagsStoreState {
  snapshot: FeatureFlagSnapshot;
  ipcSnapshot: FeatureFlagSnapshot;
  core: CoreFeatureFlags | null;
  read: 'loading' | 'received' | 'failed';
  hydrate: () => Promise<void>;
  setSnapshot: (snapshot: FeatureFlagSnapshot) => void;
  setCoreFlags: (core: CoreFeatureFlags | null) => void;
  follow: () => () => void;
  isEnabled: (key: ClientFeatureFlagKey) => boolean;
}

export const useFeatureFlagsStore = create<FeatureFlagsStoreState>(
  (set, get) => {
    const publish = (
      ipcSnapshot: FeatureFlagSnapshot,
      core: CoreFeatureFlags | null,
    ): void => {
      const snapshot = withCoreFlags(ipcSnapshot, core);
      reportSnapshotToInstrumentation(snapshot);
      set({ snapshot, ipcSnapshot, core });
    };
    const initial = initialFeatureFlagSnapshot();
    let ipcSnapshots = 0;
    return {
      snapshot: initial,
      ipcSnapshot: initial,
      core: null,
      read: 'loading',
      hydrate: async (): Promise<void> => {
        try {
          const snapshot = await window.api.featureFlags.getSnapshot();
          get().setSnapshot(snapshot);
        } catch (error) {
          reportRendererConsoleError('Failed to hydrate feature flags', {
            error,
          });
          if (get().read === 'loading') set({ read: 'failed' });
        }
      },
      setSnapshot: (snapshot): void => {
        ipcSnapshots++;
        publish(snapshot, null);
        if (get().read !== 'received') set({ read: 'received' });
      },
      setCoreFlags: (core): void => publish(get().ipcSnapshot, core),
      follow: (): (() => void) => {
        void get().hydrate();
        const unsubscribe = window.api.featureFlags.onSnapshotChanged(
          (snapshot) => get().setSnapshot(snapshot),
        );
        const stopCore =
          readRemoteControlContext().mode === 'local' && window.canopyCore
            ? followCoreFeatureFlags(
                window.canopyCore,
                get().setCoreFlags,
                () => ipcSnapshots,
              )
            : null;
        const retryUnavailableFlags = (): void => {
          if (get().ipcSnapshot.status !== 'error') return;
          void window.api.featureFlags
            .refreshContext()
            .catch((error: unknown) => {
              toAppError(error);
            });
        };
        window.addEventListener('online', retryUnavailableFlags);
        return (): void => {
          unsubscribe();
          window.removeEventListener('online', retryUnavailableFlags);
          if (stopCore === null) return;
          stopCore();
          get().setCoreFlags(null);
        };
      },
      isEnabled: (key): boolean => {
        const value = get().snapshot.values[key];
        if (typeof value === 'boolean') {
          return value;
        }
        const fallback = getClientFeatureFlagDefaultValue(
          key,
          get().snapshot.status === 'not_configured'
            ? 'launchdarkly_disabled'
            : 'launchdarkly_enabled_unavailable',
        );
        return typeof fallback === 'boolean' ? fallback : false;
      },
    };
  },
);

declare global {
  interface Window {
    __canopyFeatureFlagsTestApi?: {
      read: (key: ClientFeatureFlagKey) => Record<string, unknown>;
      subscribe: (listener: () => void) => () => void;
    };
  }
}

if (__CANOPY_E2E__) {
  window.__canopyFeatureFlagsTestApi = {
    read: (key): Record<string, unknown> => {
      const state = useFeatureFlagsStore.getState();
      return {
        core: state.core?.flags[key],
        ipc: state.ipcSnapshot.values[key],
        enabled: state.isEnabled(key),
      };
    },
    subscribe: (listener): (() => void) =>
      useFeatureFlagsStore.subscribe(() => listener()),
  };
}
