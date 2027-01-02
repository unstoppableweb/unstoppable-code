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
import { useCanopyCloudAccountState } from '@/hooks/useCanopyCloudAccountState';
import { useCanopyCloudConnected } from '@/hooks/useCanopyCloudConnected';
import { copyTextToClipboard } from '@/lib/clipboard';
import { useCloudAccountAvailable } from '@/lib/cloud-account';
import { useCloudOrigin } from '@/lib/cloud-origin';
import { openAuthenticatedCloudPage } from '@/lib/openAuthenticatedCloudPage';
import { resolveDesktopPdfPreviewAssets } from '@/lib/pdf-preview-assets';
import { postShareToast } from '@/lib/share-toast';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';

function openExternal(url: string): void {
  void window.api.browser.openExternal({ url });
}

export function useDesktopSharedArtifactsEnabled(): boolean {
  const cloudAccountAvailable = useCloudAccountAvailable();
  const connected = useCanopyCloudConnected();
  const origin = useCloudOrigin();
  return cloudAccountAvailable && connected === true && origin !== null;
}

export function useDesktopSharedArtifactsHost(): SharedArtifactsHost {
  const client = useCanopyClient();
  const enabled = useDesktopSharedArtifactsEnabled();
  const live = useFeatureFlagsStore((state) =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopySharedLiveArtifacts.key),
  );
  const rename = useFeatureFlagsStore((state) =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopySharedArtifactRename.key),
  );
  const origin = useCloudOrigin();
  const userId = useCanopyCloudAccountState().account?.account?.id ?? null;
  return useMemo((): SharedArtifactsHost => {
    const capabilities: CanopyCapabilities = enabled
      ? {
          ...client.capabilities,
          sharedArtifacts: { create: true, view: true, live, rename },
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
        viewer: {
          signedIn: true,
          organizationIds: [],
          ...(userId === null ? {} : { userId }),
        },
        frame: { network: 'none', openLink: openExternal },
        resolvePdfAssets: resolveDesktopPdfPreviewAssets,
        absoluteUrl,
        copyText: copyTextToClipboard,
        signInHref: (returnPath: string): string => absoluteUrl(returnPath),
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
  }, [client, enabled, live, origin, rename, userId]);
}
