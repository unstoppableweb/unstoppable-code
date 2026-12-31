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

function ignoreLink(): void {}

export function WebArtifactsPage({
  canRename,
}: {
  readonly canRename: boolean;
}): JSX.Element {
  const router = useRouter();
  useSidebarChrome(ARTIFACTS_CHROME, ARTIFACTS_CHROME_SCOPE);
  const [toastStore] = useState(createToastStore);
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
      capabilities: { view: true, create: false, rename: canRename },
      viewer: { signedIn: true, organizationIds: [] },
      frame: { network: 'none', openLink: ignoreLink },
      resolvePdfAssets: resolveWebPdfPreviewAssets,
      absoluteUrl: sharedArtifactAbsoluteUrl,
      copyText: copySharedArtifactText,
      signInHref: sharedArtifactSignInHref,
      openArtifact: openSharedArtifactPage,
    }),
    [canRename],
  );
  return (
    <RemoteControlToastProvider store={toastStore}>
      <main
        className="flex h-full min-h-0 w-full flex-col overflow-auto px-6 pt-8 pb-8"
        data-testid="web-artifacts-page"
      >
        <div className="mx-auto w-full max-w-6xl">
          <SharedArtifactsHostProvider host={host}>
            <ArtifactsGallery
              notify={notify}
              onStartChat={startChat}
              headingInset="none"
            />
          </SharedArtifactsHostProvider>
        </div>
      </main>
      <ToastHost store={toastStore} />
    </RemoteControlToastProvider>
  );
}
