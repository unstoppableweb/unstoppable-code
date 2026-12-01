'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useState, type JSX } from 'react';
import type { ShareToast } from '@canopy/ui-app/sharing';
import {
  ArtifactsGallery,
  SharedArtifactsHostProvider,
  type SharedArtifactsHost,
} from '@canopy/ui-app/shared-artifacts';
import { ToastHost } from '@/components/remote-control/notifications/ToastHost';
import {
  RemoteControlToastProvider,
  shareToastInput,
} from '@/components/remote-control/notifications/remote-control-toast-context';
import { createToastStore } from '@/components/remote-control/notifications/toast-store';
import { resolveWebPdfPreviewAssets } from '@/components/remote-control/pdf-preview-assets';
import { ARTIFACTS_PAGE_HREF } from '@/components/remote-control/sidebar-nav-actions';
import { useSidebarChrome } from '@/components/remote-control/sidebar/use-sidebar-live-source';
import {
  copySharedArtifactText,
  createBoundWebSharedArtifactsClient,
  openSharedArtifactPage,
  sharedArtifactAbsoluteUrl,
  sharedArtifactSignInHref,
} from './web-shared-artifacts-host-ports';

const ARTIFACTS_CHROME = { activeNavKey: 'shared-artifacts' } as const;
const ARTIFACTS_CHROME_SCOPE = {
  path: ARTIFACTS_PAGE_HREF,
  descendants: false,
};
const CHAT_PAGE = '/chat';

function ignoreLink(): void {
  // The gallery renders no artifact content, so no link leaves through it.
}

/**
 * The web Artifacts page (CAN-8227): the shared gallery over the browser
 * session's `core.sharedArtifact.*` reads. Publishing stays desktop-only,
 * so the web client has no `revise` or `findSource` and the gallery hides
 * Update from file or folder; with no share host it hides Share… too (the
 * capability-gated state). Open goes to the web viewer and Start a chat to
 * `/chat`. The page owns its toast stack, which Copy link and Stop sharing
 * report to.
 */
export function WebArtifactsPage(): JSX.Element {
  const router = useRouter();
  useSidebarChrome(ARTIFACTS_CHROME, ARTIFACTS_CHROME_SCOPE);
  const [toastStore] = useState(createToastStore);
  // Leaving the page clears every timer, so nothing fires into a store that
  // no longer renders.
  useEffect((): (() => void) => (): void => toastStore.reset(), [toastStore]);
  const notify = useCallback(
    (toast: ShareToast): void => {
      toastStore.add(shareToastInput(toast));
    },
    [toastStore],
  );
  const startChat = useCallback((): void => {
    router.push(CHAT_PAGE);
  }, [router]);
  const host = useMemo(
    (): SharedArtifactsHost => ({
      client: createBoundWebSharedArtifactsClient({ signedIn: true }),
      capabilities: { view: true, create: false },
      viewer: { signedIn: true, organizationIds: [] },
      // Not exercised: the gallery mounts no viewer. Still valid values.
      frame: { remoteAssets: false, openLink: ignoreLink },
      resolvePdfAssets: resolveWebPdfPreviewAssets,
      absoluteUrl: sharedArtifactAbsoluteUrl,
      copyText: copySharedArtifactText,
      signInHref: sharedArtifactSignInHref,
      openArtifact: openSharedArtifactPage,
    }),
    [],
  );
  return (
    <RemoteControlToastProvider store={toastStore}>
      <main
        className="flex h-full min-h-0 w-full flex-col overflow-auto px-6 pt-8 pb-8"
        data-testid="web-artifacts-page"
      >
        <div className="mx-auto w-full max-w-6xl">
          <SharedArtifactsHostProvider host={host}>
            <ArtifactsGallery notify={notify} onStartChat={startChat} />
          </SharedArtifactsHostProvider>
        </div>
      </main>
      {/* Fixed-position, so it stays visible over the page and dialogs. */}
      <ToastHost store={toastStore} />
    </RemoteControlToastProvider>
  );
}
