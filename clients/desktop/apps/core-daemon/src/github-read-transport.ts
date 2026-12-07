import type { GitHubCredentialLeasePort } from '@canopy/core-runtime/node/git';
import { GitHubBrokerError } from '@canopy/core-runtime/node/github/broker/errors';
import {
  isGitHubWriteOperation,
  type GitHubReadTransport,
} from '@canopy/core-runtime/node/github/daemon-github-broker';

const LEASE_TTL_MS = 30_000;

/** The header GitHub expects: a JWT as bearer, any other token as `token`. */
function authorizationFor(material: Uint8Array): string {
  const bare = new TextDecoder()
    .decode(material)
    .replace(/^(token|bearer) +/i, '');
  return bare.split('.').length === 3 ? `bearer ${bare}` : `token ${bare}`;
}

/**
 * The daemon's GitHub transport (CAN-4109): each request mints its own
 * single-use lease for the dispatch's audience, `github-api` for a read and
 * `github-api-write` for a pull request write's calls, delivers the
 * credential into that one request's `authorization` header while the lease
 * admits it, and revokes the lease when GitHub's response arrives. Nothing
 * keeps the credential, a refused lease sends nothing, and no redirect is
 * followed: a write's call returns the 3xx as its answer, a read fails on it.
 */
export function createDaemonGitHubReadTransport(options: {
  readonly leases: GitHubCredentialLeasePort;
  readonly fetch?: typeof fetch;
  readonly apiUrl?: string;
}): GitHubReadTransport {
  const send = options.fetch ?? fetch;
  const apiUrl = options.apiUrl ?? 'https://api.github.com';
  const refused = (reason: string): GitHubBrokerError =>
    new GitHubBrokerError(
      'not_authenticated',
      `The daemon has no GitHub credential to read with (${reason}).`,
    );
  return async ({ audience, method, path, body, signal }) => {
    const lease = {
      purpose: isGitHubWriteOperation(audience.operation)
        ? 'github-api-write'
        : 'github-api',
      audience,
    } as const;
    const minted = await options.leases.mint({
      ...lease,
      expiresAt: performance.now() + LEASE_TTL_MS,
    });
    if (minted.kind !== 'minted') throw refused(minted.reason);
    try {
      signal.throwIfAborted();
      const delivered = await minted.lease.deliver(lease, (material) =>
        send(`${apiUrl}${path ?? '/graphql'}`, {
          method: method ?? 'POST',
          headers: {
            accept: 'application/vnd.github+json',
            ...(body === undefined
              ? {}
              : { 'content-type': 'application/json; charset=utf-8' }),
            'user-agent': 'core-daemon',
            authorization: authorizationFor(material),
          },
          ...(body === undefined ? {} : { body }),
          // A write's call answers a redirect as itself, followed nowhere, so
          // the write client refuses it (or the branch read takes it as no
          // branch) and nothing retries it. A read still fails on one.
          redirect: path === undefined ? 'error' : 'manual',
          signal,
        }),
      );
      if (delivered.kind !== 'delivered') throw refused(delivered.reason);
      return await delivered.value;
    } finally {
      minted.lease.revoke();
    }
  };
}
