import { useMemo } from 'react';
import type { CanopyCapabilities } from '@canopy/app-core';
import { useCanopyClient } from '@canopy/app-state';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { sharedArtifactSharePath } from '@canopy/protocol/shared-artifacts';
import {
  sharedArtifactsHostFromCanopyClient,
  type SharedArtifactsHost,
} from '@canopy/ui-app/shared-artifacts';
import {
  listDesktopShareOrganizations,
  listDesktopShareTeams,
  loadDesktopShareAccount,
  subscribeDesktopAccountChanged,
} from '@/components/shared/share/DesktopShareResourceDialog';
import { useCanopyCloudConnected } from '@/hooks/useCanopyCloudConnected';
import { copyTextToClipboard } from '@/lib/clipboard';
import { useCloudOrigin } from '@/lib/cloud-origin';
import { openAuthenticatedCloudPage } from '@/lib/openAuthenticatedCloudPage';
import { resolveDesktopPdfPreviewAssets } from '@/lib/pdf-preview-assets';
import { postShareToast } from '@/lib/share-toast';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';

function openExternal(url: string): void {
  void window.api.browser.openExternal({ url });
}

/**
 * Whether this window may offer shared artifacts now (CAN-8018): the
 * `canopy-shared-artifacts` flag, a signed-in (non-guest) cloud account and
 * a known cloud origin to build links on. Main checks the flag and the
 * account again on every call, so this only decides what the UI offers.
 */
export function useDesktopSharedArtifactsEnabled(): boolean {
  const flag = useFeatureFlagsStore((state) =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopySharedArtifacts.key),
  );
  const connected = useCanopyCloudConnected();
  const origin = useCloudOrigin();
  return flag && connected === true && origin !== null;
}

/**
 * The desktop `SharedArtifactsHost` (CAN-8018). Desktop's capability set is
 * fixed at startup, so this follows the flag and sign-in itself and hands
 * the shared UI `{ create: true, view: true }` only while both hold; it is
 * absent otherwise. Every link is built here from a validated id and the
 * configured cloud origin, never taken from a server response, and opens in
 * the system browser: desktop has no in-app viewer yet, and the Artifacts
 * page can't host a worktree's Browser panel.
 *
 * Opening an artifact, from the gallery or the share dialog's Open link,
 * signs that browser in to the desktop's account through a one-time auth
 * link, so a person signed in on desktop but not on the web lands on the
 * artifact instead of its sign-in gate. This is deliberate even when the
 * browser is signed in to another account: the consume route replaces that
 * session, because the desktop account is the one that listed or shared the
 * artifact. The auth link opens only externally: signing the
 * in-app browser in would hand that session to the agents that drive it.
 * Copied links stay plain share URLs.
 */
export function useDesktopSharedArtifactsHost(): SharedArtifactsHost {
  const client = useCanopyClient();
  const enabled = useDesktopSharedArtifactsEnabled();
  const origin = useCloudOrigin();
  return useMemo((): SharedArtifactsHost => {
    // The static set carries no `sharedArtifacts`; it is added only while
    // enabled, and the shared controls otherwise render hidden.
    const capabilities: CanopyCapabilities = enabled
      ? {
          ...client.capabilities,
          sharedArtifacts: { create: true, view: true },
        }
      : client.capabilities;
    const absoluteUrl = (path: string): string =>
      origin === null ? path : new URL(path, origin).href;
    return sharedArtifactsHostFromCanopyClient(
      {
        capabilities,
        ...(client.sharedArtifacts === undefined
          ? {}
          : { sharedArtifacts: client.sharedArtifacts }),
      },
      {
        viewer: { signedIn: true, organizationIds: [] },
        // Not exercised: desktop mounts no viewer. Still valid values.
        frame: { network: 'none', openLink: openExternal },
        resolvePdfAssets: resolveDesktopPdfPreviewAssets,
        absoluteUrl,
        copyText: copyTextToClipboard,
        signInHref: (returnPath: string): string => absoluteUrl(returnPath),
        // The page helper resolves the cloud origin in main and falls back
        // to the plain page when no link can be minted.
        openArtifact: (artifactId: string): void => {
          openAuthenticatedCloudPage(sharedArtifactSharePath(artifactId));
        },
        share: {
          loadAccount: loadDesktopShareAccount,
          subscribeAccountChanged: subscribeDesktopAccountChanged,
          listTeams: listDesktopShareTeams,
          listOrganizations: listDesktopShareOrganizations,
          notify: postShareToast,
        },
      },
    );
  }, [client, enabled, origin]);
}
