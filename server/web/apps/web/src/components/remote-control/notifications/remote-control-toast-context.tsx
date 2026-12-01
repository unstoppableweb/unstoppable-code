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

/**
 * Hands a route's notification stack to the components below it, so a
 * shared dialog can raise a toast without threading the store through every
 * page. The frame that owns the store also renders its `ToastHost`. Diagram
 * exports below it report their results here too.
 */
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

/** A diagram export result in the portal's vocabulary, with its Open action. */
export function diagramExportToastInput(toast: MermaidExportToast): ToastInput {
  return {
    type: toast.tone,
    message: toast.message,
    ...(toast.action !== undefined
      ? { action: { label: toast.action.label, run: toast.action.run } }
      : {}),
  };
}

/**
 * The nearest notification stack. Throws without a provider: a share that
 * closes its dialog on success would otherwise give no feedback at all.
 */
export function useRemoteControlToastStore(): ToastStore {
  const store = useContext(RemoteControlToastContext);
  if (store === null) {
    throw new Error(
      'useRemoteControlToastStore requires a RemoteControlToastProvider.',
    );
  }
  return store;
}

/** The nearest notification stack, or null outside one (tests, embeds). */
export function useOptionalRemoteControlToastStore(): ToastStore | null {
  return useContext(RemoteControlToastContext);
}

/**
 * A share toast in the portal's vocabulary. The wording is built by the
 * shared dialog; the portal only maps its tone and carries the link, which
 * the store keeps up for the longer link lifetime.
 */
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

/** Binds a share dialog's `notify` port to the nearest notification stack. */
export function useShareNotify(): ShareNotify {
  const store = useRemoteControlToastStore();
  return useCallback(
    (toast: ShareToast): void => {
      store.add(shareToastInput(toast));
    },
    [store],
  );
}
