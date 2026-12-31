import type { StoredDelegation } from './broker';
import type { DelegationRecordReadMetadata } from './record-read-metadata';
import type { StoredDelegationV3 } from './record-v3';
import type {
  DelegationTranscriptPortError,
  DelegationTranscriptResultEntry,
} from './transcript-port';

export interface DelegationWatchBootstrapInput {
  readonly record: StoredDelegation | StoredDelegationV3;
  readonly readMetadata?: DelegationRecordReadMetadata;
}

export type DelegationGenerationOutcome =
  | { readonly kind: 'unsettled' }
  | {
      readonly kind: 'settled';
      readonly result: DelegationTranscriptResultEntry;
    }
  | {
      readonly kind: 'unavailable';
      readonly failure: DelegationTranscriptPortError;
    };

export interface DelegationWatchBootstrapResolver {
  resolve(
    input: DelegationWatchBootstrapInput,
    runGeneration: number,
  ): Promise<DelegationGenerationOutcome>;
}
