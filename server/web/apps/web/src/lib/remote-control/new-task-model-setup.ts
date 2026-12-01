import { RetryableNewTaskDeliveryError } from './new-task-attachment-stager';
import type { AgentExecutionHarness } from '@canopy/protocol/models';
import type { RemoteControlCommandRequest } from '@/lib/canopy-client/remote-shell-commands';
import type { SubmitBrowserRemoteControlCommandResponse } from '@canopy/protocol/remote-control/shell';

/** Sends cannot name a non-default harness; persist it before the first turn. */
export async function applyNewTaskModelHarness(input: {
  model: string;
  executionHarness: AgentExecutionHarness;
  workspaceLocalId: string;
  worktreeLocalId?: string;
  chatId: string;
  sendCommand: (
    request: RemoteControlCommandRequest,
  ) => Promise<SubmitBrowserRemoteControlCommandResponse>;
}): Promise<void> {
  const { model, executionHarness, workspaceLocalId, worktreeLocalId, chatId } =
    input;
  try {
    const response = await input.sendCommand(
      worktreeLocalId === undefined
        ? {
            type: 'portal.standalone_chat.set_model',
            target: { standaloneChatLocalId: chatId },
            payload: {
              projectLocalId: workspaceLocalId,
              chatId,
              model,
              executionHarness,
            },
          }
        : {
            type: 'portal.chat.set_model',
            target: { workspaceLocalId, worktreeLocalId, chatId },
            payload: {
              projectId: workspaceLocalId,
              worktreeId: worktreeLocalId,
              chatId,
              model,
              executionHarness,
            },
          },
    );
    if (
      response.error ||
      response.ok !== true ||
      response.result?.ok === false
    ) {
      throw new Error(
        response.error ??
          (typeof response.result?.reason === 'string'
            ? response.result.reason
            : 'Could not confirm the model change. Try again.'),
      );
    }
  } catch (error: unknown) {
    throw new RetryableNewTaskDeliveryError(
      error instanceof Error
        ? error.message
        : 'Could not confirm the model change. Try again.',
    );
  }
}
