import { workflowAttachmentToolResult } from '@canopy/core-runtime/node/workflow/attachment-results';
import {
  LOAD_DEFERRED_TOOLS_DESCRIPTION,
  loadDeferredToolsJsonSchema,
  SEARCH_DEFERRED_TOOLS_DESCRIPTION,
  searchDeferredToolsJsonSchema,
} from '@canopy/execution-engine/lib/deferred-tool-definitions';
import * as texts from '@canopy/execution-engine/lib/pipeline-editor-tool-definitions';
import {
  PIPELINE_EDITOR_TOOL_REGISTRY,
  type PipelineEditorToolKey,
} from '@canopy/execution-engine/lib/pipeline-editor-tools';
import {
  WORKER_AGENT_EDITOR_APP_TOOLS,
  type WorkerAgentEditorAppTool,
} from '@canopy/protocol/canopy-core';
import {
  getBuiltinActionDefinition,
  installPackagedActionsDirResolver,
} from '@canopy/execution-engine/node/workflow-assistant/builtin-actions';
import {
  appChatDeferredTools,
  type DaemonAppChatDeferredTools,
} from './app-chat-deferred-tools';
import {
  appChatAppTool,
  type DaemonAppChatAppToolPorts,
} from './app-chat-app-tools';
import type { DaemonAppChatTool, DaemonAppChatToolSet } from './app-chat-tools';
import type { DaemonWorkflowTurnFiles } from './chat-host-workflow-turn-files';
import { packagedAppActionsDir } from './packaged-actions';

installPackagedActionsDirResolver(packagedAppActionsDir);

export { getPipelineEditorSystemPrompt } from '@canopy/execution-engine/node/workflow-assistant/system-prompt';

export const WORKFLOW_FILE_READ_TOOL_NAME =
  PIPELINE_EDITOR_TOOL_REGISTRY.workflow_attachment_read.displayName;

const named = (
  key: PipelineEditorToolKey,
  description: string,
  inputSchema: unknown,
): Omit<DaemonAppChatTool, 'run'> => ({
  claudeName: PIPELINE_EDITOR_TOOL_REGISTRY[key].displayName,
  codexName: PIPELINE_EDITOR_TOOL_REGISTRY[key].codexToolName,
  description,
  inputSchema,
});

const EDITOR_TOOLS: Readonly<
  Record<WorkerAgentEditorAppTool, readonly [string, unknown]>
> = {
  pipeline_list: [texts.PIPELINE_LIST_DESCRIPTION, texts.emptyArgsJsonSchema],
  pipeline_open: [
    texts.PIPELINE_OPEN_DESCRIPTION,
    texts.pipelineOpenJsonSchema,
  ],
  pipeline_create: [
    texts.PIPELINE_CREATE_DESCRIPTION,
    texts.emptyArgsJsonSchema,
  ],
  pipeline_get_current: [
    texts.PIPELINE_GET_CURRENT_DESCRIPTION,
    texts.emptyArgsJsonSchema,
  ],
  pipeline_set_yaml: [
    texts.PIPELINE_SET_YAML_DESCRIPTION,
    texts.pipelineSetYamlJsonSchema,
  ],
  pipeline_save: [texts.PIPELINE_SAVE_DESCRIPTION, texts.emptyArgsJsonSchema],
  navigation_to_list: [
    texts.NAVIGATION_TO_LIST_DESCRIPTION,
    texts.emptyArgsJsonSchema,
  ],
  automation_list: [
    texts.AUTOMATION_LIST_DESCRIPTION,
    texts.automationListJsonSchema,
  ],
  automation_get: [
    texts.AUTOMATION_GET_DESCRIPTION,
    texts.automationGetJsonSchema,
  ],
  automation_create: [
    texts.AUTOMATION_CREATE_DESCRIPTION,
    texts.automationCreateJsonSchema,
  ],
  automation_update: [
    texts.AUTOMATION_UPDATE_DESCRIPTION,
    texts.automationUpdateJsonSchema,
  ],
};

const textArg = (args: unknown, name: string): string | undefined => {
  const value: unknown =
    typeof args === 'object' && args !== null
      ? Reflect.get(args, name)
      : undefined;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
};

export function createWorkflowAssistantToolSet(options: {
  readonly toolsNamespace: string;
  readonly files: () => Pick<DaemonWorkflowTurnFiles, 'read'> | undefined;
  readonly editor: DaemonAppChatAppToolPorts;
  readonly deferred: Pick<
    DaemonAppChatDeferredTools,
    'settings' | 'dispatcher' | 'caller'
  >;
}): DaemonAppChatToolSet {
  return {
    claudeServerName: `${options.toolsNamespace}_pipeline_editor`,
    tools: (chat) => [
      ...WORKER_AGENT_EDITOR_APP_TOOLS.map((tool) => ({
        ...named(tool, ...EDITOR_TOOLS[tool]),
        run: appChatAppTool(chat, tool, options.editor),
      })),
      {
        ...named(
          'pipeline_get_action_definition',
          texts.PIPELINE_GET_ACTION_DEFINITION_DESCRIPTION,
          texts.pipelineGetActionDefinitionJsonSchema,
        ),
        run: async (args) => {
          const name = textArg(args, 'name');
          if (name === undefined)
            return {
              text: 'Invalid arguments for GetBuiltinActionDefinition.',
              isError: true,
            };
          const found = await getBuiltinActionDefinition(name);
          return {
            text: JSON.stringify(found, null, 2),
            isError: found.found !== true,
          };
        },
      },
      {
        ...named(
          'workflow_attachment_read',
          texts.WORKFLOW_ATTACHMENT_READ_DESCRIPTION,
          texts.workflowAttachmentReadJsonSchema,
        ),
        run: async (args) => {
          const files = options.files();
          const blobId = textArg(args, 'blobId');
          return workflowAttachmentToolResult(
            files && blobId !== undefined
              ? await files.read(chat.scope, blobId)
              : { ok: false, reason: 'not_attached' },
          );
        },
      },
      ...appChatDeferredTools(chat, {
        ...options.deferred,
        assistantMode: 'pipeline-editor',
        search: named(
          'search_deferred_tools',
          SEARCH_DEFERRED_TOOLS_DESCRIPTION,
          searchDeferredToolsJsonSchema,
        ),
        load: named(
          'load_deferred_tools',
          LOAD_DEFERRED_TOOLS_DESCRIPTION,
          loadDeferredToolsJsonSchema,
        ),
      }),
    ],
  };
}
