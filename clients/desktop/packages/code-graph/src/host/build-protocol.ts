import type {
  CodeGraphBuildOptions,
  CodeGraphBuildPrelude,
  CodeGraphBuildResult,
  CodeGraphDerivedRepoStats,
  CodeGraphRepositoryInput,
} from '../types/code-graph';
import type {
  CodeGraphBaseIdentity,
  CodeGraphColdFallback,
  CodeGraphSeedOutcome,
  CodeGraphSeedSource,
} from '../base-graph';
import type { CodeGraphFailureClass } from '../io-failure';
import type { BackfillCodeGraphSummaryProjectionResult } from '../summary-projection';

export interface CodeGraphWorkerBuildRequest {
  operation?: 'build';
  dbPath: string;
  worktreeRootPath: string;
  customLanguagesRootPath?: string;
  resourcesDir: string;
  repositories: readonly CodeGraphRepositoryInput[];
  options: CodeGraphBuildOptions;
  preparation?: {
    seedSources: readonly CodeGraphSeedSource[];
    coldFallbacks: readonly CodeGraphColdFallback[];
    customLanguagesFingerprint: string;
    seedStagingDir: string;
  };
  baseFinalization?: {
    identity: CodeGraphBaseIdentity;
    gitHead: string | null;
    repairSummaryProjection?: true;
  };
  timings?: CodeGraphBuildPrelude;
  deferDerived?: boolean;
  fingerprint?: { start: string };
}

export interface CodeGraphWorkerFingerprintPersist {
  outcome: 'persisted' | 'unstable' | 'error';
  endFingerprintMs?: number;
  persistMs?: number;
}

export interface CodeGraphWorkerSummaryRepairRequest {
  operation: 'summary-repair';
  dbPath: string;
  worktreeRootPath: string;
  customLanguagesRootPath: string;
  resourcesDir: string;
  repositories: readonly CodeGraphRepositoryInput[];
}

export type CodeGraphWorkerSummaryRepairResponse =
  | { ok: true; result: BackfillCodeGraphSummaryProjectionResult }
  | { ok: false; message: string };

export type CodeGraphWorkerEagerSeedRequest = {
  operation: 'eager-seed';
  targetDbPath: string;
  repositories: readonly CodeGraphRepositoryInput[];
  source:
    | { kind: 'base-worktree'; dbPath: string }
    | {
        kind: 'workspace-shadow';
        bases: readonly {
          variantDir: string;
          identity: CodeGraphBaseIdentity;
          destinationRootPath: string;
        }[];
      };
};

export type CodeGraphWorkerBuildResponse =
  | {
      ok: true;
      result: CodeGraphBuildResult;
      seedOutcomes?: CodeGraphSeedOutcome[];
      fusionDurationMs?: number;
      baseFinalized?: true;
      derivedPending?: true;
      fingerprint?: CodeGraphWorkerFingerprintPersist;
    }
  | CodeGraphWorkerFailure;

export interface CodeGraphWorkerFailure {
  ok: false;
  message: string;
  failureClass?: CodeGraphFailureClass;
  errno?: string;
}

export type CodeGraphWorkerDerivedCompletion =
  | {
      kind: 'derived-complete';
      ok: true;
      ran: boolean;
      derived: CodeGraphDerivedRepoStats[];
      derivedMs: number;
      diagnosticsMs: number;
    }
  | { kind: 'derived-complete'; ok: false; message: string };

export type CodeGraphWorkerEagerSeedResponse =
  | {
      ok: true;
      status: 'seeded' | 'existing' | 'no-compatible-source';
      source?: 'base-worktree' | 'workspace-shadow';
      durationMs: number;
    }
  | CodeGraphWorkerFailure;
