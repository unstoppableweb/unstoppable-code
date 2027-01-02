import { createContext, useContext, type JSX, type ReactNode } from 'react';
import type { CanopyClient, SharedArtifactsClient } from '@canopy/app-core';
import type { AgentVisualNetworkAccess } from '@canopy/ui-shared/lib';
import type { PdfPreviewAssets } from '@canopy/ui-rich/pdf';
import type {
  ShareNotify,
  ShareResourceAccount,
  ShareTargetSummary,
} from '../sharing';

export interface SharedArtifactViewer {
  readonly signedIn: boolean;
  readonly userId?: string;
  readonly organizationIds: readonly string[];
  readonly name?: string;
  readonly image?: string | null;
}

export interface SharedArtifactChromeHost {
  readonly homeHref: string;
  readonly brandName: string;
  readonly brandLogoSvg: string;
  readonly setDocumentTitle: (title: string | null) => void;
}

export interface SharedArtifactFrameHost {
  readonly frameUrl?: string;
  readonly network: AgentVisualNetworkAccess;
  readonly openLink: (url: string) => void;
  readonly allowImage?: (url: string) => boolean;
}

export interface SharedArtifactSiteLocation {
  readonly path: string | null;
  readonly fragment: string | null;
}

export interface SharedArtifactSitePageHost extends SharedArtifactSiteLocation {
  readonly navigate: (target: SharedArtifactSiteLocation) => void;
}

export interface SharedArtifactShareHost {
  readonly loadAccount: () => Promise<ShareResourceAccount | null>;
  readonly subscribeAccountChanged?: (listener: () => void) => () => void;
  readonly listTeams: (query: string) => Promise<readonly ShareTargetSummary[]>;
  readonly listOrganizations: (
    query: string,
  ) => Promise<readonly ShareTargetSummary[]>;
  readonly notify: ShareNotify;
}

export interface SharedArtifactsHost {
  readonly client: SharedArtifactsClient | null;
  readonly capabilities: {
    readonly create: boolean;
    readonly view: boolean;
    readonly live?: boolean;
    readonly rename?: boolean;
  };
  readonly viewer: SharedArtifactViewer;
  readonly frame: SharedArtifactFrameHost;
  readonly resolvePdfAssets: (pdfJsVersion: string) => PdfPreviewAssets;
  readonly absoluteUrl: (path: string) => string;
  readonly copyText: (text: string) => Promise<boolean>;
  readonly signInHref: (returnPath: string) => string;
  readonly openArtifact: (artifactId: string) => void;
  readonly share?: SharedArtifactShareHost;
  readonly sitePage?: SharedArtifactSitePageHost;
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

export function useSharedArtifactsHost(): SharedArtifactsHost | null {
  return useContext(SharedArtifactsHostContext);
}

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
      live:
        capability?.view === true &&
        capability.live === true &&
        sharedArtifacts?.live?.share !== undefined,
      rename:
        capability?.view === true &&
        capability.rename === true &&
        sharedArtifacts !== null,
    },
  };
}
