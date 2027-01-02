import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { CloudAccountRequestPort } from '@canopy/core-runtime/node/cloud-account/request-port';
import type { GitHubCredentialLeasePort } from '@canopy/core-runtime/node/git';
import {
  GITHUB_PAT_NEEDS_APP_REFUSAL,
  GitHubBrokerError,
} from '@canopy/core-runtime/node/github/broker/errors';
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
    { cause: { credentialRefusal: reason } },
  );

const scopeKey = randomBytes(32);
function cliScope(material: Uint8Array): string {
  return createHmac('sha256', scopeKey).update(material).digest('hex');
}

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
  readonly accountIdentity?: string;
}): Promise<string | null> {
  let prefix = 'github-pr-tracking\0';
  if (options.accountIdentity !== undefined) {
    prefix = `github-reference-preview\0${options.accountIdentity}\0`;
  } else if (options.purpose === 'reference-preview') {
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

export function authorizationFor(material: Uint8Array): string {
  const bare = new TextDecoder()
    .decode(material)
    .replace(/^(token|bearer) +/i, '');
  return bare.split('.').length === 3 ? `bearer ${bare}` : `token ${bare}`;
}

export function createDaemonGitHubReadTransport(options: {
  readonly leases: GitHubCredentialLeasePort;
  readonly needsApp?: () => Promise<boolean>;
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
    if (minted.kind !== 'minted')
      throw refused(
        minted.reason === 'absent' && (await options.needsApp?.()) === true
          ? GITHUB_PAT_NEEDS_APP_REFUSAL
          : minted.reason,
      );
    let fell = false;
    try {
      signal.throwIfAborted();
      const delivered = await minted.lease.deliver(lease, (material) => {
        if (stands !== undefined && !stands()) {
          fell = true;
          return null;
        }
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
