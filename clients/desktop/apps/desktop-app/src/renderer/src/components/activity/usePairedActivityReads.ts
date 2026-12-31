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

/**
 * Whether a task's Summary Refresh is offered here (CAN-8903): always for
 * this computer's tasks; for a paired task, only while its computer is
 * connected and announces `summaryRefresh`, since the run is that
 * computer's. An older one keeps its summary read-only.
 */
export function usePairedSummaryRefresh(projectId: string): boolean {
  const reads = usePairedComputerReads(projectId, 'summaryRefresh');
  return reads === 'local' || reads === 'served';
}

/**
 * Where a paired chat's workflow runs are read from (CAN-8572): its computer
 * serves them under `workflowRuns`.
 */
export function usePairedWorkflowRunReads(
  projectId: string,
): PairedActivityReads {
  return usePairedComputerReads(projectId, 'workflowRuns');
}

/**
 * Where a paired chat's workflow agents' transcripts are read from
 * (CAN-9219): its computer serves them under `workflowAgentTranscripts`.
 */
export function usePairedWorkflowAgentTranscriptReads(
  projectId: string,
): PairedActivityReads {
  return usePairedComputerReads(projectId, 'workflowAgentTranscripts');
}

/**
 * Where a paired chat's full tool output is read from (CAN-9186): its
 * computer serves it under `toolOutput`.
 */
export function usePairedToolOutputReads(
  projectId: string,
): PairedActivityReads {
  return usePairedComputerReads(projectId, 'toolOutput');
}

/**
 * Where a paired chat's visuals are read from (CAN-9383): its computer
 * serves them under `chatVisuals`.
 */
export function usePairedChatVisualReads(
  projectId: string,
): PairedActivityReads {
  return usePairedComputerReads(projectId, 'chatVisuals');
}

/**
 * Where a paired chat's background tasks' output is read from (CAN-8752):
 * its computer serves it under `backgroundOutput`.
 */
export function usePairedBackgroundOutputReads(
  projectId: string,
): PairedActivityReads {
  return usePairedComputerReads(projectId, 'backgroundOutput');
}

/** Where a paired chat's saved images are read from (CAN-9186). */
export function usePairedImageReads(projectId: string): PairedActivityReads {
  return usePairedComputerReads(projectId, 'images');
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
