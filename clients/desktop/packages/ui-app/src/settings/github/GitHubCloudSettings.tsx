'use client';

import type { JSX } from 'react';
import { GitHubCloudConnectionCard } from './GitHubCloudConnectionCard';
import { useGitHubCloudConnection } from './use-github-cloud-connection';

interface GitHubCloudSettingsProps {
  readonly userId: string;
}

export function GitHubCloudSettings({
  userId,
}: GitHubCloudSettingsProps): JSX.Element {
  const controller = useGitHubCloudConnection({ userId });
  return <GitHubCloudConnectionCard controller={controller} />;
}
