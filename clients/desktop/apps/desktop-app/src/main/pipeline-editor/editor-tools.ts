import {
  canopyJsonValueSchemaWithin,
  INTERFACE_TOOL_CATALOG,
  type InterfaceToolName,
} from '@canopy/protocol/canopy-core';
import {
  PIPELINE_EDITOR_PROJECT_ID,
  PIPELINE_EDITOR_WORKTREE_ID,
  type PipelineEditorRendererToolResponse,
} from '@canopy/desktop-shared/types';
import { getSessionInterfaceToolRegistry } from '@canopy/desktop-shared/node/agent/interface-tool-binding';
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

/**
 * The interface tools the live session of this Pipeline Editor chat was
 * created with, in its own scope: the shared editor chat's, or a workflow
 * assistant scope's.
 */
export function boundPipelineEditorInterfaceTools(
  chatId: string,
  worktreeId: string = PIPELINE_EDITOR_WORKTREE_ID,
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

/**
 * CAN-5822: one Pipeline Editor tool, served by the main window's interface
 * lease. A session that did not bind it, or no registry, gets today's
 * unavailable response with no delivery. The reply carries `requestId`, the
 * id the tool result always showed, not the lease's call id.
 */
export async function invokePipelineEditorTool(input: {
  toolName: PipelineEditorInterfaceToolName;
  requestId: string;
  chatId: string;
  /** The chat's scope; the shared editor chat's sentinel when absent. */
  worktreeId?: string;
  /**
   * A workflow assistant turn's scope, sent so the editor acts only when it
   * is bound to that workflow (phase 01f3).
   */
  originScopeId?: string;
  /** The turn's owner, so the editor acts only while it is selected. */
  originOwner?: string;
  boundTools: readonly InterfaceToolName[];
  args?: Record<string, unknown>;
}): Promise<PipelineEditorRendererToolResponse> {
  const { toolName, requestId, chatId } = input;
  const worktreeId = input.worktreeId ?? PIPELINE_EDITOR_WORKTREE_ID;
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
