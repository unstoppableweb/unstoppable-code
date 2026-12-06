import { isPairedComputerTask } from '@/lib/panels/paired-computer-support';
import {
  pairedComputerConnectionForProject,
  usePairedComputerConnectionStore,
} from '@/stores/chat/paired-computer/connection-store';

/**
 * Where a task's Activity reads that computer's data from (CAN-7777): this
 * computer (`local`); the paired computer that runs it, which announces
 * `activityReads` (`served`); none, from one that needs an update first
 * (`update`); or none yet, while it isn't connected (`offline`).
 */
export type PairedActivityReads = 'local' | 'served' | 'update' | 'offline';

export function usePairedActivityReads(projectId: string): PairedActivityReads {
  return usePairedComputerReads(projectId, 'activityReads');
}

/**
 * The same, for a task's pull request, which that computer serves under
 * `pullRequestReads` (CAN-7778).
 */
export function usePairedPullRequestReads(
  projectId: string,
): PairedActivityReads {
  return usePairedComputerReads(projectId, 'pullRequestReads');
}

function usePairedComputerReads(
  projectId: string,
  capability: string,
): PairedActivityReads {
  return usePairedComputerConnectionStore((state): PairedActivityReads => {
    if (!isPairedComputerTask(projectId)) return 'local';
    const entry = pairedComputerConnectionForProject(state, projectId);
    if (entry?.state.status !== 'connected') return 'offline';
    return entry.state.capabilities.includes(capability) ? 'served' : 'update';
  });
}
