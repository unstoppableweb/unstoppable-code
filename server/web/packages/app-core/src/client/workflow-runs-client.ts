import type { WorkflowRunReply } from '@canopy/protocol/remote-control/workflow-run-reply';

/** The chat a workflow card is in; its run is read by these ids only. */
export interface ChatWorkflowRunScope {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

/**
 * One read of a chat's workflow run (CAN-9286). `run` is null until the run
 * has a state to show. `unsupported`: the computer doesn't serve the read, so
 * the card isn't shown. `failed`: this read failed; a later one may not.
 */
export type ChatWorkflowRunRead =
  | { readonly kind: 'run'; readonly run: WorkflowRunReply | null }
  | { readonly kind: 'unsupported' }
  | { readonly kind: 'failed' };

/**
 * A chat's workflow run on the computer that ran it, by the chat's ids and the
 * run id from its launch receipt. The run id only names the run to that
 * computer, which finds it in the chat's own receipt; no path crosses.
 */
export interface ChatWorkflowRunClient {
  /** Whether the computer the chat is on serves the read, as it says now. */
  supports(scope: ChatWorkflowRunScope): boolean;
  read(
    scope: ChatWorkflowRunScope,
    runId: string,
  ): Promise<ChatWorkflowRunRead>;
}
