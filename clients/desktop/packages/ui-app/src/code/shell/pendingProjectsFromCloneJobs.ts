import {
  backgroundCloneJobs,
  type PortableCloneJob,
} from '@canopy/protocol/clone-jobs';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import type { SidebarPendingProject } from './PendingProjectRow';

export type PendingCloneJob = Pick<
  PortableCloneJob,
  | 'id'
  | 'repoName'
  | 'workspaceName'
  | 'status'
  | 'error'
  | 'background'
  | 'cancellable'
> & {
  readonly workspaceId?: string | null;
};

export interface PendingCloneJobActions<J extends PendingCloneJob> {
  readonly onRetry?: (job: J) => void;
  readonly onCancel?: (job: J) => Promise<void>;
  readonly onDismiss?: (job: J) => void;
}

export function pendingCloneRowsVisible(
  context: WorkspaceContext | undefined,
): boolean {
  return context?.kind !== 'organization';
}

const NO_LISTED_WORKSPACES: ReadonlySet<string> = new Set();

export function pendingProjectsFromCloneJobs<J extends PendingCloneJob>(
  jobs: readonly J[],
  actions: PendingCloneJobActions<J>,
  visible: boolean,
  listedWorkspaceIds: ReadonlySet<string> = NO_LISTED_WORKSPACES,
): SidebarPendingProject[] {
  if (!visible) return [];
  const rows: SidebarPendingProject[] = [];
  for (const job of backgroundCloneJobs(jobs)) {
    const base = { id: job.id, name: job.workspaceName ?? job.repoName };
    const { onRetry, onCancel, onDismiss } = actions;
    if (job.status === 'running') {
      rows.push({
        ...base,
        status: 'cloning',
        ...(onCancel && job.cancellable
          ? { onCancel: (): Promise<void> => onCancel(job) }
          : {}),
      });
    } else if (
      job.status === 'succeeded' &&
      typeof job.workspaceId === 'string' &&
      !listedWorkspaceIds.has(job.workspaceId)
    ) {
      rows.push({ ...base, status: 'cloning', statusText: 'Adding project…' });
    } else if (job.status === 'cancelling') {
      rows.push({ ...base, status: 'cancelling' });
    } else if (job.status === 'failed') {
      rows.push({
        ...base,
        status: 'failed',
        ...(job.error ? { message: job.error } : {}),
        ...(onRetry ? { onRetry: (): void => onRetry(job) } : {}),
        ...(onDismiss ? { onDismiss: (): void => onDismiss(job) } : {}),
      });
    }
  }
  return rows;
}
