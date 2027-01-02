import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';
import type { CloudItemGroupState } from './cloud-item-group-contract';
import { createChatWithWorkspaceDefaults } from '@/lib/capabilities/cloud-chat-create-service';
import type { McpNotConnectedWarning } from '@/lib/capabilities/mcp-connection-warnings';
import {
  cloudChatActorCatalogBrand,
  cloudChatActorModelLibraryRequiresPurchase,
  cloudChatActorRequest,
  CloudChatActorInputError,
  resolveCloudChatActorProducerContext,
  type CloudChatActor,
  type CloudChatActorServiceOptions,
} from '@/lib/cloud/cloud-chat-actor';
import { cloudItemGroups } from '@/lib/cloud/cloud-item-group-service';
import { measureCloudLatency } from '@/lib/cloud/cloud-latency';
import {
  getOwnedWorkspace,
  type CloudChatAgentLineage,
  type CloudChatSummary,
} from '@/lib/cloud/cloud-service';
import { assertCloudWorkOwner } from '@/lib/cloud/cloud-work-owner';
import type { CoreThinkingUpdate } from '@/lib/cloud/thinking';
import { isCloudAgentActionsEnabledForBrowserUser } from '@/lib/feature-flags/cloud-agent-actions';
import {
  assertCoreModelAllowedForUser,
  resolvePolicyOwner,
} from '@/lib/model-policy/model-policy-service';
import { recordCloudChatTurnActivity } from '@/lib/product-activity/product-activity-service';
import { recordCloudChatTurnSender } from '@/lib/cloud/cloud-chat-attention';
import { verifiedWorkOwnerForWorkspace } from '@/lib/work-owner/verified-work-owner';

export interface CreateCloudChatForActorInput {
  readonly workspaceId: string;
  readonly worktreeId?: string;
  readonly externalId?: string;
  readonly title?: string;
  readonly prompt?: string;
  readonly clientRequestId?: string;
  readonly modelDefinitionId?: string;
  readonly thinkingLevel?: CoreThinkingUpdate;
  readonly fastMode?: boolean;
  readonly taskChatExternalId?: string;
  readonly sidebarItemGroupId?: string;
  readonly pluginSelections?: RemoteControlChatTabPluginSelections;
  readonly agentLineage?: CloudChatAgentLineage;
  readonly requireConversationV2?: boolean;
  readonly requireExternalId?: boolean;
}

export type CreateCloudChatForActorResult =
  | {
      readonly kind: 'created';
      readonly chat: CloudChatSummary;
      readonly capabilityWarnings?: string[];
      readonly warnings: readonly McpNotConnectedWarning[];
      readonly itemGroups?: CloudItemGroupState;
    }
  | { readonly kind: 'producer-response'; readonly response: Response }
  | { readonly kind: 'unauthorized' };

function assertCreateInput(
  actor: CloudChatActor,
  input: CreateCloudChatForActorInput,
): void {
  if (
    input.sidebarItemGroupId !== undefined &&
    input.taskChatExternalId !== undefined
  ) {
    throw new CloudChatActorInputError(400, 'Invalid sidebar group target.');
  }
}

export async function createCloudChatForActor(
  actor: CloudChatActor,
  input: CreateCloudChatForActorInput,
  options: CloudChatActorServiceOptions = {},
): Promise<CreateCloudChatForActorResult> {
  assertCreateInput(actor, input);
  const { user } = actor;
  const { workspaceId } = input;
  const requestContext = cloudChatActorRequest(actor);
  const clientRequestId = input.clientRequestId;

  const workspace = await getOwnedWorkspace(
    user.id,
    workspaceId,
    requestContext,
  );
  await assertCloudWorkOwner(user, workspace.ownerOrganization);
  const workOwner = verifiedWorkOwnerForWorkspace(workspace.ownerOrganization);
  const policyOwner = await resolvePolicyOwner(user, workOwner);
  const modelDefinitionId = input.modelDefinitionId;
  const authorizedModelDefinitionId =
    modelDefinitionId === undefined
      ? undefined
      : await measureCloudLatency('create_policy', { workspaceId }, () =>
          assertCoreModelAllowedForUser(
            user.id,
            modelDefinitionId,
            policyOwner,
            workOwner,
          ),
        );

  const catalogBrand = await cloudChatActorCatalogBrand(actor);
  const result = await createChatWithWorkspaceDefaults(user.id, workspaceId, {
    requestSelections: input.pluginSelections,
    resolveProducerContext: () => resolveCloudChatActorProducerContext(actor),
    agentActionsEnabled: async () =>
      !user.isAnonymous &&
      (await isCloudAgentActionsEnabledForBrowserUser(user)),
    chat: {
      requestContext,
      ...(catalogBrand === null ? {} : { catalogBrand }),
      ownerIsGuest: user.isAnonymous,
      modelLibraryRequiresPurchase:
        await cloudChatActorModelLibraryRequiresPurchase(actor),
      billingOwnerEmail: user.email,
      billingOwnerExternalId: user.externalId,
      policyOwner,
      externalId: input.externalId,
      ...(input.worktreeId === undefined
        ? {}
        : { worktreeId: input.worktreeId }),
      sidebarItemGroupId: input.sidebarItemGroupId,
      title: input.title,
      prompt: input.prompt,
      openingClientRequestId: clientRequestId,
      ...(options.onEffect === undefined ? {} : { onEffect: options.onEffect }),
      onOpeningTurnAccepted: async (accepted) => {
        await recordCloudChatTurnSender(
          accepted.chatExternalId,
          user.id,
          new Date(0),
        );
        await recordCloudChatTurnActivity(
          {
            ...accepted,
            replayed: false,
            senderUserId: user.id,
            organizationId: workspace.ownerOrganization?.id ?? null,
            actorIsOwner: true,
            actorIsGuest: user.isAnonymous,
            client: actor.client,
          },
          { after: options.after },
        );
      },
      modelDefinitionId,
      thinkingLevel: input.thinkingLevel,
      fastMode: input.fastMode,
      ...(input.requireConversationV2 === true
        ? { requireConversationV2: true }
        : {}),
      ...(input.requireExternalId === true ? { requireExternalId: true } : {}),
      taskChatExternalId: input.taskChatExternalId,
      ...(input.agentLineage === undefined
        ? {}
        : { agentLineage: input.agentLineage }),
      policyAssertedModelDefinitionId:
        modelDefinitionId === undefined
          ? undefined
          : { id: modelDefinitionId, resolvedId: authorizedModelDefinitionId },
    },
  });
  if (result.kind !== 'created') return result;
  const { chat, capabilityWarnings } = result.created;
  const itemGroups =
    input.sidebarItemGroupId === undefined
      ? undefined
      : await cloudItemGroups(user.id, workspaceId);
  return {
    kind: 'created',
    chat,
    ...(capabilityWarnings === undefined ? {} : { capabilityWarnings }),
    warnings: result.warnings,
    ...(itemGroups === undefined ? {} : { itemGroups }),
  };
}
