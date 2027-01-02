import type {
  AgentDelegationSnapshot,
  AgentDelegationSpawnRequest,
  AgentDelegationStatus,
  AgentDelegationTranscriptItem,
} from '@canopy/protocol/delegation';
import type { StoredDelegation } from '../../../delegation/broker';
import type {
  DelegationReadMetadataSource,
  DelegationRecordReadMetadata,
} from '../../../delegation/record-read-metadata';
import type {
  DelegationTranscriptGenerationEntry,
  DelegationTranscriptPortError,
  DelegationTranscriptResultEntry,
  DelegationTranscriptStreamState,
  DelegationTranscriptTarget,
} from '../../../delegation/transcript-port';

export interface DelegationRecordReadInput {
  readonly record: StoredDelegation;
  readonly readMetadata?: DelegationRecordReadMetadata;
}

export type DelegationGenerationTask = Pick<
  AgentDelegationSpawnRequest,
  'description' | 'prompt' | 'executionMode'
>;

export type ResolvedDelegationGeneration =
  | { readonly kind: 'legacy'; readonly runGeneration: number }
  | {
      readonly kind: 'stream';
      readonly runGeneration: number;
      readonly target: DelegationTranscriptTarget;
      readonly entry: DelegationTranscriptGenerationEntry;
      readonly stream: DelegationTranscriptStreamState | null;
      readonly result: DelegationTranscriptResultEntry | null;
      readonly status: AgentDelegationStatus;
      readonly snapshot: AgentDelegationSnapshot;
      readonly startedAt?: number;
      readonly finishedAt?: number;
      readonly task: DelegationGenerationTask;
      readonly taskUnavailable?: true;
    }
  | {
      readonly kind: 'settling';
      readonly runGeneration: number;
      readonly target: DelegationTranscriptTarget;
      readonly entry: DelegationTranscriptGenerationEntry;
      readonly stream: DelegationTranscriptStreamState | null;
      readonly snapshot: AgentDelegationSnapshot & {
        readonly status: 'running';
      };
      readonly startedAt?: number;
      readonly finishedAt?: number;
      readonly task: DelegationGenerationTask;
      readonly taskUnavailable?: true;
    }
  | {
      readonly kind: 'content_unavailable';
      readonly runGeneration: number;
      readonly target: DelegationTranscriptTarget;
      readonly failure: DelegationTranscriptPortError;
    };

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

export interface DelegationRecordReader {
  resolveActivity(input: DelegationRecordReadInput): Promise<number>;
  resolveGenerationOutcome(
    input: DelegationRecordReadInput,
    runGeneration: number,
  ): Promise<DelegationGenerationOutcome>;
  resolveGenerationHeader(
    input: DelegationRecordReadInput,
    runGeneration: number,
  ): Promise<ResolvedDelegationGeneration>;
  resolveGenerationList(
    input: DelegationRecordReadInput,
  ): Promise<readonly ResolvedDelegationGeneration[]>;
}

export const DELEGATION_COMPATIBILITY_PAGE_LIMITS = Object.freeze({
  maxRows: 200,
  physicalBytes: 8 * 1024 * 1024,
  encodedBytes: 4 * 1024 * 1024,
  inlineFieldBytes: 64 * 1024,
  staleRetries: 2,
});

export const DELEGATION_COMPATIBILITY_NOTICES = Object.freeze({
  image: '[Image omitted from transcript preview.]',
  images: '\n[Images omitted from transcript preview.]',
  truncated: '\n[Truncated in transcript preview.]',
});

export interface ChildStreamCompatibilityPageRequest {
  readonly target: DelegationTranscriptTarget;
  readonly streamRevision: number;
  readonly beforeSequence?: number;
  readonly limit: number;
  readonly encodedBudget: number;
}

export type ChildStreamCompatibilityPageReply =
  | {
      readonly ok: true;
      readonly items: readonly AgentDelegationTranscriptItem[];
      readonly hasMore: boolean;
      readonly streamRevision: number;
      readonly readRevision: number;
    }
  | {
      readonly ok: false;
      readonly code: 'invalid_request' | 'not_found' | 'failed';
      readonly reason: string;
    };

export interface DelegationRecoveryLoaderOptions {
  readonly readMetadata?: DelegationReadMetadataSource;
}

export interface DelegationWatchBootstrapResolver {
  resolve(
    input: DelegationRecordReadInput,
    runGeneration: number,
  ): Promise<DelegationGenerationOutcome>;
}
