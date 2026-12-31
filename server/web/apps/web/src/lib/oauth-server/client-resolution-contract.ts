import { createHash } from 'node:crypto';
import type { OAuthDb, OAuthIssuerBinding } from './contract';

export type ResolvedOAuthClient = {
  oauthClientId: number;
  clientId: string;
  kind: 'pre_registered' | 'cimd';
  displayName: string;
  domain: string | null;
  redirectUris: readonly string[];
  ownedHttpsRedirectUris: readonly string[];
  recognizedClient: boolean;
  metadataDocumentHost: string | null;
};

export type ClientResolutionFailure =
  | { error: 'invalid_client' }
  | { error: 'temporarily_unavailable'; retryAfterSeconds: number };

export type ClientResolutionResult =
  | { ok: true; client: ResolvedOAuthClient }
  | { ok: false; failure: ClientResolutionFailure };

export type ClientResolutionContext = {
  issuer: OAuthIssuerBinding;
  sourceDigest: string;
  deadline: Date;
  signal?: AbortSignal;
};

export const CLIENT_RESOLUTION_FAILURE_CATEGORIES = [
  'dns',
  'address',
  'connect',
  'status',
  'size',
  'timeout',
  'format',
  'validation',
] as const;
export type ClientResolutionFailureCategory =
  (typeof CLIENT_RESOLUTION_FAILURE_CATEGORIES)[number];

export function isPermanentResolutionFailure(
  category: ClientResolutionFailureCategory | undefined,
): boolean {
  return (
    category === 'validation' || category === 'format' || category === 'status'
  );
}

export const CLIENT_RESOLUTION_LIMITS = {
  windowSeconds: 60,
  requestsPerSource: 20,
  requestsGlobal: 300,
  outboundPerSource: 5,
  outboundGlobal: 100,
  inflightGlobal: 16,
  inflightPerOrigin: 2,
  urlLeaseSeconds: 12,
  fetchTimeoutMs: 10_000,
  fetchMaxBytes: 32 * 1024,
  negativeInitialSeconds: 30,
  negativeMaxSeconds: 600,
  keyCap: 10_000,
  idleRetentionSeconds: 24 * 60 * 60,
  originBreakerMinAttempts: 20,
  originBreakerFailureRatio: 0.5,
  originBreakerOpenSeconds: 120,
  originBreakerMaxSeconds: 600,
  globalBreakerFailures: 50,
  globalBreakerOpenSeconds: 60,
  globalBreakerMaxSeconds: 600,
  metadataMaxFreshnessSeconds: 24 * 60 * 60,
  metadataDefaultFreshnessSeconds: 60 * 60,
} as const;

export function digestKey(namespace: string, value: string): string {
  return createHash('sha256').update(`${namespace}\0${value}`).digest('hex');
}

export function urlScope(issuer: OAuthIssuerBinding, url: string): string {
  return digestKey('url', `${issuer.issuerUrl}\0${url}`);
}

export function originScope(url: URL): string {
  return digestKey('origin', url.origin);
}

export type BudgetAdmission =
  | { admitted: true }
  | { admitted: false; retryAfterSeconds: number };

export type BudgetLease = {
  scope: string;
  holder: string;
  expiresAt: Date;
};

export type NegativeCacheCheck =
  | { admitted: true }
  | {
      admitted: false;
      retryAfterSeconds: number;
      category?: ClientResolutionFailureCategory;
    };

export type BreakerCheck =
  | { admitted: true; probes: readonly BudgetLease[] }
  | { admitted: false; retryAfterSeconds: number };

export type ResolutionOutcome =
  | { success: true }
  | { success: false; category: ClientResolutionFailureCategory };

export interface ClientResolutionBudget {
  admitRequest(ctx: ClientResolutionContext): Promise<BudgetAdmission>;
  admitOutbound(ctx: ClientResolutionContext): Promise<BudgetAdmission>;
  checkNegativeCache(
    ctx: ClientResolutionContext,
    url: string,
  ): Promise<NegativeCacheCheck>;
  checkBreakers(
    ctx: ClientResolutionContext,
    origin: URL,
  ): Promise<BreakerCheck>;
  claimUrlLease(
    ctx: ClientResolutionContext,
    url: string,
  ): Promise<BudgetLease | null>;
  acquireInflight(
    ctx: ClientResolutionContext,
    origin: URL,
    until: Date,
  ): Promise<readonly BudgetLease[] | null>;
  completeUrlLease(
    lease: BudgetLease,
    origin: URL,
    outcome: ResolutionOutcome,
    probes: readonly BudgetLease[],
    persist?: (tx: OAuthDb) => Promise<void>,
  ): Promise<'completed' | 'lease_lost'>;
  release(leases: readonly BudgetLease[]): Promise<void>;
}

const LOOPBACK_HTTP_HOSTS = new Set(['127.0.0.1', 'localhost']);

export function isValidRegisteredRedirectUri(value: string): boolean {
  if (value.length === 0 || value.length > 2048 || !URL.canParse(value)) {
    return false;
  }
  const url = new URL(value);
  if (url.username || url.password || url.hash || value.includes('#')) {
    return false;
  }
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && LOOPBACK_HTTP_HOSTS.has(url.hostname);
}

export function isLoopbackRedirectUri(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === 'http:' && LOOPBACK_HTTP_HOSTS.has(url.hostname);
}
