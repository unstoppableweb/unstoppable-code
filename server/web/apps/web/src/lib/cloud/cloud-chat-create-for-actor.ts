import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';
import type { CloudItemGroupState } from './cloud-item-group-contract';
import { createChatWithWorkspaceDefaults } from '@/lib/capabilities/cloud-chat-create-service';
import type { McpNotConnectedWarning } from '@/lib/capabilities/mcp-connection-warnings';
import { resolveCloudAutoNewChatModel } from '@/lib/cloud/auto-model-routing';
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
  CloudModelRoutingUnavailableError,
  getOwnedWorkspace,
  type CloudChatAgentLineage,
  type CloudChatSummary,
} from '@/lib/cloud/cloud-service';
import { assertCloudWorkOwner } from '@/lib/cloud/cloud-work-owner';
import type { CoreThinkingUpdate } from '@/lib/cloud/thinking';
import { isCloudAgentActionsEnabledForBrowserUser } from '@/lib/feature-flags/cloud-agent-actions';
import { isModelRoutingEnabledForBrowserUser } from '@/lib/feature-flags/model-routing';
import {
  assertCoreModelAllowedForUser,
  resolvePolicyOwner,
} from '@/lib/model-policy/model-policy-service';
import {
  getAutoModelRoutingDecisionStatus,
  ModelRoutingInProgressError,
} from '@/lib/model-routing/model-routing-service';
import { recordCloudChatTurnActivity } from '@/lib/product-activity/product-activity-service';
import { recordCloudChatTurnSender } from '@/lib/cloud/cloud-chat-attention';
import { isUuid } from '@/lib/uuid';
import { verifiedWorkOwnerForWorkspace } from '@/lib/work-owner/verified-work-owner';

export interface CreateCloudChatForActorInput {
  readonly workspaceId: string;
  /** Repository chat execution target; validated by the create saga. */
  readonly worktreeId?: string;
  /**
   * Client-minted chat id. A create retried with the same id adopts the
   * existing claim or replays the settled chat instead of creating another.
   */
  readonly externalId?: string;
  readonly title?: string;
  /** Opening turn posted once the session starts. */
  readonly prompt?: string;
  /** Idempotency key of the opening turn; a UUID is required for Auto. */
  readonly clientRequestId?: string;
  readonly modelDefinitionId?: string;
  readonly modelSelectionMode?: 'auto';
  readonly thinkingLevel?: CoreThinkingUpdate;
  readonly fastMode?: boolean;
  /** Set => create as a tab of that task chat. */
  readonly taskChatExternalId?: string;
  readonly sidebarItemGroupId?: string;
  /**
   * Absent follows the workspace defaults; an explicit selection, even an
   * empty one, is the caller's own.
   */
  readonly pluginSelections?: RemoteControlChatTabPluginSelections;
  /** Set when an agent action starts the chat. */
  readonly agentLineage?: CloudChatAgentLineage;
  /** Refuse instead of creating a conversation protocol 1 chat. */
  readonly requireConversationV2?: boolean;
  /** Refuse instead of creating the chat under another id when `externalId` is taken. */
  readonly requireExternalId?: boolean;
}

export type CreateCloudChatForActorResult =
  | {
      readonly kind: 'created';
      readonly chat: CloudChatSummary;
      readonly capabilityWarnings?: string[];
      readonly warnings: readonly McpNotConnectedWarning[];
      /** Authoritative groups, only when the create targeted a sidebar group. */
      readonly itemGroups?: CloudItemGroupState;
    }
  /** The session's request host maps to no brand: its own response, a 404. */
  | { readonly kind: 'producer-response'; readonly response: Response }
  /** The session evaporated between authentication and the create. */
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
  const autoSelected = input.modelSelectionMode === 'auto';
  if (autoSelected && input.modelDefinitionId !== undefined) {
    throw new CloudChatActorInputError(
      400,
      'Auto cannot include modelDefinitionId',
    );
  }
  if (
    autoSelected &&
    input.prompt?.trim() &&
    (input.clientRequestId === undefined || !isUuid(input.clientRequestId))
  ) {
    throw new CloudChatActorInputError(
      400,
      'clientRequestId is required for Auto',
    );
  }
}

/**
 * Create a cloud chat as an already-authenticated actor: the work-owner and
 * model-policy gates, the guest model pin, Auto routing of the opening
 * prompt, the sidebar group target, and the workspace plugin defaults.
 * Refusals throw the cloud service's typed errors, or
 * {@link CloudChatActorInputError} for input the actor may not submit.
 */
export async function createCloudChatForActor(
  actor: CloudChatActor,
  input: CreateCloudChatForActorInput,
  options: CloudChatActorServiceOptions = {},
): Promise<CreateCloudChatForActorResult> {
  assertCreateInput(actor, input);
  const { user } = actor;
  const { workspaceId } = input;
  const requestContext = cloudChatActorRequest(actor);
  const autoSelected = input.modelSelectionMode === 'auto';
  const openingPrompt = input.prompt?.trim() ? input.prompt : undefined;
  const clientRequestId = input.clientRequestId;

  const workspace = await getOwnedWorkspace(
    user.id,
    workspaceId,
    requestContext,
  );
  // The create saga validates the worktree binding for repository projects.
  await assertCloudWorkOwner(user, workspace.ownerOrganization);
  const workOwner = verifiedWorkOwnerForWorkspace(workspace.ownerOrganization);
  const policyOwner = await resolvePolicyOwner(user, workOwner);
  // `createChat` checks every selection, a guest's included, against the
  // owner's model library access inside the saga, so idempotent retries and
  // claim re-entry cannot skip it (CAN-3026, CAN-4028).
  const modelDefinitionId = input.modelDefinitionId;
  // Defaults are authorized once, at the final service gate. An explicit
  // selection keeps the early coded policy refusal as well.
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

  // The chat keeps the creating owner's brand for every later bundle build,
  // whoever sends the turn (REG-3042).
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
        // The opening turn is the chat's oldest; any later turn supersedes it.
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
      ...(autoSelected ? { modelSelectionMode: 'auto' as const } : {}),
      ...(autoSelected
        ? {
            assertAutoModelRoutingAvailable: async (): Promise<void> => {
              if (await isModelRoutingEnabledForBrowserUser(user)) return;
              const decisionStatus =
                clientRequestId === undefined
                  ? null
                  : await getAutoModelRoutingDecisionStatus({
                      userId: user.id,
                      requestId: clientRequestId,
                    });
              if (
                decisionStatus === 'SELECTED' ||
                decisionStatus === 'FALLBACK'
              )
                return;
              if (decisionStatus === 'IN_FLIGHT') {
                throw new ModelRoutingInProgressError();
              }
              throw new CloudModelRoutingUnavailableError();
            },
          }
        : {}),
      ...(autoSelected &&
      openingPrompt !== undefined &&
      clientRequestId !== undefined
        ? {
            resolveAutoModelDefinitionId: ({
              ownerOrganization,
            }): Promise<string> =>
              resolveCloudAutoNewChatModel({
                user,
                workspaceOwnerOrganization: ownerOrganization,
                prompt: openingPrompt,
                requestId: clientRequestId,
                thinkingLevel: input.thinkingLevel,
                fast: input.fastMode ?? false,
              }),
          }
        : {}),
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
      // The policy assertion above already ran for this id, so a claim
      // re-entry provisioning the same id can skip re-proving the org policy
      // (catalog eligibility is still re-checked on every attempt).
      policyAssertedModelDefinitionId:
        modelDefinitionId === undefined
          ? undefined
          : { id: modelDefinitionId, resolvedId: authorizedModelDefinitionId },
    },
  });
  if (result.kind !== 'created') return result;
  // `createChat` reads the capability warnings off the chat's active bundle,
  // so an idempotent retry answers with the warnings the original create did.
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
