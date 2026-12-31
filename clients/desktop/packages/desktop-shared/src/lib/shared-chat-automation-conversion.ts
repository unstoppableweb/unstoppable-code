import {
  sharedChatDocumentRefusal,
  validateSharedAutomationDocument,
  type SharedAutomationAction,
  type SharedAutomationDocument,
  type SharedChatDocumentRefusal,
} from '@canopy/protocol/automations';
import type { ShareablePluginRef } from '@canopy/protocol/plugins';
import {
  computePipelinePackageDigest,
  isCapabilityPackageManifest,
  type PipelinePackageManifestV1,
  type PipelinePackageRef,
} from '@canopy/protocol/pipelines';
import type { PipelinePluginDefault } from '@canopy/execution-engine/types/pipeline';
import type {
  AutomationAction,
  ChatTabPluginSelections,
  ScheduledActivity,
} from '../types';
import { buildInstallAutomationRequest } from './automation-install';
import { buildSharedAutomationDocument } from './automation-sharing';
import {
  hashPipelineDocumentYaml,
  serializePipelineDocument,
} from './automation-share/pipeline-document';
import { rebindChatAutomationPackage } from './chat-automation-package-rebind';
import {
  chatAutomationToPipeline,
  convertibleChatAutomation,
  type ChatAutomationConversionRefusal,
  type ChatPluginSelection,
} from './chat-automation-conversion';

export type SharedChatAutomationRefusal =
  | 'invalid_document'
  | SharedChatDocumentRefusal
  | 'package_mismatch'
  | 'package_rebind'
  | 'install_mapping'
  | 'share_document'
  | Exclude<ChatAutomationConversionRefusal, 'not_a_chat_action'>;

export type SharedChatAutomationConversion =
  | { status: 'not_chat' }
  | {
      status: 'refused';
      reason: SharedChatAutomationRefusal;
      detail?: string;
    }
  | {
      status: 'converted';
      document: SharedAutomationDocument;
      packageManifest?: PipelinePackageManifestV1;
    };

export interface ConvertSharedChatAutomationOptions {
  packageManifest?: unknown;
  existingTask?: boolean;
}

type SharedChatAction = Exclude<
  SharedAutomationAction,
  { type: 'worktree_pipeline' }
>;

const PLACEHOLDER_PROJECT_ID = 'shared-chat-automation-conversion-project';
const PLACEHOLDER_TASK_ID = 'shared-chat-automation-conversion-task';
const PLACEHOLDER_PLUGIN_SOURCE = 'shared-chat-automation-plugin';
const DECLINED_RUN_CONDITION = 'true';
const CONVERTED_AT = '1970-01-01T00:00:00.000Z';

function isChatAction(
  action: SharedAutomationAction,
): action is SharedChatAction {
  return action.type !== 'worktree_pipeline';
}

function refuse(
  reason: SharedChatAutomationRefusal,
  detail?: string,
): SharedChatAutomationConversion {
  return {
    status: 'refused',
    reason,
    ...(detail !== undefined ? { detail } : {}),
  };
}

function sharedPluginSelections(plugins: readonly ShareablePluginRef[]): {
  selections?: ChatTabPluginSelections;
  portable: (
    selection: ChatPluginSelection,
  ) => PipelinePluginDefault | undefined;
} {
  const refs = new Map<string, PipelinePluginDefault>();
  const selections: ChatTabPluginSelections = {
    collectionIds: [],
    skillRefs: [],
    pluginRefs: [],
    mcpServerRefs: [],
    mcpHttpAuthPreferences: [],
  };
  plugins.forEach((ref, index) => {
    const name = `ref-${String(index)}`;
    if (ref.type === 'skill') {
      selections.skillRefs.push({
        sourceId: PLACEHOLDER_PLUGIN_SOURCE,
        skillName: name,
      });
      refs.set(`skill:${name}`, ref);
    } else {
      selections.pluginRefs.push({
        marketplaceId: PLACEHOLDER_PLUGIN_SOURCE,
        pluginName: name,
      });
      refs.set(`plugin:${name}`, ref);
    }
  });
  return {
    ...(plugins.length > 0 ? { selections } : {}),
    portable: (selection) =>
      selection.kind === 'skill'
        ? selection.sourceId === PLACEHOLDER_PLUGIN_SOURCE
          ? refs.get(`skill:${selection.skillName}`)
          : undefined
        : selection.marketplaceId === PLACEHOLDER_PLUGIN_SOURCE
          ? refs.get(`plugin:${selection.pluginName}`)
          : undefined,
  };
}

function scheduledActivity(
  document: SharedAutomationDocument,
  action: AutomationAction,
): ScheduledActivity {
  const runCondition =
    document.runCondition?.command ??
    (document.hasRunCondition ? DECLINED_RUN_CONDITION : undefined);
  return {
    version: 1,
    id: 'shared-chat-automation-conversion',
    name: document.name,
    enabled: false,
    schedule:
      document.trigger.kind === 'cron'
        ? {
            kind: 'cron',
            expression: document.trigger.expression,
            timezone: 'local',
          }
        : {
            kind: 'one_time',
            runAt: document.trigger.runAt,
            timezone: 'local',
          },
    action,
    createdAt: CONVERTED_AT,
    updatedAt: CONVERTED_AT,
    failureCount: 0,
    ...(runCondition !== undefined ? { ifCommand: runCondition } : {}),
  };
}

async function namedManifest(
  required: PipelinePackageRef,
  manifest: unknown,
): Promise<PipelinePackageManifestV1 | null> {
  if (!isCapabilityPackageManifest(manifest)) return null;
  return (await computePipelinePackageDigest(manifest)) === required.digest
    ? manifest
    : null;
}

export async function convertSharedChatAutomation(
  stored: unknown,
  options: ConvertSharedChatAutomationOptions = {},
): Promise<SharedChatAutomationConversion> {
  const validated = validateSharedAutomationDocument(stored);
  if (!validated.ok) return refuse('invalid_document', validated.error);
  const { document } = validated;
  const { action } = document;
  if (!isChatAction(action)) return { status: 'not_chat' };
  const refusal = sharedChatDocumentRefusal(document, {
    rebindsPackage: options.packageManifest !== undefined,
  });
  if (refusal !== null) return refuse(refusal);
  let sourcePackage: PipelinePackageManifestV1 | undefined;
  if (document.capabilityPackage !== undefined) {
    const named = await namedManifest(
      document.capabilityPackage,
      options.packageManifest,
    );
    if (named === null)
      return refuse(
        'package_mismatch',
        'The manifest is not the package the document names.',
      );
    sourcePackage = named;
  }

  const plugins = sharedPluginSelections(action.plugins);
  const installed = buildInstallAutomationRequest(
    {
      id: 'shared-chat-automation-conversion',
      contentHash: '',
      automation: document,
    },
    {
      ...(action.type === 'worktree_prompt'
        ? { workspaceId: PLACEHOLDER_PROJECT_ID, targetKind: 'single-repo' }
        : action.type === 'standalone_prompt'
          ? { coworkWorkspaceId: PLACEHOLDER_PROJECT_ID, targetKind: 'cowork' }
          : {}),
      ...(plugins.selections !== undefined
        ? { pluginSelections: plugins.selections }
        : {}),
    },
    CONVERTED_AT,
  );
  if (!installed.ok) return refuse('install_mapping', installed.error);
  const installedAction = installed.request.action;
  const chat = scheduledActivity(
    document,
    options.existingTask === true && installedAction.type === 'worktree_prompt'
      ? { ...installedAction, existingWorktreeId: PLACEHOLDER_TASK_ID }
      : installedAction,
  );
  const convertible = convertibleChatAutomation(chat);
  if (!convertible.convertible)
    return convertible.reason === 'not_a_chat_action'
      ? refuse(
          'install_mapping',
          'The install mapping produced no chat action.',
        )
      : refuse(convertible.reason);

  const converted = chatAutomationToPipeline(chat, {
    portable: plugins.portable,
    triggers: ['dispatch'],
  });
  const rawPipeline = serializePipelineDocument(converted.pipeline);
  const pipelineContentHash = await hashPipelineDocumentYaml(rawPipeline);
  if (pipelineContentHash === null)
    return refuse('share_document', 'The workflow could not be hashed.');

  let rebound:
    | { manifest: PipelinePackageManifestV1; packageRef: PipelinePackageRef }
    | undefined;
  if (sourcePackage !== undefined) {
    const result = await rebindChatAutomationPackage(
      sourcePackage,
      rawPipeline,
    );
    if (!result.ok)
      return refuse(
        'package_rebind',
        result.detail !== undefined
          ? `${result.reason}: ${result.detail}`
          : result.reason,
      );
    rebound = { manifest: result.manifest, packageRef: result.packageRef };
  }

  const shared = buildSharedAutomationDocument(
    scheduledActivity(document, {
      type: 'worktree_pipeline',
      target: { kind: 'global' },
      pipelineId: 'shared-chat-automation-conversion',
      pipelineSource: 'user',
      pipelineName: converted.pipeline.name,
      inputs: converted.inputs,
    }),
    {
      description: document.description,
      pipelineRawContent: rawPipeline,
      pipelineContentHash,
      includeRunCondition: document.runCondition !== undefined,
      ...(rebound !== undefined
        ? { capabilityPackage: rebound.packageRef }
        : {}),
    },
  );
  if (!shared.ok)
    return refuse('share_document', shared.detail ?? shared.reasons.join(', '));
  return {
    status: 'converted',
    document: shared.document,
    ...(rebound !== undefined ? { packageManifest: rebound.manifest } : {}),
  };
}

export async function sharedWorkflowForm(
  document: SharedAutomationDocument,
): Promise<SharedAutomationDocument | null> {
  const converted = await convertSharedChatAutomation(document);
  return converted.status === 'converted' ? converted.document : null;
}
