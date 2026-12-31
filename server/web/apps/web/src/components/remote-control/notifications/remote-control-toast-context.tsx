'use client';

import {
  createContext,
  useCallback,
  useContext,
  type JSX,
  type ReactNode,
} from 'react';
import type { ShareNotify, ShareToast } from '@canopy/ui-app/sharing';
import {
  MermaidExportProvider,
  type MermaidExportToast,
} from '@canopy/ui-shared/components';
import type { ToastInput, ToastStore } from './toast-store';

const RemoteControlToastContext = createContext<ToastStore | null>(null);

export interface RemoteControlToastProviderProps {
  readonly store: ToastStore;
  readonly children: ReactNode;
}

export function RemoteControlToastProvider({
  store,
  children,
}: RemoteControlToastProviderProps): JSX.Element {
  const notifyDiagramExport = useCallback(
    (toast: MermaidExportToast): void => {
      store.add(diagramExportToastInput(toast));
    },
    [store],
  );
  return (
    <RemoteControlToastContext.Provider value={store}>
      <MermaidExportProvider notify={notifyDiagramExport}>
        {children}
      </MermaidExportProvider>
    </RemoteControlToastContext.Provider>
  );
}

export function diagramExportToastInput(toast: MermaidExportToast): ToastInput {
  return {
    type: toast.tone,
    message: toast.message,
    ...(toast.action !== undefined
      ? { action: { label: toast.action.label, run: toast.action.run } }
      : {}),
  };
}

export function useRemoteControlToastStore(): ToastStore {
  const store = useContext(RemoteControlToastContext);
  if (store === null) {
    throw new Error(
      'useRemoteControlToastStore requires a RemoteControlToastProvider.',
    );
  }
  return store;
}

export function useOptionalRemoteControlToastStore(): ToastStore | null {
  return useContext(RemoteControlToastContext);
}

export function shareToastInput(toast: ShareToast): ToastInput {
  return {
    type: toast.tone,
    message: toast.message,
    ...(toast.blockMessageFromReplay !== undefined
      ? { blockMessageFromReplay: toast.blockMessageFromReplay }
      : {}),
    ...(toast.link !== undefined ? { link: toast.link } : {}),
  };
}

export function useShareNotify(): ShareNotify {
  const store = useRemoteControlToastStore();
  return useCallback(
    (toast: ShareToast): void => {
      store.add(shareToastInput(toast));
    },
    [store],
  );
}
