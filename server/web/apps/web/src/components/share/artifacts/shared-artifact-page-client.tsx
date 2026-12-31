'use client';

import { useCallback, useEffect, useMemo, useState, type JSX } from 'react';
import type { SharedArtifactInitialState } from '@canopy/app-state/shared-artifacts';
import type { LiveArtifact } from '@canopy/protocol/canopy-core';
import {
  SHARED_ARTIFACT_SITE_ENTRY_PATH,
  normalizeSharedArtifactSitePagePath,
  sharedArtifactSitePagePath,
} from '@canopy/protocol/shared-artifacts';
import {
  SharedArtifactViewer,
  SharedArtifactsHostProvider,
  type SharedArtifactChromeHost,
  type SharedArtifactShareHost,
  type SharedArtifactSiteLocation,
  type SharedArtifactViewerFacts,
  type SharedArtifactsHost,
} from '@canopy/ui-app/shared-artifacts';
import type {
  ShareResourceAccount,
  ShareTargetSummary,
} from '@canopy/ui-app/sharing';
import { useBrand } from '@/components/brand-provider';
import { resolveWebPdfPreviewAssets } from '@/components/remote-control/pdf-preview-assets';
import {
  isAllowedArtifactImage,
  isAllowedChatVisualLink,
  SHARED_ARTIFACT_FRAME_PATH,
} from '@/lib/canopy-client/chat-visual-links';
import { composeBrandTitle } from '@/lib/brand-title';
import { listShareTargets, loadOrganizationAccess } from '@/lib/share-targets';
import { SHARED_ARTIFACT_GENERIC_TITLE } from '@/lib/shared-artifacts/link-preview-title';
import {
  copySharedArtifactText,
  createBoundWebSharedArtifactsClient,
  openSharedArtifactPage,
  sharedArtifactAbsoluteUrl,
  sharedArtifactSignInHref,
} from './web-shared-artifacts-host-ports';

function openArtifactLink(url: string): void {
  if (
    typeof window === 'undefined' ||
    !isAllowedChatVisualLink(url, window.location.href)
  )
    return;
  window.open(url, '_blank', 'noopener,noreferrer');
}

function allowArtifactImage(url: string): boolean {
  return (
    typeof window !== 'undefined' &&
    isAllowedArtifactImage(url, window.location.href)
  );
}

function listTeams(query: string): Promise<readonly ShareTargetSummary[]> {
  return listShareTargets('teams', query);
}

function listOrganizations(
  query: string,
): Promise<readonly ShareTargetSummary[]> {
  return listShareTargets('organizations', query);
}

async function loadAccount(): Promise<ShareResourceAccount> {
  const [teams, organizationAccess] = await Promise.all([
    listTeams(''),
    loadOrganizationAccess(),
  ]);
  const organizationCount =
    organizationAccess?.length ?? (await listOrganizations('')).length;
  return {
    connected: true,
    capabilities: ['teams-v1', 'organizations-v1'],
    hasTeam: teams.length > 0,
    hasOrganization: organizationCount > 0,
    ...(organizationAccess !== undefined ? { organizationAccess } : {}),
  };
}

const SHARE_HOST: SharedArtifactShareHost = {
  loadAccount,
  listTeams,
  listOrganizations,
  notify: (): void => undefined,
};

function fragmentFromHash(hash: string): string | null {
  if (hash.length <= 1) return null;
  const raw = hash.slice(1);
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function sitePageFromPathname(
  artifactId: string,
  pathname: string,
): string | null {
  const base = sharedArtifactSitePagePath(
    artifactId,
    SHARED_ARTIFACT_SITE_ENTRY_PATH,
  );
  if (!pathname.startsWith(`${base}/`)) return null;
  const segments: string[] = [];
  for (const segment of pathname.slice(base.length + 1).split('/')) {
    try {
      const decoded = decodeURIComponent(segment);
      if (decoded.includes('/')) return null;
      segments.push(decoded);
    } catch {
      return null;
    }
  }
  const path = normalizeSharedArtifactSitePagePath(segments.join('/'));
  return path === null || path === SHARED_ARTIFACT_SITE_ENTRY_PATH
    ? null
    : path;
}

function siteLocationHref(
  artifactId: string,
  target: SharedArtifactSiteLocation,
): string {
  const path = sharedArtifactSitePagePath(
    artifactId,
    target.path ?? SHARED_ARTIFACT_SITE_ENTRY_PATH,
  );
  return target.fragment === null
    ? path
    : `${path}#${encodeURIComponent(target.fragment)}`;
}

function useSiteLocation(
  artifactId: string,
  initialPage: string | null,
): {
  readonly location: SharedArtifactSiteLocation;
  readonly navigate: (target: SharedArtifactSiteLocation) => void;
} {
  const [location, setLocation] = useState<SharedArtifactSiteLocation>(() => ({
    path: initialPage,
    fragment:
      typeof window === 'undefined'
        ? null
        : fragmentFromHash(window.location.hash),
  }));
  useEffect(() => {
    const canonical = sharedArtifactSitePagePath(
      artifactId,
      initialPage ?? SHARED_ARTIFACT_SITE_ENTRY_PATH,
    );
    if (window.location.pathname !== canonical)
      window.history.replaceState(
        window.history.state,
        '',
        `${canonical}${window.location.hash}`,
      );
    const onPopState = (): void => {
      setLocation({
        path: sitePageFromPathname(artifactId, window.location.pathname),
        fragment: fragmentFromHash(window.location.hash),
      });
    };
    window.addEventListener('popstate', onPopState);
    return (): void => window.removeEventListener('popstate', onPopState);
  }, [artifactId, initialPage]);
  const navigate = useCallback(
    (target: SharedArtifactSiteLocation): void => {
      window.history.pushState(null, '', siteLocationHref(artifactId, target));
      setLocation(target);
    },
    [artifactId],
  );
  return { location, navigate };
}

function useViewerChrome(): SharedArtifactChromeHost {
  const brand = useBrand();
  const setDocumentTitle = useCallback(
    (title: string | null): void => {
      document.title = composeBrandTitle(
        title ?? SHARED_ARTIFACT_GENERIC_TITLE,
        brand,
      );
    },
    [brand],
  );
  return useMemo(
    (): SharedArtifactChromeHost => ({
      homeHref: '/',
      brandName: brand.displayName,
      brandLogoSvg: brand.assets.logoSvgContent,
      setDocumentTitle,
    }),
    [brand.assets.logoSvgContent, brand.displayName, setDocumentTitle],
  );
}

export function SharedArtifactPageClient({
  artifactId,
  initialPage,
  viewer,
  canRename,
  initial,
  initialLive,
}: {
  readonly artifactId: string;
  readonly initialPage: string | null;
  readonly viewer: SharedArtifactViewerFacts;
  readonly canRename: boolean;
  readonly initial?: SharedArtifactInitialState;
  readonly initialLive?: LiveArtifact;
}): JSX.Element {
  const { location, navigate } = useSiteLocation(artifactId, initialPage);
  const chrome = useViewerChrome();
  const baseHost = useMemo((): SharedArtifactsHost => {
    const client = createBoundWebSharedArtifactsClient({
      signedIn: viewer.signedIn,
    });
    return {
      client,
      capabilities: { view: true, create: false, rename: canRename },
      viewer,
      frame: {
        frameUrl: SHARED_ARTIFACT_FRAME_PATH,
        network: 'web',
        openLink: openArtifactLink,
        allowImage: allowArtifactImage,
      },
      resolvePdfAssets: resolveWebPdfPreviewAssets,
      absoluteUrl: sharedArtifactAbsoluteUrl,
      copyText: copySharedArtifactText,
      signInHref: sharedArtifactSignInHref,
      openArtifact: openSharedArtifactPage,
      chrome,
      ...(viewer.signedIn ? { share: SHARE_HOST } : {}),
    };
  }, [canRename, chrome, viewer]);
  const host = useMemo(
    (): SharedArtifactsHost => ({
      ...baseHost,
      sitePage: {
        path: location.path,
        fragment: location.fragment,
        navigate,
      },
    }),
    [baseHost, location, navigate],
  );
  return (
    <SharedArtifactsHostProvider host={host}>
      <SharedArtifactViewer
        artifactId={artifactId}
        {...(initial === undefined ? {} : { initial })}
        {...(initialLive === undefined ? {} : { initialLive })}
      />
    </SharedArtifactsHostProvider>
  );
}
