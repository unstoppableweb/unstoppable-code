import { createHash } from 'node:crypto';
import {
  loadGhCliToken,
  loadStoredPat,
  resolveGitHubToken,
  resolveGitHubTokenWithSource,
  type GitHubTokenSource,
} from '../github-auth';
import {
  GitHubBrokerError,
  GitHubBrokerLeaseExpiredError,
} from '@canopy/core-runtime/node/github/broker/errors';

type LeaseRecord =
  | { kind: 'default' }
  | {
      kind: 'pinned';
      source: GitHubBrokerCredentialSource;
      fingerprint: string;
      revoked: boolean;
      expiresAt: number;
    };

class Lease {
  readonly #record: LeaseRecord;

  private constructor(record: LeaseRecord) {
    this.#record = record;
    Object.freeze(this);
  }

  static mint(record: LeaseRecord): Lease {
    return new Lease(record);
  }

  static recordOf(lease: unknown): LeaseRecord | undefined {
    return typeof lease === 'object' && lease !== null && #record in lease
      ? lease.#record
      : undefined;
  }

  toJSON(): string {
    return '[GitHubBrokerCredentialLease]';
  }
}

export type GitHubBrokerCredentialLease = Lease;

export function isGitHubBrokerCredentialLease(
  value: unknown,
): value is GitHubBrokerCredentialLease {
  return Lease.recordOf(value) !== undefined;
}

export type GitHubBrokerCredentialSource = 'resolved' | 'pat' | 'gh-cli';

export type GitHubBrokerCredentialTokenFamily =
  | 'fine-grained'
  | 'classic'
  | 'other';

export interface GitHubBrokerCredentialGrant {
  lease: GitHubBrokerCredentialLease;
  source: Exclude<GitHubTokenSource, 'none'>;
  tokenFamily: GitHubBrokerCredentialTokenFamily;
}

export type GitHubBrokerCredentialScopePurpose =
  | { kind: 'pr-tracking' }
  | { kind: 'reference-preview'; accountIdentity: string };

export const GITHUB_BROKER_LEASE_TTL_MS = 65 * 60_000;

const FINE_GRAINED_PAT_PREFIX = 'github_pat_';
const CLASSIC_PAT_PREFIXES = ['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_'];

function recordOf(lease: GitHubBrokerCredentialLease): LeaseRecord {
  const record = Lease.recordOf(lease);
  if (!record) {
    throw new GitHubBrokerError(
      'not_authenticated',
      'The GitHub credential lease was not issued by the credential port.',
    );
  }
  return record;
}

function fingerprintOf(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function tokenFamilyOf(token: string): GitHubBrokerCredentialTokenFamily {
  if (token.startsWith(FINE_GRAINED_PAT_PREFIX)) return 'fine-grained';
  if (CLASSIC_PAT_PREFIXES.some((prefix) => token.startsWith(prefix))) {
    return 'classic';
  }
  return 'other';
}

function authorizationHeaderFor(token: string): string {
  const bare = token.replace(/^(token|bearer) +/i, '');
  return bare.split('.').length === 3 ? `bearer ${bare}` : `token ${bare}`;
}

async function readSource(
  source: GitHubBrokerCredentialSource,
): Promise<{ token: string; source: GitHubTokenSource }> {
  if (source === 'pat') {
    return { token: (await loadStoredPat()).trim(), source: 'pat' };
  }
  if (source === 'gh-cli') {
    return { token: (await loadGhCliToken()).trim(), source: 'gh-cli' };
  }
  const resolved = await resolveGitHubTokenWithSource();
  return { token: resolved.token.trim(), source: resolved.source };
}

const DEFAULT_LEASE = Lease.mint({ kind: 'default' });

function assertLive(record: LeaseRecord): void {
  if (record.kind === 'default') return;
  if (record.revoked) {
    throw new GitHubBrokerError(
      'not_authenticated',
      'The GitHub credential lease was revoked.',
    );
  }
  if (Date.now() >= record.expiresAt) throw new GitHubBrokerLeaseExpiredError();
}

async function withPinnedToken<T>(
  record: Extract<LeaseRecord, { kind: 'pinned' }>,
  use: (token: string) => T,
): Promise<T> {
  assertLive(record);
  const { token } = await readSource(record.source).catch(() => ({
    token: '',
  }));
  assertLive(record);
  if (!token || fingerprintOf(token) !== record.fingerprint) {
    throw new GitHubBrokerError(
      'not_authenticated',
      'The GitHub credential this lease was issued for is no longer available.',
    );
  }
  return use(token);
}

export interface GitHubBrokerCredentialPort {
  readonly defaultLease: GitHubBrokerCredentialLease;
  lease(
    source: GitHubBrokerCredentialSource,
  ): Promise<GitHubBrokerCredentialGrant | null>;
  authorize(lease: GitHubBrokerCredentialLease): Promise<string>;
  verify(lease: GitHubBrokerCredentialLease): Promise<void>;
  assertLive(lease: GitHubBrokerCredentialLease): void;
  scopeId(lease: GitHubBrokerCredentialLease): string;
  isDefault(lease: GitHubBrokerCredentialLease): boolean;
  derivedScope(
    lease: GitHubBrokerCredentialLease,
    purpose: GitHubBrokerCredentialScopePurpose,
  ): Promise<string>;
  revoke(lease: GitHubBrokerCredentialLease): void;
}

function derive(
  token: string,
  purpose: GitHubBrokerCredentialScopePurpose,
): string {
  const material =
    purpose.kind === 'pr-tracking'
      ? `github-pr-tracking\0${token}`
      : `github-reference-preview\0${purpose.accountIdentity}\0${token}`;
  return createHash('sha256').update(material).digest('base64url').slice(0, 24);
}

const port: GitHubBrokerCredentialPort = {
  defaultLease: DEFAULT_LEASE,

  async lease(source) {
    const mintedAt = Date.now();
    const read = await readSource(source).catch(() => null);
    if (!read?.token || read.source === 'none') return null;
    return {
      lease: Lease.mint({
        kind: 'pinned',
        source,
        fingerprint: fingerprintOf(read.token),
        revoked: false,
        expiresAt: mintedAt + GITHUB_BROKER_LEASE_TTL_MS,
      }),
      source: read.source,
      tokenFamily: tokenFamilyOf(read.token),
    };
  },

  async authorize(lease) {
    const record = recordOf(lease);
    if (record.kind === 'default') {
      const token = (await resolveGitHubToken()).trim();
      if (!token) {
        throw new GitHubBrokerError(
          'not_authenticated',
          'No GitHub token is available. Configure a PAT or sign in with the GitHub CLI.',
        );
      }
      return authorizationHeaderFor(token);
    }
    return withPinnedToken(record, authorizationHeaderFor);
  },

  async verify(lease) {
    const record = recordOf(lease);
    if (record.kind === 'default') {
      if (!(await resolveGitHubToken()).trim()) {
        throw new GitHubBrokerError(
          'not_authenticated',
          'No GitHub token is available. Configure a PAT or sign in with the GitHub CLI.',
        );
      }
      return;
    }
    await withPinnedToken(record, () => undefined);
  },

  assertLive(lease) {
    assertLive(recordOf(lease));
  },

  scopeId(lease) {
    const record = recordOf(lease);
    return record.kind === 'default'
      ? 'resolved'
      : `custom:${record.fingerprint}`;
  },

  isDefault(lease) {
    return recordOf(lease).kind === 'default';
  },

  async derivedScope(lease, purpose) {
    const record = recordOf(lease);
    if (record.kind === 'default') {
      throw new GitHubBrokerError(
        'not_authenticated',
        'A derived GitHub credential scope needs a pinned lease.',
      );
    }
    return withPinnedToken(record, (token) => derive(token, purpose));
  },

  revoke(lease) {
    const record = recordOf(lease);
    if (record.kind === 'pinned') record.revoked = true;
  },
};

export function getGitHubBrokerCredentialPort(): GitHubBrokerCredentialPort {
  return port;
}
