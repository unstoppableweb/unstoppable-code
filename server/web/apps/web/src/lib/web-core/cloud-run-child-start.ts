import 'server-only';
import { z } from 'zod';
import type { WebCoreOperationView } from './run-records';

// A child run's start parameters (CAN-6868): the contract its reads and the
// parts that place a child elsewhere build on (`cloud-run-children.ts`).

/**
 * Where a child run runs. `parent_host`: in its parent's executor, in its
 * parent's sandbox (part 2). `own_sandbox`: as a run of its own, in a
 * sandbox for its target, with a whole run start (part 3).
 */
export const CLOUD_RUN_CHILD_PLACEMENTS = [
  'parent_host',
  'own_sandbox',
] as const;

/** How many parents a child run's chain may name before it is refused. */
export const CLOUD_RUN_CHILD_CHAIN_MAX = 32;

/**
 * What a child run is. `pipeline`: a `run-pipeline` step's child workflow.
 * `job`: an isolated job variant (CAN-6892), which runs as its run.
 */
export const CLOUD_RUN_CHILD_KINDS = ['pipeline', 'job'] as const;

/**
 * A child run's start parameters, the contract its reads and later parts
 * build on: the execution that started it, its run at the root, where it
 * runs, its workflow and where it executes.
 */
export const CloudRunChildStartSchema = z.object({
  child: z.object({
    parentExecutionId: z.string().min(1).max(512),
    rootExecutionId: z.string().min(1).max(512),
    /**
     * The run whose host raised an `own_sandbox` child: the root, or a
     * delegated run. Absent for a `parent_host` child, which runs there.
     */
    hostExecutionId: z.string().min(1).max(512).optional(),
    placement: z.enum(CLOUD_RUN_CHILD_PLACEMENTS),
    /** Absent: a `pipeline` child (every `parent_host` child is one). */
    kind: z.enum(CLOUD_RUN_CHILD_KINDS).optional(),
  }),
  pipelineId: z.string().min(1).max(512),
  runScope: z.enum(['global', 'directory', 'worktree']),
  location: z
    .object({
      projectId: z.string().min(1).max(512),
      worktreeId: z.string().min(1).max(512).optional(),
    })
    .optional(),
});
export type CloudRunChildStart = z.output<typeof CloudRunChildStartSchema>;

/** A child run's start, or null for a run a person or a schedule started. */
export function cloudRunChildStartOf(
  run: Pick<WebCoreOperationView, 'startParams'>,
): CloudRunChildStart | null {
  const parsed = CloudRunChildStartSchema.safeParse(run.startParams);
  return parsed.success ? parsed.data : null;
}
