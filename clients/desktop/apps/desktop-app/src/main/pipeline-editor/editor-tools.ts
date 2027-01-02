import {
  canopyJsonValueSchemaWithin,
  INTERFACE_TOOL_CATALOG,
  type InterfaceToolName,
} from '@canopy/protocol/canopy-core';
import {
  PIPELINE_EDITOR_PROJECT_ID,
  type PipelineEditorRendererToolResponse,
} from '@canopy/desktop-shared/types';
import {
  getSessionInterfaceToolRegistry,
  resolveSessionInterfaceTools,
} from '@canopy/desktop-shared/node/agent/interface-tool-binding';
import {
  pipelineEditorOutcomeToResponse,
  pipelineEditorSurfaceUnavailableResponse,
} from '../ipc/pipeline-editor';
import { getActiveSessionCapabilityProfile } from '@canopy/desktop-shared/node/agent/session/session-manager';

export type PipelineEditorInterfaceToolName = Extract<
  InterfaceToolName,
  `ui.pipeline_editor.${string}`
>;

const inputSchemas = new Map<
  number,
  ReturnType<typeof canopyJsonValueSchemaWithin>
>();

function inputSchemaFor(
  toolName: PipelineEditorInterfaceToolName,
): ReturnType<typeof canopyJsonValueSchemaWithin> {
  const maxBytes = INTERFACE_TOOL_CATALOG[toolName].inputMaxBytes;
  let schema = inputSchemas.get(maxBytes);
  if (!schema) {
    schema = canopyJsonValueSchemaWithin(maxBytes);
    inputSchemas.set(maxBytes, schema);
  }
  return schema;
}

export const openPipelineEditorInterfaceTools = (
  chatId: string,
): readonly InterfaceToolName[] =>
  resolveSessionInterfaceTools({ assistantMode: 'pipeline-editor', chatId });

export function boundPipelineEditorInterfaceTools(
  chatId: string,
  worktreeId: string,
): Promise<readonly InterfaceToolName[]> {
  return Promise.resolve().then(
    () =>
      getActiveSessionCapabilityProfile(
        PIPELINE_EDITOR_PROJECT_ID,
        worktreeId,
        chatId,
      )?.interfaceTools ?? [],
  );
}

export async function invokePipelineEditorTool(input: {
  toolName: PipelineEditorInterfaceToolName;
  requestId: string;
  chatId: string;
  worktreeId: string;
  originScopeId?: string;
  originOwner?: string;
  boundTools: readonly InterfaceToolName[];
  args?: Record<string, unknown>;
}): Promise<PipelineEditorRendererToolResponse> {
  const { toolName, requestId, chatId, worktreeId } = input;
  const registry = getSessionInterfaceToolRegistry();
  if (!registry || !input.boundTools.includes(toolName))
    return pipelineEditorSurfaceUnavailableResponse(requestId);
  const serialized: unknown = JSON.parse(
    JSON.stringify({
      ...input.args,
      originChatId: chatId,
      ...(input.originScopeId ? { originScopeId: input.originScopeId } : {}),
      ...(input.originOwner ? { originOwner: input.originOwner } : {}),
    }),
  );
  const parsed = inputSchemaFor(toolName).safeParse(serialized);
  if (
    !parsed.success ||
    typeof parsed.data !== 'object' ||
    parsed.data === null ||
    Array.isArray(parsed.data)
  )
    return {
      requestId,
      ok: false,
      error: 'The request is too large to send to the Pipeline Editor.',
    };
  const outcome = await registry.invoke({
    toolName,
    input: parsed.data,
    scope: {
      workspaceId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId,
      chatId,
    },
  });
  return pipelineEditorOutcomeToResponse(outcome, requestId);
}
