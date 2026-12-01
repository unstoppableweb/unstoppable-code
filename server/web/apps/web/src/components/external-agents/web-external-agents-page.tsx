'use client';

import {
  useCallback,
  useEffect,
  useState,
  useSyncExternalStore,
  type JSX,
} from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useCapabilities } from '@canopy/app-state';
// Per-file imports: through the root `@canopy/ui-app` entry these pages
// would join every signed-in page's first-load bundle.
import { ExternalAgentConfirmationPage } from '@canopy/ui-app/external-agents/ExternalAgentConfirmationPage';
import { ExternalAgentPage } from '@canopy/ui-app/external-agents/ExternalAgentPage';
import {
  ExternalAgentsPage,
  type ExternalAgentsNotify,
} from '@canopy/ui-app/external-agents/ExternalAgentsPage';
import {
  EXTERNAL_AGENTS_FROM_DESKTOP,
  EXTERNAL_AGENTS_FROM_PARAM,
} from '@canopy/ui-app/external-agents/paths';
import { ToastHost } from '@/components/remote-control/notifications/ToastHost';
import { createToastStore } from '@/components/remote-control/notifications/toast-store';

/**
 * Remembers for the tab that the page was opened from the desktop app, since
 * in-app navigation back to the list drops the query.
 */
const FROM_DESKTOP_KEY = 'canopy:external-agents:from-desktop:v1';

// Only this page writes the flag, and it renders again whenever the query
// changes, so nothing needs to subscribe.
function subscribeToNothing(): () => void {
  return (): void => undefined;
}

function readStoredFromDesktop(): boolean {
  try {
    return window.sessionStorage.getItem(FROM_DESKTOP_KEY) === '1';
  } catch {
    // Storage can be unavailable; the marker in the URL still counts.
    return false;
  }
}

/** The server never knows; the flag starts false until the client reads it. */
function serverStoredFromDesktop(): boolean {
  return false;
}

/**
 * Web mounts of the shared External agents pages. The shared pages read
 * the web `CanopyClient` from the app-wide boundary, and open other pages
 * through the router.
 */
export function WebExternalAgentsPage(): JSX.Element {
  const router = useRouter();
  const capabilities = useCapabilities();
  // The route reads request headers, so it renders dynamically and
  // `useSearchParams` needs no Suspense boundary here.
  const searchParams = useSearchParams();
  const markedFromDesktop =
    searchParams.get(EXTERNAL_AGENTS_FROM_PARAM) ===
    EXTERNAL_AGENTS_FROM_DESKTOP;
  const storedFromDesktop = useSyncExternalStore(
    subscribeToNothing,
    readStoredFromDesktop,
    serverStoredFromDesktop,
  );
  useEffect(() => {
    if (!markedFromDesktop) return;
    try {
      window.sessionStorage.setItem(FROM_DESKTOP_KEY, '1');
    } catch {
      // Storage can be unavailable; the marker in the URL still counts.
    }
  }, [markedFromDesktop]);
  // Cosmetic and settable by anyone: only the download link depends on it.
  const fromDesktop = markedFromDesktop || storedFromDesktop;

  const [toasts] = useState(createToastStore);
  useEffect((): (() => void) => (): void => toasts.reset(), [toasts]);
  const notify = useCallback<ExternalAgentsNotify>(
    (toast) => {
      toasts.add({ type: toast.tone, message: toast.message });
    },
    [toasts],
  );

  return (
    <>
      <ExternalAgentsPage
        onOpenPath={(path) => router.push(path)}
        notify={notify}
        desktopDownloadAvailable={
          capabilities.desktopDownload === true && !fromDesktop
        }
      />
      {/* Fixed-position, so it stays visible over the page and its dialogs. */}
      <ToastHost store={toasts} />
    </>
  );
}

export function WebExternalAgentPage({
  connectionId,
}: {
  readonly connectionId: string;
}): JSX.Element {
  const router = useRouter();
  return (
    <ExternalAgentPage
      connectionId={connectionId}
      onOpenPath={(path) => router.push(path)}
    />
  );
}

export function WebExternalAgentConfirmationPage({
  pendingActionId,
}: {
  readonly pendingActionId: string;
}): JSX.Element {
  const router = useRouter();
  return (
    <ExternalAgentConfirmationPage
      pendingActionId={pendingActionId}
      onOpenPath={(path) => router.push(path)}
    />
  );
}
