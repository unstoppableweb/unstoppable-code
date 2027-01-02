import { useEffect } from 'react';
import { create } from 'zustand';
import { launchAtLoginSatisfies } from '@canopy/desktop-shared/lib/launch-at-login';
import type {
  LaunchAtLoginApi,
  LaunchAtLoginSetResult,
  LaunchAtLoginStatus,
} from '@canopy/desktop-shared/types';

export interface LaunchAtLoginError {
  reason: 'refused' | 'failed';
  requested: boolean;
}

export interface LaunchAtLoginStore {
  status: LaunchAtLoginStatus | null;
  hydrated: boolean;
  busy: boolean;
  error: LaunchAtLoginError | null;
  subscribeBridge: () => () => void;
  refresh: () => Promise<void>;
  setEnabled: (enabled: boolean) => Promise<LaunchAtLoginSetResult | null>;
  openSystemSettings: () => Promise<void>;
  watch: () => () => void;
}

function getApi(): LaunchAtLoginApi | undefined {
  return typeof window !== 'undefined' ? window.api?.launchAtLogin : undefined;
}

function sameStatus(
  left: LaunchAtLoginStatus,
  right: LaunchAtLoginStatus,
): boolean {
  return (
    left.platform === right.platform &&
    left.supported === right.supported &&
    left.unsupportedReason === right.unsupportedReason &&
    left.enabled === right.enabled &&
    left.pendingApproval === right.pendingApproval
  );
}

export const useLaunchAtLoginStore = create<LaunchAtLoginStore>((set, get) => {
  let pushCount = 0;
  let readsStarted = 0;
  let newestReadApplied = 0;
  let watchers = 0;
  let detachShared: (() => void) | null = null;
  let readInFlight: Promise<void> | null = null;
  const applyStatus = (status: LaunchAtLoginStatus): void => {
    const current = get();
    const next =
      current.status !== null && sameStatus(current.status, status)
        ? current.status
        : status;
    const clearError =
      current.error !== null &&
      launchAtLoginSatisfies(next, current.error.requested);
    if (next === current.status && current.hydrated && !clearError) return;
    set({
      status: next,
      hydrated: true,
      ...(clearError ? { error: null } : {}),
    });
  };
  const subscribeBridge = (): (() => void) => {
    const api = getApi();
    if (!api?.onStatusChanged) return (): void => undefined;
    return api.onStatusChanged((status) => {
      pushCount += 1;
      applyStatus(status);
    });
  };
  const readStatus = async (): Promise<void> => {
    const api = getApi();
    if (!api?.getStatus) {
      set({ hydrated: true });
      return;
    }
    const pushesBefore = pushCount;
    readsStarted += 1;
    const read = readsStarted;
    try {
      const status = await api.getStatus();
      if (pushCount === pushesBefore && read > newestReadApplied) {
        newestReadApplied = read;
        applyStatus(status);
      } else {
        set({ hydrated: true });
      }
    } catch {
      set({ hydrated: true });
    }
  };
  const refresh = (): Promise<void> => {
    if (readInFlight !== null) return readInFlight;
    const read = readStatus().finally(() => {
      if (readInFlight === read) readInFlight = null;
    });
    readInFlight = read;
    return read;
  };
  return {
    status: null,
    hydrated: false,
    busy: false,
    error: null,
    subscribeBridge,
    refresh,
    setEnabled: async (enabled): Promise<LaunchAtLoginSetResult | null> => {
      const api = getApi();
      if (!api?.setEnabled) return null;
      set({ busy: true, error: null });
      const pushesBefore = pushCount;
      try {
        const result = await api.setEnabled(enabled);
        if (pushCount === pushesBefore) applyStatus(result.status);
        if (!result.ok && result.reason === 'refused') {
          set({ error: { reason: 'refused', requested: enabled } });
        }
        return result;
      } catch (error) {
        set({ error: { reason: 'failed', requested: enabled } });
        throw error;
      } finally {
        set({ busy: false });
      }
    },
    openSystemSettings: async (): Promise<void> => {
      await getApi()?.openSystemSettings();
    },
    watch: (): (() => void) => {
      watchers += 1;
      if (watchers === 1) {
        const unsubscribe = subscribeBridge();
        const target = typeof window !== 'undefined' ? window : null;
        const onFocus = (): void => {
          void refresh();
        };
        target?.addEventListener('focus', onFocus);
        detachShared = (): void => {
          target?.removeEventListener('focus', onFocus);
          unsubscribe();
        };
      }
      void refresh();
      let detached = false;
      return (): void => {
        if (detached) return;
        detached = true;
        watchers -= 1;
        if (watchers === 0) {
          detachShared?.();
          detachShared = null;
          readInFlight = null;
        }
      };
    },
  };
});

export function useLaunchAtLoginStatus(): {
  status: LaunchAtLoginStatus | null;
  hydrated: boolean;
  busy: boolean;
  error: LaunchAtLoginError | null;
} {
  const status = useLaunchAtLoginStore((state) => state.status);
  const hydrated = useLaunchAtLoginStore((state) => state.hydrated);
  const busy = useLaunchAtLoginStore((state) => state.busy);
  const error = useLaunchAtLoginStore((state) => state.error);
  useEffect(() => useLaunchAtLoginStore.getState().watch(), []);
  return { status, hydrated, busy, error };
}
