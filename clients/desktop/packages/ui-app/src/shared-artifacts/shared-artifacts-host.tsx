import { createContext, useContext, type JSX, type ReactNode } from 'react';
import type { CanopyClient, SharedArtifactsClient } from '@canopy/app-core';
import type { AgentVisualNetworkAccess } from '@canopy/ui-shared/lib';
import type { PdfPreviewAssets } from '@canopy/ui-rich/pdf';
import type {
  ShareNotify,
  ShareResourceAccount,
  ShareTargetSummary,
} from '../sharing';

/** What the host knows about the person viewing, from explicit account facts. */
export interface SharedArtifactViewer {
  /** Fixed at page load; a session that expires later is not noticed. */
  readonly signedIn: boolean;
  readonly userId?: string;
  readonly organizationIds: readonly string[];
  /** The signed-in person's name and photo, for the viewer's avatar. */
  readonly name?: string;
  readonly image?: string | null;
}

/**
 * The viewer page's own chrome (CAN-8229), for a host that shows the viewer
 * as a whole page: the home link and the active brand's name and mark.
 * Absent: the viewer shows no home link, no "Made with" footer and leaves
 * the document title alone.
 */
export interface SharedArtifactChromeHost {
  /** The host's home page, for the brand mark and the "Made with" link. */
  readonly homeHref: string;
  /** The active brand's display name. */
  readonly brandName: string;
  /** The active brand's logo as inline SVG markup. */
  readonly brandLogoSvg: string;
  /**
   * Names the page after the artifact once it has loaded; null puts the
   * host's own title back. Link unfurls never see it.
   */
  readonly setDocumentTitle: (title: string | null) => void;
}

/** How HTML and SVG artifacts reach the agent-visual sandbox. */
export interface SharedArtifactFrameHost {
  /**
   * The shell route on a host whose page policy blocks an inline frame. It
   * must serve the shell with the same `network` access: the artifact's
   * frame inherits the shell's policy, and the stricter one wins.
   */
  readonly frameUrl?: string;
  /**
   * What an HTML or SVG artifact may load. The viewer passes `web`, so a
   * published page's own https images, fonts, scripts and requests work;
   * see `AgentVisualNetworkAccess`.
   */
  readonly network: AgentVisualNetworkAccess;
  /**
   * The only way an artifact link leaves the page, for HTML, SVG and
   * markdown alike. The host checks the URL and opens it without an opener
   * or referrer.
   */
  readonly openLink: (url: string) => void;
  /**
   * Whether a markdown artifact may load this image, consulted only under
   * `network: 'web'`. The image loads in the host's page, not the sandbox,
   * so the host must refuse every host on its own site: such a request
   * carries the viewer's cookies. Absent, no markdown image loads.
   */
  readonly allowImage?: (url: string) => boolean;
}

/** A page of a site artifact: `path` null is the entry page (CAN-8079). */
export interface SharedArtifactSiteLocation {
  /** A normalized site-relative page path, or null for `index.html`. */
  readonly path: string | null;
  /** The decoded fragment to scroll to, or null. */
  readonly fragment: string | null;
}

/**
 * Where a site artifact's viewer is, owned by a host with addresses (the web
 * page keeps it in its history). The viewer only reads it and asks for a
 * move, never touching history itself; without the port it keeps the page in
 * its own state. A page path given for an artifact that isn't a site shows
 * the page-not-found state.
 */
export interface SharedArtifactSitePageHost extends SharedArtifactSiteLocation {
  /** Moves to `target` as a new history entry. */
  readonly navigate: (target: SharedArtifactSiteLocation) => void;
}

/** The account ports `ShareResourceDialog` needs, for a signed-in manager. */
export interface SharedArtifactShareHost {
  readonly loadAccount: () => Promise<ShareResourceAccount | null>;
  readonly subscribeAccountChanged?: (listener: () => void) => () => void;
  readonly listTeams: (query: string) => Promise<readonly ShareTargetSummary[]>;
  readonly listOrganizations: (
    query: string,
  ) => Promise<readonly ShareTargetSummary[]>;
  readonly notify: ShareNotify;
}

/**
 * The shared artifact host port (CAN-8017). The public share page mounts no
 * `CanopyClientProvider`, so shared artifact UI reads everything it needs
 * from here and never calls `useCapabilities()` or `useCanopyClient()`.
 * Shared components never branch on host identity; a missing client or a
 * false capability renders the capability-gated state.
 */
export interface SharedArtifactsHost {
  readonly client: SharedArtifactsClient | null;
  readonly capabilities: { readonly create: boolean; readonly view: boolean };
  readonly viewer: SharedArtifactViewer;
  readonly frame: SharedArtifactFrameHost;
  readonly resolvePdfAssets: (pdfJsVersion: string) => PdfPreviewAssets;
  /** An absolute URL for a same-origin path (the share link). */
  readonly absoluteUrl: (path: string) => string;
  readonly copyText: (text: string) => Promise<boolean>;
  /**
   * The sign-in page that returns to `returnPath`. Receives only a path
   * built by `sharedArtifactSharePath` or `sharedArtifactSitePagePath` from a
   * validated id and page path, and encodes it.
   */
  readonly signInHref: (returnPath: string) => string;
  readonly openArtifact: (artifactId: string) => void;
  /** Absent: the share controls are not offered on this host. */
  readonly share?: SharedArtifactShareHost;
  /** Absent: a site's current page lives in the viewer's own state. */
  readonly sitePage?: SharedArtifactSitePageHost;
  /** Absent: the viewer is mounted inside the host's own chrome. */
  readonly chrome?: SharedArtifactChromeHost;
}

const SharedArtifactsHostContext = createContext<SharedArtifactsHost | null>(
  null,
);

export function SharedArtifactsHostProvider({
  host,
  children,
}: {
  readonly host: SharedArtifactsHost;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <SharedArtifactsHostContext.Provider value={host}>
      {children}
    </SharedArtifactsHostContext.Provider>
  );
}

/** The host port, or null when no host mounted one (renders unavailable). */
export function useSharedArtifactsHost(): SharedArtifactsHost | null {
  return useContext(SharedArtifactsHostContext);
}

/**
 * For a host with a full `CanopyClient` (desktop in CAN-8018): the client
 * and capabilities come from `client.sharedArtifacts` and
 * `client.capabilities.sharedArtifacts`.
 */
export function sharedArtifactsHostFromCanopyClient(
  client: Pick<CanopyClient, 'sharedArtifacts' | 'capabilities'>,
  rest: Omit<SharedArtifactsHost, 'client' | 'capabilities'>,
): SharedArtifactsHost {
  const capability = client.capabilities.sharedArtifacts;
  const sharedArtifacts = client.sharedArtifacts ?? null;
  return {
    ...rest,
    client: capability?.view === true ? sharedArtifacts : null,
    capabilities: {
      create: capability?.create === true && sharedArtifacts !== null,
      view: capability?.view === true && sharedArtifacts !== null,
    },
  };
}
