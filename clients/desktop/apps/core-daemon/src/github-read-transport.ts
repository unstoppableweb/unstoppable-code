import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { CloudAccountRequestPort } from '@canopy/core-runtime/node/cloud-account/request-port';
import type { GitHubCredentialLeasePort } from '@canopy/core-runtime/node/git';
import { GitHubBrokerError } from '@canopy/core-runtime/node/github/broker/errors';
import {
  isGitHubWriteOperation,
  isValidIfNoneMatch,
  type GitHubReadTransport,
  type GitHubReadOperation,
} from '@canopy/core-runtime/node/github/daemon-github-broker';

const LEASE_TTL_MS = 30_000;
const SIGNED_OUT_CLOUD_REASONS: ReadonlySet<string> = new Set([
  'inactive',
  'no_cloud',
  'signed_out',
  'session_expired',
]);

const refused = (reason: string): GitHubBrokerError =>
  new GitHubBrokerError(
    'not_authenticated',
    `The daemon has no GitHub credential to read with (${reason}).`,
    // CAN-9827: the refusal's reason, structured, so an absent credential
    // answers as nothing sent; the message stays as it was.
    { cause: { credentialRefusal: reason } },
  );

// Only the daemon can compare these identities, even across token cache expiry.
const scopeKey = randomBytes(32);
function cliScope(material: Uint8Array): string {
  return createHmac('sha256', scopeKey).update(material).digest('hex');
}

/**
 * Why vault protection refuses an `absent` credential claim now, or `null`
 * when protection is positively established as `available`. Missing, throwing,
 * locked, unprobed, denied, key-missing or unavailable protection all fail
 * closed so Electron never treats the refusal as permission to write in
 * process.
 */
async function vaultProtectionRefusal(
  vaultProtection: (() => Promise<string>) | undefined,
): Promise<'locked' | 'unavailable' | null> {
  if (!vaultProtection) return 'unavailable';
  let state: string;
  try {
    state = await vaultProtection();
  } catch {
    return 'unavailable';
  }
  if (state === 'available') return null;
  return state === 'locked' ? 'locked' : 'unavailable';
}

async function refusalReason(
  reason: string,
  vaultProtection: (() => Promise<string>) | undefined,
): Promise<string> {
  if (reason !== 'absent') return reason;
  return (await vaultProtectionRefusal(vaultProtection)) ?? 'absent';
}

/**
 * A null desktop epoch says nothing about vault availability. Ask the same
 * lease port as the transport before entering a read model or a paused queue.
 * Any caller's dispatch, read or write, is served by `gh` when the vault has
 * no PAT to give, locked or unavailable included (Rulings 13:12 and 13:51
 * Dec 15). Only an explicit absent refusal while vault protection is
 * positively `available` permits a legacy write
 * (`core.pullRequest.noCredential`). A PAT that appeared since the epoch read
 * must wait for a new dispatch.
 */
export async function resolveGitHubCliScope(
  leases: GitHubCredentialLeasePort,
  operation: GitHubReadOperation,
  vaultProtection?: () => Promise<string>,
): Promise<string> {
  const minted = await leases.mint({
    audience: {
      operation,
      key: randomUUID(),
      githubCliFallback: true,
    },
    purpose: isGitHubWriteOperation(operation)
      ? 'github-api-write'
      : 'github-api',
    expiresAt: performance.now() + LEASE_TTL_MS,
  });
  if (minted.kind === 'refused')
    throw refused(await refusalReason(minted.reason, vaultProtection));
  try {
    const identity = await minted.lease.deliver(minted.lease, cliScope);
    if (identity.kind === 'refused')
      throw refused(await refusalReason(identity.reason, vaultProtection));
    return identity.value;
  } finally {
    minted.lease.revoke();
  }
}

/** Purpose-bound credential scope hash (never exposes token bytes). */
export type GitHubDerivedScopePurpose = 'pr-tracking' | 'reference-preview';

const deriveCredentialScope = (prefix: string, material: Uint8Array): string =>
  createHash('sha256')
    .update(prefix)
    .update(material)
    .digest('base64url')
    .slice(0, 24);

export async function resolveGitHubDerivedCredentialScope(options: {
  readonly leases: GitHubCredentialLeasePort;
  readonly operation: GitHubReadOperation;
  readonly purpose: GitHubDerivedScopePurpose;
  readonly githubCli: boolean;
  readonly credentialEpoch: () => Promise<string | null>;
  readonly cloudAccount?: Pick<CloudAccountRequestPort, 'current'>;
}): Promise<string | null> {
  let prefix = 'github-pr-tracking\0';
  if (options.purpose === 'reference-preview') {
    const cur = options.cloudAccount
      ? await options.cloudAccount.current()
      : null;
    if (
      cur &&
      cur.kind !== 'ready' &&
      !SIGNED_OUT_CLOUD_REASONS.has(cur.reason)
    )
      throw new Error('Cloud account state is unavailable.');
    prefix = `github-reference-preview\0${cur?.kind === 'ready' ? (cur.accountId ?? '') : ''}\0`;
  }
  const eligible =
    (await options.credentialEpoch()) === null && options.githubCli;
  const minted = await options.leases.mint({
    purpose: 'github-api',
    audience: {
      operation: options.operation,
      key: randomUUID(),
      ...(eligible && { githubCliFallback: true as const }),
    },
    expiresAt: performance.now() + LEASE_TTL_MS,
  });
  if (minted.kind !== 'minted') return null;
  try {
    const delivered = await minted.lease.deliver(minted.lease, (m) =>
      deriveCredentialScope(prefix, m),
    );
    return delivered.kind === 'delivered' ? delivered.value : null;
  } finally {
    minted.lease.revoke();
  }
}

/** The header GitHub expects: a JWT as bearer, any other token as `token`. */
export function authorizationFor(material: Uint8Array): string {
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
  return async ({
    audience,
    method,
    path,
    body,
    ifNoneMatch,
    signal,
    githubCliScope,
    credentialScope,
    stands,
  }) => {
    if (
      (method === 'GET' && body !== undefined) ||
      (ifNoneMatch !== undefined &&
        (method !== 'GET' ||
          path === undefined ||
          !isValidIfNoneMatch(ifNoneMatch)))
    )
      throw new GitHubBrokerError(
        'permission_denied',
        'Invalid read-only request or conditional header.',
      );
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
    // The caller's check, made last: after the lease is minted and the
    // credential delivered, right before the request goes out.
    let fell = false;
    try {
      signal.throwIfAborted();
      const delivered = await minted.lease.deliver(lease, (material) => {
        if (stands !== undefined && !stands()) {
          fell = true;
          return null;
        }
        // A queued request must never spend a different account's quota.
        if (
          (githubCliScope !== undefined &&
            cliScope(material) !== githubCliScope) ||
          (credentialScope !== undefined &&
            deriveCredentialScope('github-pr-tracking\0', material) !==
              credentialScope)
        )
          return null;
        const authorization = authorizationFor(material);
        if (/[\r\n\0]/.test(authorization)) return null;
        return send(`${apiUrl}${path ?? '/graphql'}`, {
          method: method ?? 'POST',
          headers: {
            accept: 'application/vnd.github+json',
            ...(body === undefined
              ? {}
              : { 'content-type': 'application/json; charset=utf-8' }),
            ...(ifNoneMatch === undefined
              ? {}
              : { 'if-none-match': ifNoneMatch }),
            'user-agent': 'core-daemon',
            authorization,
          },
          ...(body === undefined ? {} : { body }),
          // A write's call answers a redirect as itself, followed nowhere, so
          // the write client refuses it (or the branch read takes it as no
          // branch) and nothing retries it. A read still fails on one.
          redirect: path === undefined ? 'error' : 'manual',
          signal,
        });
      });
      if (fell)
        throw new GitHubBrokerError(
          'cancelled',
          'The GitHub request no longer stands.',
        );
      if (delivered.kind !== 'delivered') throw refused(delivered.reason);
      if (delivered.value === null) throw refused('stale');
      return await delivered.value;
    } finally {
      minted.lease.revoke();
    }
  };
}
