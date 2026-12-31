import { isPairedComputerTask } from '@/lib/panels/paired-computer-support';
import {
  pairedComputerConnectionForProject,
  usePairedComputerConnectionStore,
} from '@/stores/chat/paired-computer/connection-store';

export type PairedActivityReads = 'local' | 'served' | 'update' | 'offline';

export function usePairedActivityReads(projectId: string): PairedActivityReads {
  return usePairedComputerReads(projectId, 'activityReads');
}

export function usePairedPullRequestReads(
  projectId: string,
): PairedActivityReads {
  return usePairedComputerReads(projectId, 'pullRequestReads');
}

export function usePairedSummaryRefresh(projectId: string): boolean {
  const reads = usePairedComputerReads(projectId, 'summaryRefresh');
  return reads === 'local' || reads === 'served';
}

export function usePairedWorkflowRunReads(
  projectId: string,
): PairedActivityReads {
  return usePairedComputerReads(projectId, 'workflowRuns');
}

export function usePairedWorkflowAgentTranscriptReads(
  projectId: string,
): PairedActivityReads {
  return usePairedComputerReads(projectId, 'workflowAgentTranscripts');
}

export function usePairedToolOutputReads(
  projectId: string,
): PairedActivityReads {
  return usePairedComputerReads(projectId, 'toolOutput');
}

export function usePairedChatVisualReads(
  projectId: string,
): PairedActivityReads {
  return usePairedComputerReads(projectId, 'chatVisuals');
}

export function usePairedBackgroundOutputReads(
  projectId: string,
): PairedActivityReads {
  return usePairedComputerReads(projectId, 'backgroundOutput');
}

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
