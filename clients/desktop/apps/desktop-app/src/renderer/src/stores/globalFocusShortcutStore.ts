import { useEffect } from 'react';
import { create } from 'zustand';
import type {
  GlobalFocusShortcutApi,
  GlobalFocusShortcutStatus,
  GlobalFocusShortcutUpdateRequest,
  GlobalFocusShortcutUpdateResponse,
} from '@canopy/desktop-shared/types';
import {
  formatAcceleratorForDisplay,
  GLOBAL_FOCUS_SHORTCUT_DEFAULT_ACCELERATOR,
} from '@canopy/desktop-shared/lib/global-shortcut-accelerator';
import { rendererShortcutPlatform } from '@/lib/globalFocusShortcut';

export interface GlobalFocusShortcutStore {
  status: GlobalFocusShortcutStatus | null;
  hydrated: boolean;
  busy: boolean;
  subscribeBridge: () => () => void;
  hydrate: () => Promise<void>;
  update: (
    request: GlobalFocusShortcutUpdateRequest,
  ) => Promise<GlobalFocusShortcutUpdateResponse | null>;
}

function getApi(): GlobalFocusShortcutApi | undefined {
  return typeof window !== 'undefined'
    ? window.api?.globalFocusShortcut
    : undefined;
}

export const useGlobalFocusShortcutStore = create<GlobalFocusShortcutStore>(
  (set) => {
    let pushCount = 0;
    return {
      status: null,
      hydrated: false,
      busy: false,
      subscribeBridge: (): (() => void) => {
        const api = getApi();
        if (!api?.onStatusChanged) {
          return (): void => undefined;
        }
        return api.onStatusChanged((status) => {
          pushCount += 1;
          set({ status, hydrated: true });
        });
      },
      hydrate: async (): Promise<void> => {
        const api = getApi();
        if (!api?.getStatus) {
          set({ hydrated: true });
          return;
        }
        const pushesBefore = pushCount;
        try {
          const status = await api.getStatus();
          if (pushCount === pushesBefore) {
            set({ status, hydrated: true });
          } else {
            set({ hydrated: true });
          }
        } catch {
          set({ hydrated: true });
        }
      },
      update: async (
        request,
      ): Promise<GlobalFocusShortcutUpdateResponse | null> => {
        const api = getApi();
        if (!api?.update) return null;
        set({ busy: true });
        const pushesBefore = pushCount;
        try {
          const response = await api.update(request);
          if (pushCount === pushesBefore) {
            set({ status: response.status, hydrated: true });
          } else {
            set({ hydrated: true });
          }
          return response;
        } finally {
          set({ busy: false });
        }
      },
    };
  },
);

export function useGlobalFocusShortcutStatus(): {
  status: GlobalFocusShortcutStatus | null;
  hydrated: boolean;
  busy: boolean;
} {
  const status = useGlobalFocusShortcutStore((state) => state.status);
  const hydrated = useGlobalFocusShortcutStore((state) => state.hydrated);
  const busy = useGlobalFocusShortcutStore((state) => state.busy);
  useEffect(() => {
    const store = useGlobalFocusShortcutStore.getState();
    const unsubscribe = store.subscribeBridge();
    void store.hydrate();
    return unsubscribe;
  }, []);
  return { status, hydrated, busy };
}

export function formatGlobalFocusShortcutForDisplay(
  status: GlobalFocusShortcutStatus | null,
): string {
  return formatAcceleratorForDisplay(
    status?.accelerator ?? GLOBAL_FOCUS_SHORTCUT_DEFAULT_ACCELERATOR,
    status?.platform ?? rendererShortcutPlatform(),
  );
}
