import {
  getAppWorkspacesRootDir,
  getWorkflowAssistantChatsDir,
  getWorkspacesRootDir,
} from './paths';

/** What main sends the interrupted work scan worker to start a scan. */
export interface InterruptedWorkScanStartMessage {
  roots: string[];
  executionsDir: string;
  workflowAssistantChatsDir: string;
}

/**
 * The worker's start message. The worker can't open a sealed workflow
 * assistant scope, so it skips any in `workflowAssistantChatsDir`. The roots
 * never hold one today; phase 01g of the workflow assistant history plan
 * decides how main recovers them.
 */
export function interruptedWorkScanStartMessage(
  executionsDir: string,
): InterruptedWorkScanStartMessage {
  return {
    roots: [getWorkspacesRootDir(), getAppWorkspacesRootDir()],
    executionsDir,
    workflowAssistantChatsDir: getWorkflowAssistantChatsDir(),
  };
}
