import 'server-only';
import { z } from 'zod';
import type { WebCoreOperationView } from './run-records';

export const CLOUD_RUN_CHILD_PLACEMENTS = [
  'parent_host',
  'own_sandbox',
] as const;

export const CLOUD_RUN_CHILD_CHAIN_MAX = 32;

export const CLOUD_RUN_CHILD_KINDS = ['pipeline', 'job'] as const;

export const CloudRunChildStartSchema = z.object({
  child: z.object({
    parentExecutionId: z.string().min(1).max(512),
    rootExecutionId: z.string().min(1).max(512),
    hostExecutionId: z.string().min(1).max(512).optional(),
    placement: z.enum(CLOUD_RUN_CHILD_PLACEMENTS),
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

export function cloudRunChildStartOf(
  run: Pick<WebCoreOperationView, 'startParams'>,
): CloudRunChildStart | null {
  const parsed = CloudRunChildStartSchema.safeParse(run.startParams);
  return parsed.success ? parsed.data : null;
}
