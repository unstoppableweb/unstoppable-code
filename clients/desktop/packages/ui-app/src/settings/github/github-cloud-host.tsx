'use client';

import {
  createContext,
  useContext,
  useMemo,
  type JSX,
  type ReactNode,
} from 'react';
import type { GitHubCloudRepositoryListingInput } from '@canopy/protocol/settings/github-cloud-repository-listing';
import type { RetryAfterHeaders } from '@canopy/protocol/settings/cloud-retry-after';
import { settingsRouteToPath } from '@canopy/protocol/settings/route-paths';
import { useSettingsHost } from '../host/settings-host';

export interface GitHubCloudLinkRequest {
  readonly callbackPath: string;
  readonly errorCallbackPath: string;
}

export type GitHubCloudLinkStart =
  | { readonly ok: true; readonly url: string | null }
  | { readonly ok: false };

export type GitHubCloudRepositoryRoute =
  | { readonly kind: 'page'; readonly input: GitHubCloudRepositoryListingInput }
  | { readonly kind: 'creationCapability'; readonly installationId: string };

export interface GitHubCloudRepositoryResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly headers: RetryAfterHeaders;
  json(): Promise<unknown>;
}

export interface GitHubCloudRepositoryTransport {
  request(
    route: GitHubCloudRepositoryRoute,
    signal?: AbortSignal,
  ): Promise<GitHubCloudRepositoryResponse>;
}

export interface GitHubCloudHostPorts {
  readonly linkGitHubAccount: (
    request: GitHubCloudLinkRequest,
  ) => Promise<GitHubCloudLinkStart>;
  readonly repositories: GitHubCloudRepositoryTransport;
}

export interface GitHubCloudInlineHost extends GitHubCloudHostPorts {
  readonly kind: 'inline';
}

export interface GitHubCloudBrowserHost {
  readonly kind: 'browser';
  readonly continueInBrowser: () => void;
  readonly repositories: null;
}

export type GitHubCloudHost = GitHubCloudInlineHost | GitHubCloudBrowserHost;

const GitHubCloudHostContext = createContext<GitHubCloudInlineHost | null>(
  null,
);

export interface GitHubCloudHostProviderProps {
  readonly ports: GitHubCloudHostPorts;
  readonly children: ReactNode;
}

export function GitHubCloudHostProvider({
  ports,
  children,
}: GitHubCloudHostProviderProps): JSX.Element {
  const host = useMemo(
    (): GitHubCloudInlineHost => ({
      kind: 'inline',
      linkGitHubAccount: ports.linkGitHubAccount,
      repositories: ports.repositories,
    }),
    [ports],
  );
  return (
    <GitHubCloudHostContext.Provider value={host}>
      {children}
    </GitHubCloudHostContext.Provider>
  );
}

const GIT_PATH = settingsRouteToPath({ scope: 'account', page: 'git' });
const INTEGRATIONS_PATH = settingsRouteToPath({
  scope: 'account',
  page: 'integrations',
});

function useBrowserHandoffHost(): GitHubCloudBrowserHost {
  const host = useSettingsHost();
  const navigation = host.useNavigation();
  const pathname = host.usePathname();
  const path = pathname.startsWith(INTEGRATIONS_PATH)
    ? INTEGRATIONS_PATH
    : GIT_PATH;
  return useMemo(
    (): GitHubCloudBrowserHost => ({
      kind: 'browser',
      continueInBrowser: (): void => {
        navigation.openExternal(`${host.webOrigin()}${path}`);
      },
      repositories: null,
    }),
    [host, navigation, path],
  );
}

const UNUSED_HANDOFF: GitHubCloudBrowserHost = {
  kind: 'browser',
  continueInBrowser: (): void => undefined,
  repositories: null,
};

function useProvidedHostHandoff(): GitHubCloudBrowserHost {
  return UNUSED_HANDOFF;
}

export function useGitHubCloudHost(): GitHubCloudHost {
  const provided = useContext(GitHubCloudHostContext);
  const useHandoff =
    provided === null ? useBrowserHandoffHost : useProvidedHostHandoff;
  const handoff = useHandoff();
  return provided ?? handoff;
}

export function useGitHubCloudRepositoryTransport(): GitHubCloudRepositoryTransport | null {
  return useContext(GitHubCloudHostContext)?.repositories ?? null;
}
