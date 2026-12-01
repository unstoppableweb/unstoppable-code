import {
  truncateAutoModelRoutingRecentMessages,
  type AutoModelRoutingCandidate,
  type AutoModelRoutingFallbackReason,
  type AutoModelRoutingRecentMessage,
  type AutoModelRoutingRequestV1,
} from '@canopy/protocol/model-routing';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import { isModelRoutingEnabledForBrowserUser } from '@/lib/feature-flags/model-routing';
import { isCanopyOrgProjectsEnabledForBrowserUser } from '@/lib/feature-flags/org-projects';
import {
  persistAutoModelRoutingFallback,
  replayAutoModelRoutingDecision,
  resolveAutoModelRouting,
  resolveModelRoutingFunding,
} from '@/lib/model-routing/model-routing-service';
import {
  buildRoutingCandidates,
  buildRoutingState,
  capRoutingCandidates,
  eligibleRoutingModels,
  routingModelId,
  type RoutingCatalogModel,
} from '@/lib/model-routing/routing-request-builders';
import {
  verifiedWorkOwnerForWorkspace,
  type VerifiedWorkOwner,
  type WorkspaceOwnerOrganizationRef,
} from '@/lib/work-owner/verified-work-owner';
import { assertCloudWorkOwner } from './cloud-work-owner';
import { assertCloudGatewayModelAllowed } from './cloud-gateway-models';
import { loadCloudModelCatalogForUser } from './model-catalog';
import {
  listChatMessageSegments,
  setChatModelSelectionMode,
  type OwnedChat,
} from './cloud-service';

type CloudRoutingModel = RoutingCatalogModel;

export class CloudAutoModelReplayUnavailableError extends Error {
  readonly code = 'model_routing_replay_model_unavailable';

  constructor() {
    super(
      'The model picked for this message is no longer available. Send a new message to try again.',
    );
    this.name = 'CloudAutoModelReplayUnavailableError';
  }
}

function requireReplayModel(
  models: readonly CloudRoutingModel[],
  modelId: string,
): CloudRoutingModel {
  const selected = models.find((model) => routingModelId(model) === modelId);
  if (!selected) throw new CloudAutoModelReplayUnavailableError();
  return selected;
}

async function loadRecentConversation(
  chat: OwnedChat,
): Promise<AutoModelRoutingRecentMessage[]> {
  try {
    const segments = await listChatMessageSegments(chat, {
      // Fetch enough rows for interleaved system/tool entries while retaining
      // no more than the protocol's twelve conversational messages.
      limit: 24,
      direction: 'backward',
    });
    // Oldest session first (a rebuilt worktree's chat spans sessions), and by
    // sequence within one: sequences restart per session, so they never
    // order messages across sessions (REG-3022 C3).
    const conversational = segments
      .flatMap((messages) =>
        messages
          .filter(
            (message) =>
              message.role === 'USER' || message.role === 'ASSISTANT',
          )
          .sort((left, right) => {
            if (left.sequence !== undefined && right.sequence !== undefined) {
              return left.sequence - right.sequence;
            }
            return left.createdAtMs - right.createdAtMs;
          }),
      )
      .map((message) => ({
        role:
          message.role === 'USER' ? ('user' as const) : ('assistant' as const),
        text: message.text,
      }));
    return truncateAutoModelRoutingRecentMessages(conversational);
  } catch {
    // The current prompt is sufficient to route; transcript availability must
    // not turn a nonessential evaluator call into a blocked user send.
    return [];
  }
}

export interface ResolveCloudAutoModelInput {
  user: BrowserFeatureFlagUser & { id: number };
  chat: OwnedChat;
  policyOwner?: VerifiedWorkOwner;
  prompt: string;
  requestId: string;
  thinkingLevel?: string | null;
  fast: boolean;
  attachmentCounts: { files: number; images: number; documents: number };
}

interface ResolveCloudAutoModelResult {
  modelId: string;
  modelLabel: string;
  fallbackReason?: AutoModelRoutingFallbackReason;
  modelSelectionMode?: 'manual';
}

export async function resolveCloudAutoModel(
  input: ResolveCloudAutoModelInput,
): Promise<ResolveCloudAutoModelResult> {
  // Before any replay, funding, or decision write. Checked against the chat
  // owner's memberships, the same principal funding uses. `getOwnedChat` only
  // returns a chat whose workspace account belongs to the sender, so the
  // sender is the owner; `input.user` is the fallback only when the owner row
  // has no routing projection (no email), and it is the same principal.
  await assertCloudWorkOwner(
    input.chat.ownerRoutingUser ?? input.user,
    input.chat.workspaceOwnerOrganization ?? null,
  );
  // Auto never picks a gateway model, so "only this gateway" refuses it here.
  const workOwner = verifiedWorkOwnerForWorkspace(
    input.chat.workspaceOwnerOrganization,
  );
  await assertCloudGatewayModelAllowed(input.user.id, workOwner, undefined);
  const catalog = await loadCloudModelCatalogForUser(input.user.id, {
    owner: input.policyOwner,
    workOwner,
  });
  const current = catalog.models.find(
    (model) => model.id === input.chat.modelDefinitionId,
  );
  const defaultModel = catalog.models.find(
    (model) => model.id === catalog.defaultModelId,
  );
  // The hosted New Task flow provisions an empty Auto chat before sending its
  // first prompt. Its null model/stream cursor means no turn has captured a
  // harness yet, so that first decision may consider both Claude and Codex.
  // Once any turn is accepted, the selected model is persisted and every
  // later decision stays within its harness. The default remains the safe
  // compatibility lock only for an older started row that lacks that model.
  const unstarted =
    input.chat.modelDefinitionId == null && input.chat.streamAfter == null;
  const capturedHarness = unstarted
    ? undefined
    : (current?.harness ?? defaultModel?.harness);
  const eligibleUnbounded = eligibleRoutingModels(catalog.models, {
    ...(capturedHarness === undefined ? {} : { capturedHarness }),
    thinkingLevel: input.thinkingLevel,
    fast: input.fast,
  });
  const fallbackModel =
    eligibleUnbounded.find((model) => model.id === current?.id) ??
    eligibleUnbounded.find((model) => model.id === defaultModel?.id) ??
    eligibleUnbounded[0];
  if (!fallbackModel) {
    throw new Error('No eligible cloud model is available');
  }
  const firstTurnHarnessPins = unstarted
    ? (['claude', 'codex'] as const).map(
        (harness) =>
          eligibleUnbounded.find((model) => model.harness === harness)?.id,
      )
    : [];
  const eligible = capRoutingCandidates(eligibleUnbounded, [
    fallbackModel.id,
    defaultModel?.id,
    ...firstTurnHarnessPins,
  ]);

  const recentMessages = await loadRecentConversation(input.chat);
  const candidates: AutoModelRoutingCandidate[] = buildRoutingCandidates(
    eligible,
    catalog.defaultModelId,
    'ai_credits',
  );
  const routingRequest: AutoModelRoutingRequestV1 = {
    schemaVersion: 1,
    requestId: input.requestId,
    surface: 'cloud',
    currentModelId: current === undefined ? undefined : routingModelId(current),
    fallbackModelId: routingModelId(fallbackModel),
    ...(capturedHarness === undefined ? {} : { capturedHarness }),
    executionLane: 'ai_credits',
    candidates,
    state: buildRoutingState({
      prompt: input.prompt,
      recentMessages,
      attachmentCounts: input.attachmentCounts,
      thinkingLevel: input.thinkingLevel,
      fast: input.fast,
      workspace: 'cloud',
    }),
  };
  const routingEnabled = await isModelRoutingEnabledForBrowserUser(input.user);
  const replay = await replayAutoModelRoutingDecision({
    userId: input.user.id,
    routingScopeId: `chat:${input.chat.chatId}`,
    request: routingRequest,
    owner: input.policyOwner,
  });
  if (replay) {
    if (replay.fallbackReason === 'policy_blocked') {
      await setChatModelSelectionMode(
        input.user.id,
        input.chat.chatId,
        'manual',
      );
    }
    const selected = requireReplayModel(eligible, replay.modelId);
    return {
      modelId: selected.id,
      modelLabel: selected.label,
      ...(replay.outcome === 'fallback' && replay.fallbackReason
        ? { fallbackReason: replay.fallbackReason }
        : {}),
      ...(replay.fallbackReason === 'policy_blocked'
        ? { modelSelectionMode: 'manual' as const }
        : {}),
    };
  }

  if (!routingEnabled) {
    const decision = await persistAutoModelRoutingFallback({
      userId: input.user.id,
      routingScopeId: `chat:${input.chat.chatId}`,
      request: routingRequest,
      reason: 'policy_blocked',
      owner: input.policyOwner,
    });
    await setChatModelSelectionMode(input.user.id, input.chat.chatId, 'manual');
    const selected =
      eligible.find((model) => routingModelId(model) === decision.modelId) ??
      fallbackModel;
    return {
      modelId: selected.id,
      modelLabel: selected.label,
      fallbackReason: 'policy_blocked',
      modelSelectionMode: 'manual',
    };
  }
  const funding = await resolveModelRoutingFunding(
    input.user.id,
    input.chat.workspaceOwnerOrganization ?? null,
  );
  if (!funding || eligible.length < 2) {
    const reason = funding ? 'no_eligible_models' : 'insufficient_credits';
    const decision = await persistAutoModelRoutingFallback({
      userId: input.user.id,
      routingScopeId: `chat:${input.chat.chatId}`,
      request: routingRequest,
      reason,
      owner: input.policyOwner,
    });
    const selected =
      eligible.find((model) => routingModelId(model) === decision.modelId) ??
      fallbackModel;
    return {
      modelId: selected.id,
      modelLabel: selected.label,
      fallbackReason: reason,
    };
  }
  const decision = await resolveAutoModelRouting({
    userId: input.user.id,
    fundingOrganizationId: funding.fundingOrganizationId,
    routingScopeId: `chat:${input.chat.chatId}`,
    request: routingRequest,
    owner: input.policyOwner,
  });
  if (decision.fallbackReason === 'policy_blocked') {
    await setChatModelSelectionMode(input.user.id, input.chat.chatId, 'manual');
  }
  const selected =
    eligible.find((model) => routingModelId(model) === decision.modelId) ??
    fallbackModel;
  return {
    modelId: selected.id,
    modelLabel: selected.label,
    ...(decision.outcome === 'fallback' && decision.fallbackReason
      ? { fallbackReason: decision.fallbackReason }
      : {}),
    ...(decision.fallbackReason === 'policy_blocked'
      ? { modelSelectionMode: 'manual' as const }
      : {}),
  };
}

export async function resolveCloudAutoNewChatModel(input: {
  user: BrowserFeatureFlagUser & { id: number };
  /** The new chat's workspace owner organization; null = Personal. */
  workspaceOwnerOrganization: WorkspaceOwnerOrganizationRef | null;
  prompt: string;
  requestId: string;
  thinkingLevel?: string | null;
  fast: boolean;
}): Promise<string> {
  // The creator owns the workspace, so their memberships are the owner's.
  await assertCloudWorkOwner(input.user, input.workspaceOwnerOrganization);
  const workOwner = verifiedWorkOwnerForWorkspace(
    input.workspaceOwnerOrganization,
  );
  const owner = (await isCanopyOrgProjectsEnabledForBrowserUser(input.user))
    ? workOwner
    : undefined;
  await assertCloudGatewayModelAllowed(input.user.id, workOwner, undefined);
  const catalog = await loadCloudModelCatalogForUser(input.user.id, {
    owner,
    workOwner,
  });
  const eligibleUnbounded = eligibleRoutingModels(catalog.models, {
    thinkingLevel: input.thinkingLevel,
    fast: input.fast,
  });
  const fallbackModel =
    eligibleUnbounded.find((model) => model.id === catalog.defaultModelId) ??
    eligibleUnbounded[0];
  if (!fallbackModel) throw new Error('No eligible cloud model is available');
  const firstTurnHarnessPins = (['claude', 'codex'] as const).map(
    (harness) =>
      eligibleUnbounded.find((model) => model.harness === harness)?.id,
  );
  const eligible = capRoutingCandidates(eligibleUnbounded, [
    fallbackModel.id,
    ...firstTurnHarnessPins,
  ]);
  const candidates: AutoModelRoutingCandidate[] = buildRoutingCandidates(
    eligible,
    catalog.defaultModelId,
    'ai_credits',
  );
  const routingRequest: AutoModelRoutingRequestV1 = {
    schemaVersion: 1,
    requestId: input.requestId,
    surface: 'cloud',
    fallbackModelId: routingModelId(fallbackModel),
    executionLane: 'ai_credits',
    candidates,
    state: buildRoutingState({
      prompt: input.prompt,
      recentMessages: [],
      attachmentCounts: { files: 0, images: 0, documents: 0 },
      thinkingLevel: input.thinkingLevel,
      fast: input.fast,
      workspace: 'cloud',
    }),
  };
  const routingEnabled = await isModelRoutingEnabledForBrowserUser(input.user);
  const replay = await replayAutoModelRoutingDecision({
    userId: input.user.id,
    request: routingRequest,
    owner,
  });
  if (replay) {
    return requireReplayModel(eligible, replay.modelId).id;
  }
  if (!routingEnabled) {
    const decision = await persistAutoModelRoutingFallback({
      userId: input.user.id,
      request: routingRequest,
      reason: 'policy_blocked',
      owner,
    });
    return (
      eligible.find((model) => routingModelId(model) === decision.modelId)
        ?.id ?? fallbackModel.id
    );
  }
  const funding = await resolveModelRoutingFunding(
    input.user.id,
    input.workspaceOwnerOrganization,
  );
  if (!funding || eligible.length < 2) {
    const decision = await persistAutoModelRoutingFallback({
      userId: input.user.id,
      request: routingRequest,
      reason: funding ? 'no_eligible_models' : 'insufficient_credits',
      owner,
    });
    return (
      eligible.find((model) => routingModelId(model) === decision.modelId)
        ?.id ?? fallbackModel.id
    );
  }
  const decision = await resolveAutoModelRouting({
    userId: input.user.id,
    fundingOrganizationId: funding.fundingOrganizationId,
    request: routingRequest,
    owner,
  });
  return (
    eligible.find((model) => routingModelId(model) === decision.modelId)?.id ??
    fallbackModel.id
  );
}
