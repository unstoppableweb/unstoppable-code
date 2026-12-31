export interface ExecutionActionSummary {
  readonly status: string;
  readonly parent_execution_id?: string;
}

export interface ExecutionRerunState {
  readonly event_name?: string;
  readonly inputs_persisted?: boolean;
  readonly rerun_context?: {
    readonly event_data?: {
      readonly task_ready?: { readonly task_text?: string };
      readonly plan_ready?: { readonly plan_text?: string };
    };
  };
}

function isRootExecution(entry: ExecutionActionSummary): boolean {
  return entry.parent_execution_id === undefined;
}

export function canRetryExecution(entry: ExecutionActionSummary): boolean {
  return (
    isRootExecution(entry) &&
    (entry.status === 'failure' || entry.status === 'cancelled')
  );
}

export function canRerunExecution(entry: ExecutionActionSummary): boolean {
  return (
    isRootExecution(entry) &&
    (entry.status === 'success' ||
      entry.status === 'failure' ||
      entry.status === 'cancelled')
  );
}

export function canResumeExecution(entry: ExecutionActionSummary): boolean {
  return isRootExecution(entry) && entry.status === 'paused';
}

export interface MatrixVariantActionSummary {
  readonly job_id?: string;
  readonly status: string;
}

export interface MatrixJobActionSummary {
  readonly status: string;
  readonly kind: 'single' | 'matrix';
  readonly expansion?: 'pending' | 'expanded' | 'failure';
  readonly variant_job_ids: readonly string[];
}

const TERMINAL_EXECUTION_STATUSES: ReadonlySet<string> = new Set([
  'success',
  'failure',
  'cancelled',
]);

const TERMINAL_MATRIX_VARIANT_STATUSES: ReadonlySet<string> = new Set([
  'success',
  'failure',
  'cancelled',
  'skipped',
]);

const CANCELLABLE_MATRIX_VARIANT_STATUSES: ReadonlySet<string> = new Set([
  'pending',
  'queued',
  'waiting_for_capacity',
  'running',
  'restarting',
  'paused',
]);

const RETRYABLE_MATRIX_VARIANT_STATUSES: ReadonlySet<string> = new Set([
  'failure',
  'cancelled',
]);

export function isTerminalExecutionStatus(status: string | undefined): boolean {
  return status !== undefined && TERMINAL_EXECUTION_STATUSES.has(status);
}

export function isTerminalMatrixVariantStatus(status: string): boolean {
  return TERMINAL_MATRIX_VARIANT_STATUSES.has(status);
}

export function canRetryMatrixJob(
  executionStatus: string | undefined,
  group: MatrixJobActionSummary | undefined,
): boolean {
  if (!isTerminalExecutionStatus(executionStatus)) {
    return false;
  }
  if (group?.kind !== 'matrix') {
    return false;
  }
  return isTerminalMatrixVariantStatus(group.status);
}

export function canRetryMatrixExpansion(
  executionStatus: string | undefined,
  group: MatrixJobActionSummary | undefined,
  dynamic: boolean,
): boolean {
  return (
    dynamic &&
    group?.expansion === 'failure' &&
    canRetryMatrixJob(executionStatus, group)
  );
}

export function canRetryAllMatrixVariants(
  executionStatus: string | undefined,
  group: MatrixJobActionSummary | undefined,
): boolean {
  return (
    group?.expansion === 'expanded' &&
    group.variant_job_ids.length > 0 &&
    canRetryMatrixJob(executionStatus, group)
  );
}

export function canRetryMatrixVariant(
  variant: MatrixVariantActionSummary | undefined,
): boolean {
  return (
    variant !== undefined &&
    RETRYABLE_MATRIX_VARIANT_STATUSES.has(variant.status)
  );
}

export function canCancelMatrixVariant(
  executionStatus: string | undefined,
  variant: MatrixVariantActionSummary | undefined,
): boolean {
  if (executionStatus === undefined || variant === undefined) {
    return false;
  }
  if (isTerminalExecutionStatus(executionStatus)) {
    return false;
  }
  return CANCELLABLE_MATRIX_VARIANT_STATUSES.has(variant.status);
}

export function getRetryableMatrixVariantIds(
  group: MatrixJobActionSummary | undefined,
  variants: Readonly<Record<string, MatrixVariantActionSummary | undefined>>,
): string[] {
  return (group?.variant_job_ids ?? []).filter((id) =>
    canRetryMatrixVariant(variants[id]),
  );
}

export function canRetryFailedMatrixVariants(
  executionStatus: string | undefined,
  group: MatrixJobActionSummary | undefined,
  variants: Readonly<Record<string, MatrixVariantActionSummary | undefined>>,
): boolean {
  return (
    group?.expansion === 'expanded' &&
    canRetryMatrixJob(executionStatus, group) &&
    getRetryableMatrixVariantIds(group, variants).length > 0
  );
}

export function hasRerunReplayData(
  state: ExecutionRerunState | undefined,
): boolean {
  if (!state) {
    return false;
  }

  if (state.inputs_persisted === false) {
    return false;
  }

  if (state.event_name !== 'plan_ready') {
    if (state.event_name !== 'task_ready') {
      return true;
    }

    return Boolean(state.rerun_context?.event_data?.task_ready?.task_text);
  }

  return Boolean(state.rerun_context?.event_data?.plan_ready?.plan_text);
}
