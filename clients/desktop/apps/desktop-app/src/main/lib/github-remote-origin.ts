import type { WorkerGitRemoteOrigin } from '@canopy/protocol/canopy-core';

export function remoteUrlOfRemoteOrigin(
  origin: WorkerGitRemoteOrigin,
): string | null {
  if (origin.state !== 'configured' || origin.endpoint.kind !== 'network')
    return null;
  const { url } = origin.endpoint;
  return url.startsWith('github.com:') ? `git@${url}` : url;
}
