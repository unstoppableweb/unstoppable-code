import { workflowAssistantChatsRoot } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import {
  getAppWorkspacesRootDir,
  getDataDir,
  getFinishedPipelineRunIndexPath,
  getWorkspacesRootDir,
} from './paths';

export type InterruptedWorkScanPart = 'chats' | 'workflows';

export interface InterruptedWorkScanStartMessage {
  roots: string[];
  executionsDir?: string;
  workflowAssistantChatsDir: string;
  finishedRunIndexPath: string;
}

export function interruptedWorkScanStartMessage(
  executionsDir: string,
  part: InterruptedWorkScanPart,
): InterruptedWorkScanStartMessage {
  return {
    roots:
      part === 'workflows'
        ? []
        : [getWorkspacesRootDir(), getAppWorkspacesRootDir()],
    ...(part !== 'chats' && { executionsDir }),
    workflowAssistantChatsDir: workflowAssistantChatsRoot(getDataDir()),
    finishedRunIndexPath: getFinishedPipelineRunIndexPath(),
  };
}
