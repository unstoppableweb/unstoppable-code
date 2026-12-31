export interface DaemonRouteRegistryDomain {
  readonly leaseBoundOperations?: readonly string[];
  readonly leaseBoundPrefixes?: readonly string[];
  readonly sameKeyFencedOperations?: readonly string[];
  readonly sameKeyFencedPrefixes?: readonly string[];
}
