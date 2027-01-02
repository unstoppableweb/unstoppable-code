import type {
  WorkerAgentAppToolRunRequest,
  WorkerAgentEditorAppTool,
} from '@canopy/protocol/canopy-core';
import { getMainWindow } from '../lib/main-window-focus';
import { openPipelineEditorInterfaceTools } from './editor-tools';
import { createPipelineEditorToolRuntime } from './runtime';
import { executePipelineEditorTool } from './tool-executor';
import { noteWorkflowAssistantInput } from './turn-initiator';
import {
  resolveWorkflowTurnIdentity,
  runWithWorkflowTurnOwner,
  WorkflowChatScopeAccessError,
  WorkflowTurnOwnerChangedError,
} from './workflow-scope-access';

async function runForOwner(
  request: WorkerAgentAppToolRunRequest & {
    readonly tool: WorkerAgentEditorAppTool;
  },
  signal: AbortSignal,
): ReturnType<typeof executePipelineEditorTool> {
  const { projectId, worktreeId, chatId, messageId, toolUseId } = request;
  const turn = await resolveWorkflowTurnIdentity(
    { projectId, worktreeId },
    messageId,
  );
  signal.throwIfAborted();
  noteWorkflowAssistantInput(chatId, messageId, request.startedBy === 'person');
  const runtime = createPipelineEditorToolRuntime(
    { getMainWindow, readTurnUserMessageId: () => messageId },
    {
      projectId,
      worktreeId,
      chatId,
      providerType: 'claude',
      getTurn: () => turn,
      interfaceTools: () => openPipelineEditorInterfaceTools(chatId),
    },
  );
  return runWithWorkflowTurnOwner(turn, () =>
    executePipelineEditorTool(request.tool, request.input, runtime, {
      toolUseId,
      signal,
    }),
  );
}

export async function runEditorToolForDaemonTurn(
  ...call: Parameters<typeof runForOwner>
): ReturnType<typeof runForOwner> {
  try {
    return await runForOwner(...call);
  } catch (error) {
    if (
      error instanceof WorkflowChatScopeAccessError ||
      error instanceof WorkflowTurnOwnerChangedError
    )
      return { text: error.message, isError: true };
    throw error;
  }
}
