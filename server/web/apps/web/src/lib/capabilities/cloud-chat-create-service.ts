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

/**
 * The first create plus two rebuilt from freshly read defaults, for a claim
 * that finds the workspace defaults changed since they were read (REG-3015).
 */
const MAX_CREATE_ATTEMPTS = 3;

type ProducerContextResult = CapabilityCallerContext | Response | null;

/**
 * `createChat`'s input, less what this service derives from the defaults. The
 * worktree binding (`worktreeId`, REG-3022) passes through untouched.
 */
export type CloudChatCreateInput = Omit<
  CreateCloudChatInput,
  | 'prepareCapabilityBundle'
  | 'pluginSelectionOverrides'
  | 'appliedDefaultsRevision'
  | 'appliedOrganizationDefaultsRevision'
  | 'resolveAutoModelDefinitionId'
> & {
  /**
   * Auto-route the opening prompt. Receives the workspace owner this service
   * already read, so the router can verify it (CAN-3462) without a re-read.
   */
  readonly resolveAutoModelDefinitionId?: (workspace: {
    readonly ownerOrganization: CloudWorkspaceCapabilityDefaults['ownerOrganization'];
  }) => Promise<string>;
};

export interface CreateChatWithWorkspaceDefaultsOptions {
  /**
   * The request's own selections; `undefined` (absent) follows the workspace
   * defaults, while an explicit selection, even an empty one, is the user's.
   */
  readonly requestSelections: RemoteControlChatTabPluginSelections | undefined;
  /** Resolved at most once, and only for a create that needs a bundle. */
  readonly resolveProducerContext: () => Promise<ProducerContextResult>;
  /**
   * Whether the owner's chats carry the built-in agent-actions server, which
   * needs a bundle even when nothing is selected. Absent reads as no.
   */
  readonly agentActionsEnabled?: () => Promise<boolean>;
  readonly chat: CloudChatCreateInput;
}

export type CreateChatWithWorkspaceDefaultsResult =
  | {
      readonly kind: 'created';
      readonly created: CreateChatResult;
      /** Selected MCP servers the bundle skips because they aren't connected. */
      readonly warnings: readonly McpNotConnectedWarning[];
    }
  /** The host maps to no brand: its own response, a 404. */
  | { readonly kind: 'producer-response'; readonly response: Response }
  /** The session evaporated between the route's auth gate and the create. */
  | { readonly kind: 'unauthorized' };

/** What a create provisions from one read of the workspace defaults. */
interface ChatCapabilityPlan {
  readonly pluginSelectionOverrides: PluginSelectionOverrides;
  readonly selections: RemoteControlChatTabPluginSelections;
  readonly appliedDefaultsRevision: number;
  /** The organization defaults the selections were built on (CAN-6237). */
  readonly appliedOrganizationDefaultsRevision: number | null;
  readonly prepareBundle?: () => Promise<SessionCapabilityBundle>;
  readonly bundleContext?: CapabilityBundleProducerContext;
}

/**
 * Create a cloud chat on its workspace's current plugin defaults (REG-3015):
 * the chat stores only its own changes relative to them, and records the
 * defaults revision its bundle was built against. When a defaults write lands
 * between the read and the claim, the create is rebuilt from the defaults as
 * they now stand, up to {@link MAX_CREATE_ATTEMPTS} times; after that the
 * `CloudWorkspaceDefaultsConflictError` propagates, and nothing was
 * provisioned. Every other `createChat` error propagates as it is.
 */
export async function createChatWithWorkspaceDefaults(
  userId: number,
  workspaceId: string,
  options: CreateChatWithWorkspaceDefaultsOptions,
): Promise<CreateChatWithWorkspaceDefaultsResult> {
  let producerContext: Promise<ProducerContextResult> | undefined;
  const resolveProducerContext = (): Promise<ProducerContextResult> =>
    (producerContext ??= options.resolveProducerContext());
  for (let attempt = 1; ; attempt += 1) {
    // Ownership-checked and read-only: a foreign workspace throws the same
    // `CloudNotFoundError` the create does, before anything is reserved.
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

/** A create's effective selections and instructions on these defaults. */
function chatCapabilityInputs(
  workspaceDefaults: CloudWorkspaceCapabilityDefaults,
  requestSelections: RemoteControlChatTabPluginSelections | undefined,
): {
  readonly pluginSelectionOverrides: PluginSelectionOverrides;
  readonly selections: RemoteControlChatTabPluginSelections;
  readonly instructions: ReturnType<typeof workspaceInstructionBlocks>;
  /**
   * Whether the create builds a capability bundle, and so needs a producer
   * context (a brand). Instructions alone are enough for a bundle: a workspace
   * whose only setting is a preamble would otherwise provision sessions that
   * never see it.
   */
  readonly needsBundle: boolean;
} {
  // What a new chat inherits: the owner organization's defaults, then the
  // workspace's own (CAN-6237).
  const defaults = chatDefaultPluginSelections(
    workspaceDefaults.defaultPluginSelections,
    workspaceDefaults.organizationDefaults,
  );
  // A request's refs carry no owner: an item the organization layer holds
  // stays the organization's, so its removal later reaches the chat.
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

/**
 * Whether a create with `requestSelections` on these workspace defaults
 * builds a capability bundle, and so needs a producer context (a brand).
 * The same rule `createChatWithWorkspaceDefaults` applies; a caller that
 * stores a create for later (a worktree's first chat, REG-3022) checks it
 * up front.
 */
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
    // Defaults read without the layer record none, so a chat in an
    // organization's workspace rebuilds once on its first turn.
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
    // Deferred: resolving reads the catalog, so `createChat` runs it only
    // after its ownership, capacity, and spend gates admit the create. It is
    // read-only; the saga persists the bundle row with the chat-row claim.
    prepareBundle: async (): Promise<SessionCapabilityBundle> => {
      const resolved = await resolveCapabilityBundle(selections, ownedContext, {
        instructions,
      });
      return { digest: resolved.digest, payload: resolved.bundle };
    },
  };
}

/**
 * Read live, so a retried create reports the connections as they are now. A
 * failed read never fails the create.
 */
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
