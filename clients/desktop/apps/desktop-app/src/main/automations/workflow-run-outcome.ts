import type { ExecutionState } from '@canopy/execution-engine/types/pipeline';

/** How a run that started a workflow ended. */
export interface WorkflowRunOutcome {
  status: 'success' | 'failure' | 'canceled';
  /** Only what the status doesn't say: the workflow's own page has the rest. */
  error?: string;
}

/**
 * The run outcome of a workflow's state (CAN-9951), or `null` while it can
 * still go on: a paused workflow waits. `missing` is a record found gone, and
 * `discarded` a paused one deleted with its worktree.
 */
export function workflowRunOutcome(
  status: ExecutionState['status'] | 'missing' | 'discarded',
): WorkflowRunOutcome | null {
  switch (status) {
    case 'success':
      return { status: 'success' };
    case 'failure':
      return { status: 'failure' };
    case 'cancelled':
    case 'discarded':
      return { status: 'canceled' };
    case 'missing':
      return {
        status: 'failure',
        error: "The workflow's run record is missing.",
      };
    case 'pending':
    case 'running':
    case 'paused':
      return null;
  }
}
