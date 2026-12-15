'use client';

import { useCallback, useEffect, useMemo, useState, type JSX } from 'react';
import type { SharedArtifactInitialState } from '@canopy/app-state/shared-artifacts';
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
  // The access read lists the same organizations; only when it fails does
  // membership come from the plain list.
  const [teams, organizationAccess] = await Promise.all([
    listTeams(''),
    loadOrganizationAccess(),
  ]);
  const organizationCount =
    organizationAccess?.length ?? (await listOrganizations('')).length;
  return {
    connected: true,
    // No artifact account capability: the page already gated on the
    // `sharedArtifacts` host capability.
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
  // The public page has no toast stack. Every artifact outcome that would
  // toast also changes the page (the Unshared state), so nothing is lost.
  notify: (): void => undefined,
};

/** The decoded fragment of a `location.hash`, or null for none. */
function fragmentFromHash(hash: string): string | null {
  if (hash.length <= 1) return null;
  const raw = hash.slice(1);
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * The site page in a pathname this page pushed (CAN-8079): null for the base
 * link or `index.html`. Anything else under the artifact reads as the entry
 * page; the server already refused malformed deep links with a 404.
 */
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

/**
 * A site artifact's current page in the browser's history (CAN-8079): each
 * move pushes the page's own address, and back and forward read it again.
 * Next's App Router takes native `pushState` entries without a navigation, so
 * the viewer stays mounted and the bundle is read once.
 */
function useSiteLocation(
  artifactId: string,
  initialPage: string | null,
): {
  readonly location: SharedArtifactSiteLocation;
  readonly navigate: (target: SharedArtifactSiteLocation) => void;
} {
  // The fragment never reaches the server. It only steers scrolling once the
  // content is shown, never the server-rendered markup, so it is read here.
  const [location, setLocation] = useState<SharedArtifactSiteLocation>(() => ({
    path: initialPage,
    fragment:
      typeof window === 'undefined'
        ? null
        : fragmentFromHash(window.location.hash),
  }));
  useEffect(() => {
    // The address the route resolved (lower-case id, NFC page path), so a
    // later `popstate` back to this entry reads the same page. `<id>/index.html`
    // is the entry page, whose address is the base link.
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

/**
 * The page's own chrome for the viewer's bar (CAN-8229): the active brand's
 * name and mark, home, and the tab title. The title takes the server
 * metadata's form (`composeBrandTitle`), so the two agree whichever lands
 * last, and goes back to the generic title when the viewer lets it go (the
 * artifact was unshared or became unreadable).
 */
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

/**
 * The web host adapter for `/share/artifacts/<id>` (CAN-8017). It builds the
 * client and host port and mounts the shared viewer; it holds no UI of its
 * own. Creation is desktop-only in the MVP, so `create` is false here.
 */
export function SharedArtifactPageClient({
  artifactId,
  initialPage,
  viewer,
  initial,
}: {
  readonly artifactId: string;
  /** The site page the address names (CAN-8079); null for the base link. */
  readonly initialPage: string | null;
  readonly viewer: SharedArtifactViewerFacts;
  readonly initial?: SharedArtifactInitialState;
}): JSX.Element {
  const { location, navigate } = useSiteLocation(artifactId, initialPage);
  const chrome = useViewerChrome();
  const baseHost = useMemo((): SharedArtifactsHost => {
    // The operations route (CAN-8018) serves signed-in and signed-out
    // viewers alike; a signed-out viewer's report goes to the report route.
    const client = createBoundWebSharedArtifactsClient({
      signedIn: viewer.signedIn,
    });
    return {
      client,
      capabilities: { view: true, create: false },
      viewer,
      frame: {
        frameUrl: SHARED_ARTIFACT_FRAME_PATH,
        // A published page loads its own https images, fonts, scripts and
        // requests, inside the same sandbox as a chat visual.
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
  }, [chrome, viewer]);
  // A page move rebuilds only the port, never the client.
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
      />
    </SharedArtifactsHostProvider>
  );
}
