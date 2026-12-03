import type { WorkerGitRemoteOrigin } from '@canopy/protocol/canopy-core';

/**
 * The URL the GitHub remote parse reads for a daemon-read `origin`
 * (CAN-4729), or `null` for a local or absent one. The endpoint drops an
 * scp-like URL's userinfo, which the parse keys on, so a GitHub
 * `github.com:owner/repo` is read as Git's `git@` form.
 */
export function remoteUrlOfRemoteOrigin(
  origin: WorkerGitRemoteOrigin,
): string | null {
  if (origin.state !== 'configured' || origin.endpoint.kind !== 'network')
    return null;
  const { url } = origin.endpoint;
  return url.startsWith('github.com:') ? `git@${url}` : url;
}
