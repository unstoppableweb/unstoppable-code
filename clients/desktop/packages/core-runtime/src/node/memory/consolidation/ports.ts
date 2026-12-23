import type {
  MemoryConsolidationRebuildResult,
  MemoryConsolidationStatus,
  ExplorerMemoryTarget,
} from '@canopy/protocol/canopy-core';
import type { MemoryConsolidationMetrics } from '@canopy/protocol/local-memory';

export type ConsolidationRunResultKind =
  | 'success'
  | 'skipped'
  | 'failed'
  | 'cancelled';

export interface ConsolidationUnresolvedTopicLink {
  readonly source: string;
  readonly target: string;
}

export interface ConsolidationRecordedOutcome {
  readonly result: ConsolidationRunResultKind;
  readonly reason?: string;
  readonly inputHash?: string;
  readonly at?: string;
  readonly metrics?: MemoryConsolidationMetrics;
  readonly unresolvedLinks?: readonly ConsolidationUnresolvedTopicLink[];
}

export type ConsolidationModelResolution =
  | {
      readonly status: 'ready';
      readonly model: string;
      readonly thinkingLevel: string;
      readonly modelConfigJson?: string;
      /**
       * The model's context window in tokens when the owner's registry knows
       * it (CAN-10328); consolidation input is budgeted to fit it.
       */
      readonly contextWindowTokens?: number;
    }
  | {
      readonly status: 'refused';
      readonly result: 'skipped' | 'failed';
      readonly reason: string;
    };

export interface ConsolidationHelperCall {
  readonly target: ExplorerMemoryTarget;
  readonly purpose: 'consolidation' | 'compaction';
  readonly model: string;
  readonly thinkingLevel: string;
  readonly modelConfigJson?: string;
  readonly systemPrompt: string;
  readonly userMessage: string;
  readonly schemaJson: string;
  readonly resultValidationSchemaJson?: string;
}

export type ConsolidationHelperAnswer =
  | { readonly status: 'ok'; readonly valueJson: string }
  | { readonly status: 'no_billing_source'; readonly message: string }
  | {
      readonly status: 'refused';
      readonly refusalResult: 'skipped' | 'failed';
      readonly message: string;
    }
  | { readonly status: 'error'; readonly message: string };

export interface ConsolidationRestageImportEntry {
  readonly fileHash: string;
  readonly importedAt: string;
  readonly checkedAt?: string;
  readonly stagedAs: string;
  readonly repo?: string;
  readonly workspaceId?: string;
  readonly modified?: string;
  readonly consolidatedAt?: string;
  readonly sourceTool?: 'claude-code' | 'codex';
  readonly noteId?: string;
  readonly retiredAt?: string;
}

export type ConsolidationRestageImportAnswer =
  | {
      readonly ok: true;
      readonly entry: ConsolidationRestageImportEntry;
      readonly stagedContent?: string;
    }
  | {
      readonly ok: false;
      readonly refusalKind: 'moved' | 'origin-unknown' | 'error';
      readonly message: string;
    };

/**
 * Host callback port for Electron-resident model resolution, structured helper
 * execution, and import restaging (CAN-9910 M2b). In core-daemon, this routes
 * over `worker.pipeline.hostRequests` in scope `core:memory-consolidation`.
 */
export interface CoreMemoryConsolidationHostPort {
  resolveModel(
    target: ExplorerMemoryTarget,
    signal: AbortSignal,
  ): Promise<ConsolidationModelResolution>;
  runHelper(
    request: ConsolidationHelperCall,
    signal: AbortSignal,
  ): Promise<ConsolidationHelperAnswer>;
  restageImport(
    target: ExplorerMemoryTarget,
    sourcePath: string,
    previous: ConsolidationRestageImportEntry,
    signal: AbortSignal,
  ): Promise<ConsolidationRestageImportAnswer>;
}

export interface ConsolidationRunExecutionInput {
  readonly scopeDir: string;
  readonly target: ExplorerMemoryTarget;
  readonly model: Extract<ConsolidationModelResolution, { status: 'ready' }>;
  readonly host: CoreMemoryConsolidationHostPort;
  readonly snapshotBeforeWrite?: boolean;
  /** Background runs re-ask before the helper call and before commit (O6). */
  readonly shouldContinue?: () => Promise<boolean>;
  readonly signal: AbortSignal;
}

export interface ConsolidationRebuildExecutionInput {
  readonly scopeDir: string;
  readonly target: ExplorerMemoryTarget;
  readonly expectedRevision: string;
  readonly host: CoreMemoryConsolidationHostPort;
  readonly onScopeChanged?: (target: ExplorerMemoryTarget) => void;
  readonly signal: AbortSignal;
}

export interface ConsolidationRebuildExecutionOutcome {
  readonly status: MemoryConsolidationRebuildResult['status'];
  readonly reason: string | null;
  readonly snapshotId: string | null;
  readonly restoredInboxNotes: number;
  readonly restoredImports: number;
  readonly runs: number;
}

/**
 * Storage and consolidation-engine port implemented over `@canopy/memory-store`
 * and `@canopy/memory-consolidation` by the daemon composition layer.
 */
export interface CoreMemoryConsolidationStorePort {
  readStatus(
    scopeDir: string,
    running: boolean,
  ): Promise<MemoryConsolidationStatus>;
  recordOutcome(
    scopeDir: string,
    outcome: ConsolidationRecordedOutcome,
  ): Promise<void>;
  runConsolidationOnce(
    input: ConsolidationRunExecutionInput,
  ): Promise<ConsolidationRecordedOutcome>;
  executeRebuild(
    input: ConsolidationRebuildExecutionInput,
  ): Promise<ConsolidationRebuildExecutionOutcome>;
  /** True only for pre-acquisition lock timeouts/cancellations safe to retry with the same key. */
  isRetryableScopeLockError(error: unknown): boolean;
  /** True for any scope-lock error (including mid-write lock loss) that must surface as a protocol error. */
  isScopeLockError(error: unknown): boolean;
  isWriteAdmissionError(error: unknown): boolean;
  isRevisionConflictError(error: unknown): boolean;
  isPathNotContainedError(error: unknown): boolean;
  isHostUnavailableError(error: unknown): boolean;
  isNoBillingSourceError(error: unknown): boolean;
  extractHelperRefusal?(
    error: unknown,
  ): { readonly result: 'skipped' | 'failed'; readonly reason: string } | null;
}
