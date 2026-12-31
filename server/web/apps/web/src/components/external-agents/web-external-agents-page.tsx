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

const FROM_DESKTOP_KEY = 'canopy:external-agents:from-desktop:v1';

function subscribeToNothing(): () => void {
  return (): void => undefined;
}

function readStoredFromDesktop(): boolean {
  try {
    return window.sessionStorage.getItem(FROM_DESKTOP_KEY) === '1';
  } catch {
    return false;
  }
}

function serverStoredFromDesktop(): boolean {
  return false;
}

export function WebExternalAgentsPage(): JSX.Element {
  const router = useRouter();
  const capabilities = useCapabilities();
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
    } catch {}
  }, [markedFromDesktop]);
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
