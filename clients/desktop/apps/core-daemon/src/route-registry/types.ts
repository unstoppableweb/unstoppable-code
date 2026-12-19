/**
 * Per-domain control-plane route registration slice for `core-daemon`.
 *
 * Each domain module under `apps/core-daemon/src/route-registry/` declares its
 * own lease-bound and same-key-fenced operation lists and prefixes so domain
 * PRs edit only their own registry file instead of `daemon.ts`.
 */
export interface DaemonRouteRegistryDomain {
  /** Exact operation names bound to an active client lease on the control plane. */
  readonly leaseBoundOperations?: readonly string[];
  /** Operation name prefixes bound to an active client lease on the control plane. */
  readonly leaseBoundPrefixes?: readonly string[];
  /** Exact operation names eligible for same-idempotency-key fencing on the control plane. */
  readonly sameKeyFencedOperations?: readonly string[];
  /** Operation name prefixes eligible for same-idempotency-key fencing on the control plane. */
  readonly sameKeyFencedPrefixes?: readonly string[];
}
