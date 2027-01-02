import type { PlatformStartupClaim } from './platform-services';

export type DaemonStartupClaimAcquisition =
  | {
      readonly kind: 'acquired';
      readonly handle: object;
      readonly recovered?: { readonly endpointBound: boolean };
    }
  | { readonly kind: 'held' | 'ambiguous' };

export interface DaemonStartupClaimPort {
  tryAcquire(
    signal?: AbortSignal,
    options?: { readonly recoverDeparted?: boolean },
  ): Promise<DaemonStartupClaimAcquisition>;
  adopt(
    handle: object,
    signal?: AbortSignal,
  ): Promise<DaemonStartupClaimAcquisition>;
  identity(handle: object): Promise<PlatformStartupClaim | null>;
  release(handle: object): Promise<'released' | 'not_owner' | 'ambiguous'>;
  markEndpointBind?(handle: object): Promise<boolean>;
}
