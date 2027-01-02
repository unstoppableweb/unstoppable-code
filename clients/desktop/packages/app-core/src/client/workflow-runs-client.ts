import type { WorkflowRunReply } from '@canopy/protocol/remote-control/workflow-run-reply';

export interface ChatWorkflowRunScope {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export type ChatWorkflowRunRead =
  | { readonly kind: 'run'; readonly run: WorkflowRunReply | null }
  | { readonly kind: 'unsupported' }
  | { readonly kind: 'failed' };

export type ChatWorkflowAgentTranscriptRead =
  | { readonly kind: 'transcript'; readonly lines: readonly string[] }
  | { readonly kind: 'unsupported' }
  | { readonly kind: 'failed' };

export interface ChatWorkflowRunClient {
  supports(scope: ChatWorkflowRunScope): boolean;
  read(
    scope: ChatWorkflowRunScope,
    runId: string,
  ): Promise<ChatWorkflowRunRead>;
  readonly agentTranscripts?: {
    supports(scope: ChatWorkflowRunScope): boolean;
    read(
      scope: ChatWorkflowRunScope,
      runId: string,
      agentId: string,
    ): Promise<ChatWorkflowAgentTranscriptRead>;
  };
}
