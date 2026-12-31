import type { DelegationRegistryFailure } from './delegation-registry-api';

export class DelegationRegistryOperationError extends Error {
  public constructor(public readonly failure: DelegationRegistryFailure) {
    super(failure.message);
    this.name = 'DelegationRegistryOperationError';
  }
}
