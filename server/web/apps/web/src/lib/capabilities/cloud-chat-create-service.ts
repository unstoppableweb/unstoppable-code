import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';
import type { SessionCapabilityBundle } from '@/lib/agentic-core/types';
import {
  createChat,
  getWorkspaceCapabilityDefaults,
  type CloudWorkspaceCapabilityDefaults,
  type CreateChatResult,
  type CreateCloudChatInput,
} from '@/lib/cloud/cloud-service';
import {
  CloudWorkspaceDefaultsConflictError,
  WORKSPACE_DEFAULTS_CONFLICT_CODES,
} from '@/lib/cloud/cloud-errors';
import { measureCloudLatency } from '@/lib/cloud/cloud-latency';
import { loggerFor } from '@/lib/logger';
import {
  resolveCapabilityBundle,
  type CapabilityCallerContext,
  type CapabilityBundleProducerContext,
} from '@/lib/capabilities/capability-bundle-producer';
import {
  hasCapabilitySelections,
  workspaceInstructionBlocks,
} from '@/lib/capabilities/cloud-chat-capabilities';
import {
  mcpConnectionWarnings,
  type McpNotConnectedWarning,
} from '@/lib/capabilities/mcp-connection-warnings';
import {
  chatDefaultPluginSelections,
  effectivePluginSelections,
  NO_PLUGIN_SELECTION_OVERRIDES,
  organizationDefaultsRevisionOf,
  splitPluginSelections,
  withSelectionOwnersRestored,
  type PluginSelectionOverrides,
} from '@/lib/capabilities/plugin-selection-overrides';

const logger = loggerFor('cloud-chat-create');

const MAX_CREATE_ATTEMPTS = 3;

type ProducerContextResult = CapabilityCallerContext | Response | null;

export type CloudChatCreateInput = Omit<
  CreateCloudChatInput,
  | 'prepareCapabilityBundle'
  | 'pluginSelectionOverrides'
  | 'appliedDefaultsRevision'
  | 'appliedOrganizationDefaultsRevision'
  | 'resolveAutoModelDefinitionId'
> & {
  readonly resolveAutoModelDefinitionId?: (workspace: {
    readonly ownerOrganization: CloudWorkspaceCapabilityDefaults['ownerOrganization'];
  }) => Promise<string>;
};

export interface CreateChatWithWorkspaceDefaultsOptions {
  readonly requestSelections: RemoteControlChatTabPluginSelections | undefined;
  readonly resolveProducerContext: () => Promise<ProducerContextResult>;
  readonly agentActionsEnabled?: () => Promise<boolean>;
  readonly chat: CloudChatCreateInput;
}

export type CreateChatWithWorkspaceDefaultsResult =
  | {
      readonly kind: 'created';
      readonly created: CreateChatResult;
      readonly warnings: readonly McpNotConnectedWarning[];
    }
  | { readonly kind: 'producer-response'; readonly response: Response }
  | { readonly kind: 'unauthorized' };

interface ChatCapabilityPlan {
  readonly pluginSelectionOverrides: PluginSelectionOverrides;
  readonly selections: RemoteControlChatTabPluginSelections;
  readonly appliedDefaultsRevision: number;
  readonly appliedOrganizationDefaultsRevision: number | null;
  readonly prepareBundle?: () => Promise<SessionCapabilityBundle>;
  readonly bundleContext?: CapabilityBundleProducerContext;
}

export async function createChatWithWorkspaceDefaults(
  userId: number,
  workspaceId: string,
  options: CreateChatWithWorkspaceDefaultsOptions,
): Promise<CreateChatWithWorkspaceDefaultsResult> {
  let producerContext: Promise<ProducerContextResult> | undefined;
  const resolveProducerContext = (): Promise<ProducerContextResult> =>
    (producerContext ??= options.resolveProducerContext());
  for (let attempt = 1; ; attempt += 1) {
    const workspaceDefaults = await measureCloudLatency(
      'create_workspace_defaults',
      { workspaceId },
      () =>
        getWorkspaceCapabilityDefaults(
          userId,
          workspaceId,
          options.chat.requestContext,
          { withOrganizationDefaults: true },
        ),
    );
    const plan = await planChatCapabilities(
      workspaceDefaults,
      options.requestSelections,
      resolveProducerContext,
      options.agentActionsEnabled,
    );
    if ('kind' in plan) return plan;
    let created: CreateChatResult;
    const { resolveAutoModelDefinitionId, ...chatInput } = options.chat;
    try {
      created = await createChat(userId, workspaceId, {
        ...chatInput,
        ...(resolveAutoModelDefinitionId === undefined
          ? {}
          : {
              resolveAutoModelDefinitionId: () =>
                resolveAutoModelDefinitionId({
                  ownerOrganization: workspaceDefaults.ownerOrganization,
                }),
            }),
        prepareCapabilityBundle: plan.prepareBundle,
        pluginSelectionOverrides: plan.pluginSelectionOverrides,
        appliedDefaultsRevision: plan.appliedDefaultsRevision,
        appliedOrganizationDefaultsRevision:
          plan.appliedOrganizationDefaultsRevision,
      });
    } catch (error) {
      if (
        attempt < MAX_CREATE_ATTEMPTS &&
        error instanceof CloudWorkspaceDefaultsConflictError &&
        error.code === WORKSPACE_DEFAULTS_CONFLICT_CODES.changed
      )
        continue;
      throw error;
    }
    return {
      kind: 'created',
      created,
      warnings: await notConnectedWarnings(plan, workspaceId),
    };
  }
}

function chatCapabilityInputs(
  workspaceDefaults: CloudWorkspaceCapabilityDefaults,
  requestSelections: RemoteControlChatTabPluginSelections | undefined,
): {
  readonly pluginSelectionOverrides: PluginSelectionOverrides;
  readonly selections: RemoteControlChatTabPluginSelections;
  readonly instructions: ReturnType<typeof workspaceInstructionBlocks>;
  readonly needsBundle: boolean;
} {
  const defaults = chatDefaultPluginSelections(
    workspaceDefaults.defaultPluginSelections,
    workspaceDefaults.organizationDefaults,
  );
  const pluginSelectionOverrides =
    requestSelections === undefined
      ? NO_PLUGIN_SELECTION_OVERRIDES
      : splitPluginSelections(
          withSelectionOwnersRestored(requestSelections, {
            previous: defaults,
            layer: workspaceDefaults.organizationDefaults,
          }),
          defaults,
        );
  const selections = effectivePluginSelections(
    defaults,
    pluginSelectionOverrides,
  );
  const instructions = workspaceInstructionBlocks(
    workspaceDefaults.defaultAgentInstructions,
  );
  return {
    pluginSelectionOverrides,
    selections,
    instructions,
    needsBundle: hasCapabilitySelections(selections) || instructions.length > 0,
  };
}

export function chatCreateNeedsCapabilityBundle(
  workspaceDefaults: CloudWorkspaceCapabilityDefaults,
  requestSelections: RemoteControlChatTabPluginSelections | undefined,
): boolean {
  return chatCapabilityInputs(workspaceDefaults, requestSelections).needsBundle;
}

async function planChatCapabilities(
  workspaceDefaults: CloudWorkspaceCapabilityDefaults,
  requestSelections: RemoteControlChatTabPluginSelections | undefined,
  resolveProducerContext: () => Promise<ProducerContextResult>,
  agentActionsEnabled: (() => Promise<boolean>) | undefined,
): Promise<
  | ChatCapabilityPlan
  | Exclude<CreateChatWithWorkspaceDefaultsResult, { kind: 'created' }>
> {
  const { pluginSelectionOverrides, selections, instructions, needsBundle } =
    chatCapabilityInputs(workspaceDefaults, requestSelections);
  const plan = {
    pluginSelectionOverrides,
    selections,
    appliedDefaultsRevision: workspaceDefaults.defaultPluginSelectionsRevision,
    appliedOrganizationDefaultsRevision:
      workspaceDefaults.organizationDefaults === undefined
        ? null
        : organizationDefaultsRevisionOf(workspaceDefaults),
  };
  if (!needsBundle && !(await agentActionsEnabled?.())) return plan;
  const producerContext = await resolveProducerContext();
  if (producerContext instanceof Response)
    return { kind: 'producer-response', response: producerContext };
  if (producerContext === null) return { kind: 'unauthorized' };
  const ownedContext: CapabilityBundleProducerContext = {
    ...producerContext,
    ownerOrganizationId: workspaceDefaults.ownerOrganizationId ?? null,
    ...(workspaceDefaults.ownerUserId == null
      ? {}
      : { ownerUserId: workspaceDefaults.ownerUserId }),
  };
  return {
    ...plan,
    bundleContext: ownedContext,
    prepareBundle: async (): Promise<SessionCapabilityBundle> => {
      const resolved = await resolveCapabilityBundle(selections, ownedContext, {
        instructions,
      });
      return { digest: resolved.digest, payload: resolved.bundle };
    },
  };
}

async function notConnectedWarnings(
  plan: ChatCapabilityPlan,
  workspaceId: string,
): Promise<McpNotConnectedWarning[]> {
  if (
    plan.bundleContext === undefined ||
    (plan.selections.mcpServerRefs?.length ?? 0) === 0
  )
    return [];
  try {
    return await mcpConnectionWarnings(plan.selections, plan.bundleContext);
  } catch (error) {
    logger.warn('MCP connection warnings unavailable', { workspaceId, error });
    return [];
  }
}
