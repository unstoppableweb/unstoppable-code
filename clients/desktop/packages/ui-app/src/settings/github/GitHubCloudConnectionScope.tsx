'use client';

import type { JSX, ReactNode } from 'react';
import {
  useGitHubCloudConnection,
  type GitHubCloudConnectionController,
} from './use-github-cloud-connection';

export interface GitHubCloudConnectionScopeProps {
  readonly userId: string;
  readonly returnTo?: string;
  readonly children: (controller: GitHubCloudConnectionController) => ReactNode;
}

export function GitHubCloudConnectionScope({
  userId,
  returnTo,
  children,
}: GitHubCloudConnectionScopeProps): JSX.Element {
  const controller = useGitHubCloudConnection({ userId, returnTo });
  return <>{children(controller)}</>;
}
