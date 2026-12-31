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

export interface ModelGatewayRouteTarget {
  readonly variant: 'account' | 'device';
  readonly expectedAccountId?: string;
  readonly organizationId: string;
  readonly gatewayId?: string;
  readonly baseUrl: string;
}

export interface ModelGatewayAuthorizationLease extends CloudAccountHeaderAuthorization {
  readonly credentialVersion: string;
  readonly endpoint: string;
  apply(headers: Headers): void;
  release(): void;
}

export type ModelGatewayRouteLeaseResult =
  | {
      readonly kind: 'available';
      readonly lease: ModelGatewayAuthorizationLease;
    }
  | { readonly kind: 'stale' }
  | { readonly kind: 'missing' | 'closed' }
  | ModelGatewayCustodyFailure;

export interface ModelGatewayRouteFence {
  readonly epoch: number;
  readonly family: number;
}

export interface ModelGatewayRouteAuthorization {
  readonly gatewayId: string | null;
  fence(): ModelGatewayRouteFence;
  current(at: ModelGatewayRouteFence): boolean;
  lease(fence?: ModelGatewayRouteFence): Promise<ModelGatewayRouteLeaseResult>;
  reject(
    credentialVersion: string,
  ): Promise<
    | { readonly kind: 'recorded' | 'ignored' | 'stale' | 'unknown' | 'closed' }
    | ModelGatewayCustodyFailure
  >;
  dispose(): void;
}

export interface ModelGatewayAuthorizationPort {
  bind(
    target: ModelGatewayRouteTarget,
  ): Promise<ModelGatewayRouteAuthorization>;
  dispose(): void;
}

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
  readonly cloudAccount?: Pick<
    CloudAccountAuthority,
    'onAccountChanged' | 'onCustodyInvalidated'
  >;
  readonly onDeviceUseChange?: (listener: () => void) => () => void;
}): ModelGatewayAuthorizationPort {
  let closed = false;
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
      return authorized.kind === 'authorized' ? authorized.gatewayId : null;
    } catch {
      return null;
    }
  };

  return {
    bind: async (target): Promise<ModelGatewayRouteAuthorization> => {
      const gatewayId = await resolveGatewayId(target);
      const family = FAMILY[target.variant];
      const owned = new Map<() => void, string>();
      const rejections = new Map<string, ModelGatewayRejectionIdentity>();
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
          if (closed || disposed) return { kind: 'closed' };
          if (!current(at)) return { kind: 'stale' };
          if (read.kind !== 'available') return read;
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
