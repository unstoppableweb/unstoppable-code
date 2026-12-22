import type { CloudAccountAuthority } from '../cloud-account/authority';
import {
  applyCloudAccountHeader,
  CloudAccountAuthorizationError,
  type CloudAccountHeaderAuthorization,
} from '../cloud-account/gateway-authorization';
import type {
  ModelGatewayCustody,
  ModelGatewayCustodyChange,
  ModelGatewayCustodyFailure,
} from '../vault/model-gateway-custody';
import type { ModelGatewayRejectionIdentity } from '../vault/model-gateway-document';

/**
 * CAN-10600 (G-4a): gateway key custody as per-attempt header presentations
 * for the daemon's gateway broker. Mirrors the Cloud account port: a lease is
 * a handle, not a key, applied once in the tick its request is sent, and
 * retired (its header stripped) when the route's account, key family or
 * device use changes. The rejection identity a lease names stays here; a 401
 * reaches custody only through the route that leased the key.
 */

export interface ModelGatewayRouteTarget {
  readonly variant: 'account' | 'device';
  /** Account routes only: a lease for any other account answers `accountChanged`. */
  readonly expectedAccountId?: string;
  readonly organizationId: string;
  readonly gatewayId?: string;
  readonly baseUrl: string;
}

export interface ModelGatewayAuthorizationLease extends CloudAccountHeaderAuthorization {
  /** The key's `updatedAt`: the generation a route binds and a 401 names. */
  readonly credentialVersion: string;
  /** The endpoint custody saved the key for, as it stores it. */
  readonly endpoint: string;
  /** Once only. Throws CloudAccountAuthorizationError if retired before delivery. */
  apply(headers: Headers): void;
  /** Strips the presented header and retires this lease. Idempotent. */
  release(): void;
}

export type ModelGatewayRouteLeaseResult =
  | {
      readonly kind: 'available';
      readonly lease: ModelGatewayAuthorizationLease;
    }
  /** An invalidation landed during the read: read again. */
  | { readonly kind: 'stale' }
  | { readonly kind: 'missing' | 'closed' }
  | ModelGatewayCustodyFailure;

/** What has retired leases so far; a lease taken at an older fence is `stale`. */
export interface ModelGatewayRouteFence {
  readonly epoch: number;
  readonly family: number;
}

export interface ModelGatewayRouteAuthorization {
  /**
   * The gateway this route reads keys from for its life, never a moved
   * default's; null names none (the device, or an unnamed gateway).
   */
  readonly gatewayId: string | null;
  fence(): ModelGatewayRouteFence;
  /** Nothing has retired leases since `at`, and the port and route are open. */
  current(at: ModelGatewayRouteFence): boolean;
  /**
   * The route's key, current since `fence` (by default, since the call) until
   * it is applied.
   */
  lease(fence?: ModelGatewayRouteFence): Promise<ModelGatewayRouteLeaseResult>;
  /**
   * A gateway's 401 for the key version this route leased. Only that exact
   * key is marked; a version this route never leased is `unknown`. Either
   * way, from the call on, this route never presents that version again.
   */
  reject(
    credentialVersion: string,
  ): Promise<
    | { readonly kind: 'recorded' | 'ignored' | 'stale' | 'unknown' | 'closed' }
    | ModelGatewayCustodyFailure
  >;
  /** Retires this route's live leases; later reads answer `closed`. */
  dispose(): void;
}

export interface ModelGatewayAuthorizationPort {
  /**
   * An account target without a `gatewayId` is pinned to the gateway its
   * account resolves now; any other to its own `gatewayId`, if any.
   */
  bind(
    target: ModelGatewayRouteTarget,
  ): Promise<ModelGatewayRouteAuthorization>;
  /** Retires every lease; later reads answer `closed`. */
  dispose(): void;
}

/** Leased versions a route remembers for a late 401; older ones are dropped. */
const MAX_REJECTABLE_VERSIONS = 8;

const FAMILY: Readonly<
  Record<
    ModelGatewayRouteTarget['variant'],
    ModelGatewayCustodyChange['family']
  >
> = {
  account: 'model-gateway',
  device: 'local-model-gateway',
};

export function createModelGatewayAuthorizationPort(options: {
  readonly custody: Pick<
    ModelGatewayCustody,
    'authorize' | 'lease' | 'reject' | 'onChange'
  >;
  /** The daemon's Cloud account; absent on a host with none. */
  readonly cloudAccount?: Pick<
    CloudAccountAuthority,
    'onAccountChanged' | 'onCustodyInvalidated'
  >;
  /** This computer's gateway opt-outs changed. */
  readonly onDeviceUseChange?: (listener: () => void) => () => void;
}): ModelGatewayAuthorizationPort {
  let closed = false;
  // Account, custody and device-use changes retire every lease; a key write
  // retires only its own family's, so an unrelated save never stalls a route.
  let epoch = 0;
  const familyEpochs: Record<ModelGatewayCustodyChange['family'], number> = {
    'model-gateway': 0,
    'local-model-gateway': 0,
  };
  const releases = new Map<() => void, ModelGatewayCustodyChange['family']>();
  const retire = (family?: ModelGatewayCustodyChange['family']): void => {
    if (family) familyEpochs[family] += 1;
    else epoch += 1;
    for (const [release, leased] of [...releases])
      if (!family || leased === family) release();
  };
  const unsubscribes = [
    options.custody.onChange((change) => retire(change.family)),
    options.cloudAccount?.onAccountChanged(() => retire()),
    options.cloudAccount?.onCustodyInvalidated?.(() => retire()),
    options.onDeviceUseChange?.(() => retire()),
  ];

  /**
   * The gateway an unnamed account target resolves to now. A device target
   * is never authorized here: with its document unreadable, custody can
   * resolve the account's slot instead.
   */
  const resolveGatewayId = async (
    target: ModelGatewayRouteTarget,
  ): Promise<string | null> => {
    if (target.gatewayId !== undefined) return target.gatewayId;
    if (target.variant !== 'account') return null;
    try {
      const authorized = await options.custody.authorize({
        expectedAccountId: target.expectedAccountId ?? null,
        organizationId: target.organizationId,
        baseUrl: target.baseUrl,
      });
      // A failure here is the lease's to answer.
      return authorized.kind === 'authorized' ? authorized.gatewayId : null;
    } catch {
      return null;
    }
  };

  return {
    bind: async (target): Promise<ModelGatewayRouteAuthorization> => {
      const gatewayId = await resolveGatewayId(target);
      const family = FAMILY[target.variant];
      /** Each live lease's release, by the key version it presents. */
      const owned = new Map<() => void, string>();
      const rejections = new Map<string, ModelGatewayRejectionIdentity>();
      // Versions a gateway answered 401 for: never presented again on this
      // route, whatever custody's mark of them comes to.
      const rejected = new Set<string>();
      let disposed = false;
      const fence = (): ModelGatewayRouteFence => ({
        epoch,
        family: familyEpochs[family],
      });
      const current = (at: ModelGatewayRouteFence): boolean =>
        !closed &&
        !disposed &&
        at.epoch === epoch &&
        at.family === familyEpochs[family];
      return {
        gatewayId,
        fence,
        current,
        lease: async (at = fence()): Promise<ModelGatewayRouteLeaseResult> => {
          if (closed || disposed) return { kind: 'closed' };
          const read = await options.custody.lease({
            ...(target.variant === 'account'
              ? { expectedAccountId: target.expectedAccountId ?? null }
              : {}),
            organizationId: target.organizationId,
            ...(gatewayId === null ? {} : { gatewayId }),
            baseUrl: target.baseUrl,
          });
          // A read that outlived the route registers no lease.
          if (closed || disposed) return { kind: 'closed' };
          // Before the failure kinds: a failure read across a change is
          // read again too.
          if (!current(at)) return { kind: 'stale' };
          if (read.kind !== 'available') return read;
          // An unnamed lease reads the default's key; once that key names a
          // gateway, whose the route's key was is unknown.
          if (
            (gatewayId === null && read.rejection.gatewayId !== null) ||
            rejected.has(read.credentialVersion)
          )
            return { kind: 'missing' };
          rejections.delete(read.credentialVersion);
          rejections.set(read.credentialVersion, read.rejection);
          for (const version of rejections.keys()) {
            if (rejections.size <= MAX_REJECTABLE_VERSIONS) break;
            rejections.delete(version);
          }
          let key: string | null = read.value;
          let applied: Headers | undefined;
          const release = (): void => {
            // A gateway that reads `x-api-key` holds the key there instead.
            applied?.delete('authorization');
            applied?.delete('x-api-key');
            applied = undefined;
            key = null;
            releases.delete(release);
            owned.delete(release);
          };
          releases.set(release, family);
          owned.set(release, read.credentialVersion);
          const lease: ModelGatewayAuthorizationLease = Object.freeze({
            credentialVersion: read.credentialVersion,
            endpoint: read.rejection.endpoint,
            apply: (headers: Headers): void => {
              if (!current(at) || key === null || applied) {
                release();
                headers.delete('authorization');
                throw new CloudAccountAuthorizationError('stale-lease');
              }
              const credential = key;
              key = null;
              applyCloudAccountHeader(headers, credential);
              applied = headers;
            },
            release,
          });
          return { kind: 'available', lease };
        },
        reject: async (credentialVersion) => {
          if (closed) return { kind: 'closed' };
          // Fenced before custody's write: a lease of that version, live or
          // read meanwhile, is never applied.
          rejected.add(credentialVersion);
          for (const [release, version] of [...owned])
            if (version === credentialVersion) release();
          const rejection = rejections.get(credentialVersion);
          if (!rejection) return { kind: 'unknown' };
          return options.custody.reject({ rejection, status: 401 });
        },
        dispose: (): void => {
          disposed = true;
          for (const release of [...owned.keys()]) release();
          rejections.clear();
        },
      };
    },
    dispose: (): void => {
      if (closed) return;
      closed = true;
      for (const unsubscribe of unsubscribes) unsubscribe?.();
      retire();
    },
  };
}
