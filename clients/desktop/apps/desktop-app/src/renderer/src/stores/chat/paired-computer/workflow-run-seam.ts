import type {
  ActivityReadWorkflowAgentTranscriptResponse,
  WorkflowRunState,
} from '@canopy/desktop-shared/types';

/**
 * A paired chat's workflow run (CAN-8572) passes from the paired backend to
 * the chat's workflow card through this seam rather than an import, as a
 * paired task's summary does.
 */
export type PairedWorkflowRunSource = (
  chat: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  },
  runId: string,
) => Promise<WorkflowRunState | null>;

let source: PairedWorkflowRunSource | null = null;

export function setPairedWorkflowRunSource(
  next: PairedWorkflowRunSource | null,
): void {
  source = next;
}

export function pairedWorkflowRunSource(): PairedWorkflowRunSource | null {
  return source;
}

/**
 * One of that run's agents' transcripts (CAN-9219), read there by the same
 * ids and the agent's id.
 */
export type PairedWorkflowAgentTranscriptSource = (
  chat: Parameters<PairedWorkflowRunSource>[0],
  runId: string,
  agentId: string,
) => Promise<ActivityReadWorkflowAgentTranscriptResponse>;

let agentSource: PairedWorkflowAgentTranscriptSource | null = null;

export function setPairedWorkflowAgentTranscriptSource(
  next: PairedWorkflowAgentTranscriptSource | null,
): void {
  agentSource = next;
}

export function pairedWorkflowAgentTranscriptSource(): PairedWorkflowAgentTranscriptSource | null {
  return agentSource;
}
