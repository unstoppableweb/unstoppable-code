import { createHash } from 'node:crypto';
import type { OAuthDb, OAuthIssuerBinding } from './contract';

/**
 * Shared vocabulary for resolving the OAuth client asking for authorization:
 * the pre-registered registry, Client ID Metadata Documents (CIMD), and the
 * pre-authentication abuse budget (threat review T2). Normative source:
 * docs/planning/2026-10-12-web-mcp-server/contracts/connections-and-tokens.md
 * ("OAuth authorization and client rules", "T1", "T2").
 */

export type ResolvedOAuthClient = {
  /** Internal `OAuthClient.id`; never a protocol identifier. */
  oauthClientId: number;
  clientId: string;
  kind: 'pre_registered' | 'cimd';
  displayName: string;
  /** Curated domain (pre-registered) or the metadata URL's own hostname. */
  domain: string | null;
  redirectUris: readonly string[];
  /** Pre-registered owned HTTPS callbacks; always empty for CIMD. */
  ownedHttpsRedirectUris: readonly string[];
  recognizedClient: boolean;
  /** The metadata document URL's own hostname; null when none was used. */
  metadataDocumentHost: string | null;
};

export type ClientResolutionFailure =
  | { error: 'invalid_client' }
  | { error: 'temporarily_unavailable'; retryAfterSeconds: number };

export type ClientResolutionResult =
  | { ok: true; client: ResolvedOAuthClient }
  | { ok: false; failure: ClientResolutionFailure };

/**
 * Trusted request context. The route derives every field: the issuer from the
 * canonical brand host, the source digest from the edge-derived address
 * (never a forwarded header a client controls), and one absolute deadline.
 */
export type ClientResolutionContext = {
  issuer: OAuthIssuerBinding;
  /** `digestKey('source', <edge-derived address>)`. */
  sourceDigest: string;
  /** No DNS, fetch, wait or persistence may continue past this instant. */
  deadline: Date;
  signal?: AbortSignal;
};

/** Closed set of recorded failure kinds; never raw errors or content. */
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

/**
 * Failures a retry cannot fix: the document itself is wrong, so the client is
 * invalid rather than temporarily unreachable.
 */
export function isPermanentResolutionFailure(
  category: ClientResolutionFailureCategory | undefined,
): boolean {
  return (
    category === 'validation' || category === 'format' || category === 'status'
  );
}

/** T2 starting values: tunable server configuration, not policy defaults. */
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
  /** Freshness when a 200 response carries no usable cache header. */
  metadataDefaultFreshnessSeconds: 60 * 60,
} as const;

/**
 * Key scopes. Source and global budgets are deployment-wide across brand
 * aliases; URL state (lease, negative cache) is namespaced by issuer; origin
 * state (in-flight, breaker) is deployment-wide. Keys are always digests.
 */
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

/** A held lease or probe claim; only its holder may complete or release it. */
export type BudgetLease = {
  scope: string;
  holder: string;
  expiresAt: Date;
};

/**
 * A negative-cache hit carries the category the URL last failed with, so a
 * permanent failure reads as `invalid_client` instead of a rate limit. The
 * category is absent when the store failed closed.
 */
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

/**
 * The pre-authentication budget. Every method is atomic in PostgreSQL with
 * database time and fails closed (`admitted: false` / null) when the store is
 * unavailable. Lease and probe expiry never exceeds the context deadline.
 */
export interface ClientResolutionBudget {
  /** Counts every resolution attempt, cache hits included. */
  admitRequest(ctx: ClientResolutionContext): Promise<BudgetAdmission>;
  /** One outbound unit before DNS: per source and global. */
  admitOutbound(ctx: ClientResolutionContext): Promise<BudgetAdmission>;
  /** Negative-cache state for this issuer's URL. */
  checkNegativeCache(
    ctx: ClientResolutionContext,
    url: string,
  ): Promise<NegativeCacheCheck>;
  /**
   * Origin and global breakers. When a breaker is half-open the caller gets
   * its probe claim and must pass it to `completeUrlLease` or `release`.
   */
  checkBreakers(
    ctx: ClientResolutionContext,
    origin: URL,
  ): Promise<BreakerCheck>;
  /** The per-URL single-flight lease, or null while another holder has it. */
  claimUrlLease(
    ctx: ClientResolutionContext,
    url: string,
  ): Promise<BudgetLease | null>;
  /** One global and one origin in-flight slot, or null when either is full. */
  acquireInflight(
    ctx: ClientResolutionContext,
    origin: URL,
    until: Date,
  ): Promise<readonly BudgetLease[] | null>;
  /**
   * Fenced completion. In one transaction: verify `lease` is still held,
   * run `persist` (success only), record the outcome on the URL, origin and
   * global state, settle `probes`, and delete the lease. Returns
   * `lease_lost` without writing anything when the lease expired or was
   * taken over.
   */
  completeUrlLease(
    lease: BudgetLease,
    origin: URL,
    outcome: ResolutionOutcome,
    probes: readonly BudgetLease[],
    persist?: (tx: OAuthDb) => Promise<void>,
  ): Promise<'completed' | 'lease_lost'>;
  /** Release leases or probe claims; idempotent, holder-checked. */
  release(leases: readonly BudgetLease[]): Promise<void>;
}

const LOOPBACK_HTTP_HOSTS = new Set(['127.0.0.1', 'localhost']);

/**
 * Whether `value` may be stored as a client's registered redirect URI:
 * at most 2048 characters, absolute, no userinfo or fragment, and either
 * HTTPS or plain HTTP on exactly `127.0.0.1` or `localhost`.
 */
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
