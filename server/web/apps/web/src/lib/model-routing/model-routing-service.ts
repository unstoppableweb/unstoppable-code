import { createHash } from 'node:crypto';
import {
  AI_GATEWAY_MODEL_CATALOG_VERSION,
  type AiGatewayHarness,
} from '@canopy/protocol/ai-gateway-models';
import {
  benchmarkModelRoutingUsage,
  finalizeModelRoutingSavings,
  priceModelRoutingUsage,
  shouldKeepCurrentModelForCache,
  type AutoModelRoutingFallbackReason,
  type AutoModelRoutingRequestV1,
  type AutoModelRoutingResponseV1,
  type ModelRoutingAttributionV1,
} from '@canopy/protocol/model-routing';
import { Prisma } from '../../../generated/client';
import { getActiveAiGatewayModelCatalog } from '@/lib/ai-gateway-models/catalog-service';
import { creditsFromUsd } from '@/lib/billing/ledger-service';
import { debitWithOrgFallback } from '@/lib/billing/debit-with-org-fallback';
import { debitAndMaybeAutoTopUp } from '@/lib/billing/debit-with-auto-top-up';
import type { LedgerOwner } from '@/lib/billing/ledger-types';
import {
  NATIVE_CAPABLE_MODELS,
  NATIVE_ONLY_MODELS,
} from '@/lib/generated/native-only-models';
import { loadCloudModelCatalogForUser } from '@/lib/cloud/model-catalog';
import {
  resolveFundingDecision,
  type FundingOrganization,
} from '@/lib/llm-proxy/billing-source';
import { GATEWAY_RECOVERY_CREDENTIAL_REF } from '@/lib/llm-proxy/generation-recovery';
import {
  recordPendingSessionGeneration,
  recordProxyAdmissionReceipt,
  settlePendingSessionDebit,
  updatePendingSessionDebitReceipt,
} from '@/lib/llm-proxy/pending-session-debits';
import { loggerFor } from '@/lib/logger';
import {
  getModelPolicyForUser,
  isModelBlockedByPolicy,
} from '@/lib/model-policy/model-policy-service';
import { prisma } from '@/lib/prisma';
import type { VerifiedWorkOwner } from '@/lib/work-owner/verified-work-owner';
import {
  evaluateModelChoice,
  JevEvaluationError,
  JevRequestNotSentError,
  type JevEvaluationEvidence,
} from './jev-client';

const logger = loggerFor('model-routing');
const POLICY_REVISION = 'model-routing-v1';
const DECISION_LEASE_MS = 5_000;
const DECISION_RETENTION_MS = 30 * 24 * 60 * 60_000;

const nativeCapableModelById = new Map<
  string,
  { policyId: string; recommendedHarness: AiGatewayHarness }
>();
for (const model of NATIVE_CAPABLE_MODELS) {
  nativeCapableModelById.set(model.id, model);
}

interface InFlightDecision {
  digest: string;
  promise: Promise<AutoModelRoutingResponseV1>;
}

const inFlight = new Map<string, InFlightDecision>();

export class ModelRoutingDigestConflictError extends Error {
  constructor() {
    super('requestId was already used with a different routing input');
    this.name = 'ModelRoutingDigestConflictError';
  }
}

export class ModelRoutingInProgressError extends Error {
  readonly code = 'model_routing_in_progress';
  readonly retryAfterSeconds = 1;

  constructor() {
    super('Model routing is still in progress. Try again in a moment.');
    this.name = 'ModelRoutingInProgressError';
  }
}

export interface ResolveAutoModelRoutingInput {
  userId: number;
  fundingOrganizationId: number | null;
  /** Immutable host-owned chat identity used to fence cloud request-id replay. */
  routingScopeId?: string;
  request: AutoModelRoutingRequestV1;
  owner?: VerifiedWorkOwner;
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function routingInputDigest(
  request: AutoModelRoutingRequestV1,
  routingScopeId?: string,
  owner?: VerifiedWorkOwner,
): string {
  const policyOwner =
    owner?.kind === 'organization'
      ? { kind: owner.kind, externalId: owner.externalId.toLowerCase() }
      : (owner ?? null);
  if (request.surface !== 'cloud') return digest({ request, policyOwner });
  // A cloud retry arrives after Core may already have accepted the turn. At
  // that point both the transcript and the chat's current/fallback model can
  // reflect the accepted decision. A first-turn cross-harness choice also
  // narrows the next snapshot from every eligible harness to the selected
  // harness. Hash the immutable host-owned chat scope and user-authored turn
  // inputs, but not either mutable routing snapshot, so the durable decision
  // can reach Core's clientRequestId replay path.
  return digest({
    schemaVersion: request.schemaVersion,
    requestId: request.requestId,
    surface: request.surface,
    routingScopeId: routingScopeId ?? null,
    executionLane: request.executionLane,
    policyOwner,
    state: {
      prompt: request.state.prompt,
      attachmentCounts: request.state.attachmentCounts,
      mode: request.state.mode,
    },
  });
}

export function buildModelRoutingUsageRequestId(
  userId: number,
  requestId: string,
): string {
  return `jev:${digest(`${userId}:${requestId}`).slice(0, 48)}`;
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}

function responseFromDecision(decision: {
  requestId: string;
  status: 'IN_FLIGHT' | 'SELECTED' | 'FALLBACK';
  fallbackModelId: string;
  selectedModelId: string | null;
  failureCode: string | null;
  costUsd: Prisma.Decimal | null;
  billedCredits: Prisma.Decimal | null;
}): AutoModelRoutingResponseV1 {
  const selected = decision.status === 'SELECTED';
  return {
    schemaVersion: 1,
    requestId: decision.requestId,
    outcome: selected ? 'selected' : 'fallback',
    modelId: decision.selectedModelId ?? decision.fallbackModelId,
    ...(decision.costUsd == null
      ? {}
      : { routingCostUsd: decision.costUsd.toNumber() }),
    ...(decision.billedCredits == null
      ? {}
      : { routingCredits: decision.billedCredits.toNumber() }),
    ...(!selected && decision.failureCode
      ? {
          fallbackReason:
            decision.failureCode as AutoModelRoutingFallbackReason,
        }
      : {}),
  };
}

function benchmarkModelIdFor(
  request: AutoModelRoutingRequestV1,
  modelId: string,
): string | null {
  const model = request.candidates.find(
    (candidate) => candidate.modelId === modelId,
  );
  return (
    request.candidates.find(
      (candidate) =>
        candidate.harness === model?.harness && candidate.isDefault === true,
    )?.modelId ?? null
  );
}

async function claimRoutingDecision(
  userId: number,
  request: AutoModelRoutingRequestV1,
  inputDigest: string,
  policyRevision: string,
) {
  const now = new Date();
  const fallbackBenchmarkModelId = benchmarkModelIdFor(
    request,
    request.fallbackModelId,
  );
  try {
    const decision = await prisma.modelRoutingDecision.create({
      data: {
        userId,
        requestId: request.requestId,
        inputDigest,
        surface: request.surface,
        capturedHarness: request.capturedHarness ?? null,
        executionLane: request.executionLane,
        fallbackModelId: request.fallbackModelId,
        selectedModelId: null,
        benchmarkModelId: fallbackBenchmarkModelId,
        status: 'IN_FLIGHT',
        failureCode: null,
        policyRevision,
        leaseExpiresAt: new Date(now.getTime() + DECISION_LEASE_MS),
        expiresAt: new Date(now.getTime() + DECISION_RETENTION_MS),
      },
    });
    return { kind: 'claimed' as const, decision, fallbackBenchmarkModelId };
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error;
    const raced = await prisma.modelRoutingDecision.findUnique({
      where: { userId_requestId: { userId, requestId: request.requestId } },
    });
    if (!raced || raced.inputDigest !== inputDigest) {
      throw new ModelRoutingDigestConflictError();
    }
    if (raced.status === 'IN_FLIGHT') throw new ModelRoutingInProgressError();
    return {
      kind: 'replay' as const,
      response: responseFromDecision(raced),
    };
  }
}

async function transitionInFlightDecision(
  decision: { id: number; leaseExpiresAt: Date },
  data: Prisma.ModelRoutingDecisionUpdateManyMutationInput,
) {
  const transitioned = await prisma.modelRoutingDecision.updateMany({
    where: {
      id: decision.id,
      status: 'IN_FLIGHT',
      leaseExpiresAt: decision.leaseExpiresAt,
    },
    data,
  });
  const current = await prisma.modelRoutingDecision.findUnique({
    where: { id: decision.id },
  });
  if (!current) {
    throw new Error('Routing decision disappeared during terminal transition');
  }
  if (current.status === 'IN_FLIGHT') {
    throw new ModelRoutingInProgressError();
  }
  return { decision: current, won: transitioned.count === 1 };
}

async function replayStoredDecision(
  userId: number,
  request: AutoModelRoutingRequestV1,
  inputDigest: string,
): Promise<AutoModelRoutingResponseV1 | null> {
  const existing = await prisma.modelRoutingDecision.findUnique({
    where: { userId_requestId: { userId, requestId: request.requestId } },
  });
  if (!existing) return null;
  if (existing.inputDigest !== inputDigest) {
    throw new ModelRoutingDigestConflictError();
  }
  if (existing.status !== 'IN_FLIGHT') return responseFromDecision(existing);
  if (existing.leaseExpiresAt.getTime() > Date.now()) {
    throw new ModelRoutingInProgressError();
  }
  const recovered = await transitionInFlightDecision(existing, {
    status: 'FALLBACK',
    failureCode: 'unavailable',
    selectedModelId: existing.fallbackModelId,
    completedAt: new Date(),
  });
  return responseFromDecision(recovered.decision);
}

/** Replay a durable decision before applying policy or funding to new work. */
export async function replayAutoModelRoutingDecision(input: {
  userId: number;
  routingScopeId?: string;
  request: AutoModelRoutingRequestV1;
  owner?: VerifiedWorkOwner;
}): Promise<AutoModelRoutingResponseV1 | null> {
  return replayStoredDecision(
    input.userId,
    input.request,
    routingInputDigest(input.request, input.routingScopeId, input.owner),
  );
}

/** Persist a host-side executable fallback under the same replay fence as Jev. */
export async function persistAutoModelRoutingFallback(input: {
  userId: number;
  routingScopeId?: string;
  request: AutoModelRoutingRequestV1;
  reason: AutoModelRoutingFallbackReason;
  owner?: VerifiedWorkOwner;
}): Promise<AutoModelRoutingResponseV1> {
  const inputDigest = routingInputDigest(
    input.request,
    input.routingScopeId,
    input.owner,
  );
  const replay = await replayStoredDecision(
    input.userId,
    input.request,
    inputDigest,
  );
  if (replay) return replay;
  const claim = await claimRoutingDecision(
    input.userId,
    input.request,
    inputDigest,
    POLICY_REVISION,
  );
  if (claim.kind === 'replay') return claim.response;
  const terminal = await transitionInFlightDecision(claim.decision, {
    status: 'FALLBACK',
    failureCode: input.reason,
    selectedModelId: input.request.fallbackModelId,
    costUsd: new Prisma.Decimal(0),
    billedCredits: new Prisma.Decimal(0),
    completedAt: new Date(),
  });
  return responseFromDecision(terminal.decision);
}

/**
 * Whether this user/request pair has a terminal decision safe to replay after
 * rollout changes. An active decision must finish before a host can provision
 * from it, otherwise the retry fallback can race the evaluator's final model.
 */
export async function getAutoModelRoutingDecisionStatus(input: {
  userId: number;
  requestId: string;
}): Promise<'IN_FLIGHT' | 'SELECTED' | 'FALLBACK' | null> {
  const existing = await prisma.modelRoutingDecision.findUnique({
    where: {
      userId_requestId: {
        userId: input.userId,
        requestId: input.requestId,
      },
    },
    select: { status: true },
  });
  return existing?.status ?? null;
}

export async function hasTerminalAutoModelRoutingDecision(input: {
  userId: number;
  requestId: string;
}): Promise<boolean> {
  const status = await getAutoModelRoutingDecisionStatus(input);
  return status === 'SELECTED' || status === 'FALLBACK';
}

async function validateCandidateSnapshot(
  userId: number,
  request: AutoModelRoutingRequestV1,
  owner?: VerifiedWorkOwner,
): Promise<{
  policyRevision: string;
  valid: boolean;
  failureReason?: 'policy_blocked';
  /** The request's candidates this server recognizes, in request order. */
  candidates: AutoModelRoutingRequestV1['candidates'];
}> {
  const settings = await getModelPolicyForUser(userId);
  if (isModelBlockedByPolicy('typesafe-ai/jev', settings, owner)) {
    return {
      policyRevision: digest(settings),
      valid: false,
      failureReason: 'policy_blocked',
      candidates: [],
    };
  }

  if (request.surface === 'cloud') {
    if (request.executionLane !== 'ai_credits') {
      return { policyRevision: digest(settings), valid: false, candidates: [] };
    }
    // Auto never routes to AI gateway models, so their rows are not needed.
    const catalog = await loadCloudModelCatalogForUser(userId, {
      owner,
      workOwner: undefined,
    });
    const known = new Map<string, AiGatewayHarness>();
    for (const model of catalog.models) {
      if (model.harness === undefined) continue;
      known.set(model.id, model.harness);
      if (model.gatewayId !== undefined) {
        known.set(model.gatewayId, model.harness);
      }
    }
    const blocked = request.candidates.some((candidate) =>
      isModelBlockedByPolicy(candidate.modelId, settings, owner),
    );
    return {
      policyRevision: digest(settings),
      valid:
        !blocked &&
        request.candidates.every(
          (candidate) => known.get(candidate.modelId) === candidate.harness,
        ),
      ...(blocked ? { failureReason: 'policy_blocked' as const } : {}),
      candidates: request.candidates,
    };
  }

  const catalog = await getActiveAiGatewayModelCatalog(
    AI_GATEWAY_MODEL_CATALOG_VERSION,
  );

  const known = new Map<
    string,
    {
      harness: AiGatewayHarness;
      policyId: string;
      gateway: boolean;
      native: boolean;
      supportsImages?: boolean;
    }
  >();
  for (const model of catalog.models) {
    const nativeModel =
      nativeCapableModelById.get(model.gatewayId) ??
      nativeCapableModelById.get(model.id);
    const native =
      nativeModel !== undefined &&
      nativeModel.policyId === model.gatewayId &&
      nativeModel.recommendedHarness === model.recommendedHarness;
    const identity = {
      harness: model.recommendedHarness,
      policyId: model.gatewayId,
      gateway: true,
      native,
      supportsImages: model.supportsImages === true,
    } as const;
    known.set(model.id, identity);
    known.set(model.gatewayId, identity);
  }
  if (request.executionLane === 'provider_subscription') {
    for (const model of NATIVE_CAPABLE_MODELS) {
      const catalogIdentity = known.get(model.policyId);
      if (catalogIdentity === undefined) {
        // Running on the user's own provider sign-in needs no AI Credits
        // catalog row, so a native model whose row is inactive, filtered by
        // catalog version, or absent stays eligible on this lane.
        known.set(model.id, {
          harness: model.recommendedHarness,
          policyId: model.policyId,
          gateway: false,
          native: true,
        });
      } else if (catalogIdentity.harness === model.recommendedHarness) {
        known.set(model.id, catalogIdentity);
      }
    }
    for (const model of NATIVE_ONLY_MODELS) {
      known.set(model.id, {
        harness: model.recommendedHarness,
        policyId: model.id,
        gateway: false,
        native: true,
      });
    }
  }

  // A policy-blocked candidate still refuses the whole snapshot: the desktop's
  // policy view is out of date, and routing must not quietly substitute. A
  // candidate this server simply doesn't recognize (a retired or not-yet-
  // released model) is dropped instead, so one catalog difference can't turn
  // Auto off for a whole harness. The fallback itself must be recognized.
  const blocked = request.candidates.some((candidate) => {
    const model = known.get(candidate.modelId);
    return (
      model !== undefined &&
      isModelBlockedByPolicy(model.policyId, settings, owner)
    );
  });
  const candidates = request.candidates.filter((candidate) => {
    const model = known.get(candidate.modelId);
    return (
      model !== undefined &&
      (model.harness === candidate.harness ||
        (candidate.harness === 'opencode' &&
          request.surface === 'desktop' &&
          request.executionLane === 'ai_credits' &&
          request.capturedHarness === 'opencode' &&
          (request.state.attachmentCounts.images === 0 ||
            model.supportsImages === true))) &&
      (request.executionLane === 'provider_subscription'
        ? model.native
        : model.gateway)
    );
  });
  return {
    policyRevision: digest(settings),
    valid:
      !blocked &&
      candidates.some(
        (candidate) => candidate.modelId === request.fallbackModelId,
      ),
    ...(blocked ? { failureReason: 'policy_blocked' as const } : {}),
    candidates,
  };
}

/** Resolve the same personal-first, eligible-org-second funding admission used by the proxy. */
export async function resolveModelRoutingFunding(
  userId: number,
  organization: FundingOrganization | null,
): Promise<{ fundingOrganizationId: number | null } | null> {
  const decision = await resolveFundingDecision({ userId, organization });
  return decision.funded
    ? { fundingOrganizationId: decision.fundingOrganizationId }
    : null;
}

/**
 * Bounded maintenance for short-lived decision rows. Pending debit receipts
 * remain the authority for ambiguous Gateway spend, so a terminal decision is
 * deleted only after its retention deadline and only when its receipt is gone.
 */
export async function runModelRoutingDecisionMaintenance(
  now = new Date(),
): Promise<{ abandoned: number; deleted: number }> {
  const abandoned = await prisma.modelRoutingDecision.updateMany({
    where: { status: 'IN_FLIGHT', leaseExpiresAt: { lt: now } },
    data: {
      status: 'FALLBACK',
      failureCode: 'unavailable',
      completedAt: now,
    },
  });
  const expired = await prisma.modelRoutingDecision.findMany({
    where: {
      status: { in: ['SELECTED', 'FALLBACK'] },
      expiresAt: { lte: now },
    },
    orderBy: { id: 'asc' },
    take: 100,
    select: { id: true, userId: true, requestId: true },
  });
  const receiptIds = expired.map((decision) =>
    buildModelRoutingUsageRequestId(decision.userId, decision.requestId),
  );
  const pending =
    receiptIds.length === 0
      ? []
      : await prisma.coworkSessionPendingDebit.findMany({
          where: { usageRequestId: { in: receiptIds } },
          select: { usageRequestId: true },
        });
  const unsettled = new Set(pending.map((row) => row.usageRequestId));
  const deletableIds = expired
    .filter(
      (decision) =>
        !unsettled.has(
          buildModelRoutingUsageRequestId(decision.userId, decision.requestId),
        ),
    )
    .map((decision) => decision.id);
  const deleted =
    deletableIds.length === 0
      ? { count: 0 }
      : await prisma.modelRoutingDecision.deleteMany({
          where: { id: { in: deletableIds } },
        });
  return { abandoned: abandoned.count, deleted: deleted.count };
}

function parseStoredModelRoutingAttribution(
  value: unknown,
): ModelRoutingAttributionV1 | undefined {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    !('schemaVersion' in value) ||
    value.schemaVersion !== 1 ||
    !('selectionMode' in value) ||
    value.selectionMode !== 'auto' ||
    !('outcome' in value) ||
    (value.outcome !== 'selected' && value.outcome !== 'fallback') ||
    !('executionLane' in value) ||
    (value.executionLane !== 'provider_subscription' &&
      value.executionLane !== 'ai_credits') ||
    !('selectedModelId' in value) ||
    typeof value.selectedModelId !== 'string'
  ) {
    return undefined;
  }
  return value as unknown as ModelRoutingAttributionV1;
}

/**
 * Complete routing attribution after the generic debit sweep recovers an
 * authoritative Jev generation cost. The caller invokes this before deleting
 * the pending receipt, so any failed backfill remains retryable.
 */
export async function reconcileSettledModelRoutingDebit(input: {
  userId: number;
  amountCredits: { toNumber(): number };
  metadata: unknown;
}): Promise<void> {
  if (
    typeof input.metadata !== 'object' ||
    input.metadata === null ||
    Array.isArray(input.metadata)
  ) {
    return;
  }
  const metadata = input.metadata as Record<string, unknown>;
  if (metadata['reason'] !== 'jev_model_routing') return;
  const decisionId = metadata['decisionId'];
  const gatewayCostUsd = metadata['gatewayCostUsd'];
  if (
    typeof decisionId !== 'string' ||
    typeof gatewayCostUsd !== 'number' ||
    !Number.isFinite(gatewayCostUsd) ||
    gatewayCostUsd < 0
  ) {
    throw new Error('Recovered Jev debit metadata is incomplete');
  }

  await prisma.$transaction(async (tx) => {
    const decision = await tx.modelRoutingDecision.findUnique({
      where: { externalId: decisionId },
    });
    if (
      !decision ||
      decision.userId !== input.userId ||
      (decision.status !== 'SELECTED' && decision.status !== 'FALLBACK')
    ) {
      throw new Error('Recovered Jev debit has no terminal routing decision');
    }
    const completed = await tx.modelRoutingDecision.update({
      where: { id: decision.id },
      data: {
        costUsd: new Prisma.Decimal(gatewayCostUsd),
        billedCredits: new Prisma.Decimal(input.amountCredits.toNumber()),
      },
    });
    await tx.$queryRaw`
      SELECT id
      FROM transcript_turns
      WHERE created_by_user_id = ${input.userId}
        AND client_user_message_id = ${completed.requestId}
      FOR UPDATE
    `;
    const turns = await tx.transcriptTurn.findMany({
      where: {
        createdByUserId: input.userId,
        clientUserMessageId: completed.requestId,
      },
      select: {
        id: true,
        completedAt: true,
        inputTokens: true,
        outputTokens: true,
        cacheReadInputTokens: true,
        cacheCreationInputTokens: true,
        totalCostUsd: true,
        modelRoutingJson: true,
      },
    });
    for (const turn of turns) {
      const persisted = parseStoredModelRoutingAttribution(
        turn.modelRoutingJson,
      );
      const attribution: ModelRoutingAttributionV1 = persisted
        ? {
            ...persisted,
            routingCostUsd: gatewayCostUsd,
            routingCredits: input.amountCredits.toNumber(),
          }
        : {
            schemaVersion: 1,
            selectionMode: 'auto',
            outcome: completed.status === 'SELECTED' ? 'selected' : 'fallback',
            executionLane:
              completed.executionLane === 'provider_subscription'
                ? 'provider_subscription'
                : 'ai_credits',
            ...(completed.benchmarkModelId
              ? { benchmarkModelId: completed.benchmarkModelId }
              : {}),
            selectedModelId:
              completed.selectedModelId ?? completed.fallbackModelId,
            routingCostUsd: gatewayCostUsd,
            routingCredits: input.amountCredits.toNumber(),
          };
      const usage = {
        input: Number(turn.inputTokens),
        output: Number(turn.outputTokens),
        cacheReadInput: Number(turn.cacheReadInputTokens),
        cacheCreationInput: Number(turn.cacheCreationInputTokens),
      };
      const benchmark = attribution.benchmarkModelId
        ? priceModelRoutingUsage(
            attribution.benchmarkModelId,
            benchmarkModelRoutingUsage(
              usage,
              attribution.cacheMissContextTokens,
            ),
          )
        : undefined;
      const finalized =
        persisted?.savings?.status === 'computed' &&
        persisted.routingCostUsd === gatewayCostUsd
          ? attribution
          : finalizeModelRoutingSavings({
              attribution,
              usageComplete:
                turn.completedAt !== null && turn.totalCostUsd !== null,
              ...(turn.totalCostUsd === null
                ? {}
                : { selectedExecutionCostUsd: turn.totalCostUsd.toNumber() }),
              selectedCostBasis:
                attribution.executionLane === 'ai_credits' &&
                completed.surface === 'cloud'
                  ? 'gateway_actual'
                  : 'api_equivalent',
              ...(benchmark === undefined ? {} : { benchmark }),
            });
      await tx.transcriptTurn.update({
        where: { id: turn.id },
        data: {
          modelRoutingJson: finalized as unknown as Prisma.InputJsonValue,
        },
      });
    }
  });
}

async function attachMissingEvaluationEvidence(
  decisionId: number,
  evidence: JevEvaluationEvidence,
) {
  const updates: Promise<unknown>[] = [];
  if (evidence.gatewayGenerationId !== undefined) {
    updates.push(
      prisma.modelRoutingDecision.updateMany({
        where: { id: decisionId, gatewayGenerationId: null },
        data: { gatewayGenerationId: evidence.gatewayGenerationId },
      }),
    );
  }
  if (evidence.selectedProbability !== undefined) {
    updates.push(
      prisma.modelRoutingDecision.updateMany({
        where: { id: decisionId, selectedProbability: null },
        data: {
          selectedProbability: new Prisma.Decimal(evidence.selectedProbability),
        },
      }),
    );
  }
  if (evidence.typesafeConfidence !== undefined) {
    updates.push(
      prisma.modelRoutingDecision.updateMany({
        where: { id: decisionId, typesafeConfidence: null },
        data: {
          typesafeConfidence: new Prisma.Decimal(evidence.typesafeConfidence),
        },
      }),
    );
  }
  if (evidence.inputTokens !== undefined) {
    updates.push(
      prisma.modelRoutingDecision.updateMany({
        where: { id: decisionId, inputTokens: null },
        data: { inputTokens: BigInt(evidence.inputTokens) },
      }),
    );
  }
  if (evidence.costUsd !== undefined) {
    updates.push(
      prisma.modelRoutingDecision.updateMany({
        where: { id: decisionId, costUsd: null },
        data: { costUsd: new Prisma.Decimal(evidence.costUsd) },
      }),
    );
  }
  await Promise.all(updates);
  const current = await prisma.modelRoutingDecision.findUnique({
    where: { id: decisionId },
  });
  if (!current) {
    throw new Error('Routing decision disappeared while attaching evidence');
  }
  return current;
}

function evaluatorFailureReason(
  error: unknown,
): AutoModelRoutingFallbackReason {
  if (
    error instanceof Error &&
    (error.name === 'TimeoutError' || error.name === 'AbortError')
  ) {
    return 'timeout';
  }
  if (error instanceof Error && error.message.includes('invalid answer')) {
    return 'invalid_answer';
  }
  return 'unavailable';
}

interface PreparedRoutingEvaluation {
  credits: Prisma.Decimal | null;
  metadata: Prisma.InputJsonObject;
}

async function prepareRoutingEvaluation(input: {
  userId: number;
  receiptId: string;
  metadata: Prisma.InputJsonObject;
  evidence: JevEvaluationEvidence;
}): Promise<PreparedRoutingEvaluation> {
  const fullMetadata: Prisma.InputJsonObject = {
    ...input.metadata,
    ...(input.evidence.gatewayGenerationId
      ? { gatewayGenerationId: input.evidence.gatewayGenerationId }
      : {}),
    ...(input.evidence.inputTokens === undefined
      ? {}
      : { inputTokens: input.evidence.inputTokens }),
    ...(input.evidence.costUsd === undefined
      ? {}
      : { gatewayCostUsd: input.evidence.costUsd }),
  };
  if (input.evidence.gatewayGenerationId) {
    await recordPendingSessionGeneration(input.receiptId, fullMetadata);
  }
  if (input.evidence.costUsd === undefined) {
    return { credits: null, metadata: fullMetadata };
  }

  const credits = new Prisma.Decimal(
    creditsFromUsd(input.evidence.costUsd),
  ).toDecimalPlaces(6);
  await updatePendingSessionDebitReceipt({
    usageRequestId: input.receiptId,
    userId: input.userId,
    apiKeyId: null,
    coreSessionId: null,
    amountCredits: credits,
    sessionSpendCredits: credits,
    metadata: fullMetadata,
  });
  return { credits, metadata: fullMetadata };
}

/** Credits billed for one routing evaluation, at the live Auto rate. */
export function modelRoutingEvaluationCredits(costUsd: number): Prisma.Decimal {
  return new Prisma.Decimal(creditsFromUsd(costUsd)).toDecimalPlaces(6);
}

/**
 * Debit one routing evaluation made outside a live turn (a routing backtest).
 * Same pricing, ledger reason, and receipt metadata shape as live Auto, tagged
 * with `usage: 'model_routing_backtest'`. Idempotent on `usageRequestId`, so a
 * resumed backtest replaying the same turn is never charged twice.
 */
export async function debitModelRoutingBacktestEvaluation(input: {
  owner: LedgerOwner;
  usageRequestId: string;
  costUsd: number;
  metadata: Record<string, unknown>;
}): Promise<Prisma.Decimal> {
  const credits = modelRoutingEvaluationCredits(input.costUsd);
  if (credits.lte(0)) return credits;
  await debitAndMaybeAutoTopUp({
    owner: input.owner,
    amountCredits: credits,
    reason: 'llm_proxy_usage',
    usageRequestId: input.usageRequestId,
    metadata: {
      ...input.metadata,
      reason: 'jev_model_routing',
      usage: 'model_routing_backtest',
      gatewayCostUsd: input.costUsd,
    },
  });
  return credits;
}

async function settlePreparedRoutingEvaluation(input: {
  userId: number;
  fundingOrganizationId: number | null;
  receiptId: string;
  decisionId: number;
  decisionExternalId: string;
  requestId: string;
  prepared: PreparedRoutingEvaluation;
}): Promise<Prisma.Decimal | null> {
  const { credits, metadata } = input.prepared;
  if (credits === null) return null;
  try {
    if (!credits.isZero()) {
      await debitWithOrgFallback({
        owner: { userId: input.userId },
        fundingOrganizationId: input.fundingOrganizationId,
        actorUserId: input.userId,
        amountCredits: credits,
        reason: 'llm_proxy_usage',
        usageRequestId: input.receiptId,
        metadata,
        replayable: true,
      });
    }
    // The terminal decision and Gateway evidence are persisted before debit.
    // Record the exact charge while the recovery receipt still exists so a
    // failed patch remains recoverable by the generic pending-debit sweep.
    await prisma.modelRoutingDecision.updateMany({
      where: { id: input.decisionId, billedCredits: null },
      data: { billedCredits: credits },
    });
  } catch (error) {
    logger.error('Jev routing debit deferred to reconciliation', {
      decisionId: input.decisionExternalId,
      requestId: input.requestId,
      error,
    });
    return null;
  }
  try {
    await settlePendingSessionDebit({ usageRequestId: input.receiptId });
  } catch (error) {
    // Billing and its terminal attribution are already durable. Keep the
    // receipt for an idempotent reconciliation pass if deletion failed.
    logger.error('Jev routing receipt cleanup deferred to reconciliation', {
      decisionId: input.decisionExternalId,
      requestId: input.requestId,
      error,
    });
  }
  const decision = await prisma.modelRoutingDecision.findUnique({
    where: { id: input.decisionId },
    select: { billedCredits: true },
  });
  return decision?.billedCredits ?? credits;
}

async function execute(
  input: ResolveAutoModelRoutingInput,
  inputDigest: string,
): Promise<AutoModelRoutingResponseV1> {
  const { userId, request } = input;
  const replay = await replayStoredDecision(userId, request, inputDigest);
  if (replay) return replay;

  const candidateSnapshot = await validateCandidateSnapshot(
    userId,
    request,
    input.owner,
  );
  const claim = await claimRoutingDecision(
    userId,
    request,
    inputDigest,
    candidateSnapshot.policyRevision || POLICY_REVISION,
  );
  if (claim.kind === 'replay') return claim.response;
  const existing = claim.decision;
  const fallbackBenchmarkModelId = claim.fallbackBenchmarkModelId;
  if (!candidateSnapshot.valid) {
    const terminal = await transitionInFlightDecision(existing, {
      status: 'FALLBACK',
      failureCode: candidateSnapshot.failureReason ?? 'stale_candidates',
      selectedModelId: request.fallbackModelId,
      costUsd: new Prisma.Decimal(0),
      billedCredits: new Prisma.Decimal(0),
      completedAt: new Date(),
    });
    return responseFromDecision(terminal.decision);
  }
  if (candidateSnapshot.candidates.length < 2) {
    const terminal = await transitionInFlightDecision(existing, {
      status: 'FALLBACK',
      failureCode: 'no_eligible_models',
      selectedModelId: request.fallbackModelId,
      benchmarkModelId: fallbackBenchmarkModelId ?? null,
      costUsd: new Prisma.Decimal(0),
      billedCredits: new Prisma.Decimal(0),
      completedAt: new Date(),
    });
    return responseFromDecision(terminal.decision);
  }

  const receiptId = buildModelRoutingUsageRequestId(userId, request.requestId);
  const receiptMetadata: Prisma.InputJsonObject = {
    reason: 'jev_model_routing',
    surface: request.surface,
    decisionId: existing.externalId,
    policyRevision: existing.policyRevision,
    gatewayCredentialRef: GATEWAY_RECOVERY_CREDENTIAL_REF,
  };
  await recordProxyAdmissionReceipt({
    usageRequestId: receiptId,
    userId,
    amountCredits: new Prisma.Decimal(0),
    metadata: receiptMetadata,
    fundingOrganizationId: input.fundingOrganizationId,
  });

  let evaluated: Awaited<ReturnType<typeof evaluateModelChoice>>;
  try {
    // Jev only chooses among the candidates this server recognizes.
    evaluated = await evaluateModelChoice({
      ...request,
      candidates: candidateSnapshot.candidates,
    });
  } catch (error) {
    if (error instanceof JevRequestNotSentError) {
      // No Gateway request exists to recover or bill. Remove the zero-cost
      // admission receipt now so it cannot dead-letter and pin this decision.
      await settlePendingSessionDebit({ usageRequestId: receiptId });
    }
    const failureCode = evaluatorFailureReason(error);
    const benchmarkModelId = fallbackBenchmarkModelId;
    const evidence =
      error instanceof JevEvaluationError ? error.evidence : undefined;
    const prepared = evidence
      ? await prepareRoutingEvaluation({
          userId,
          receiptId,
          metadata: {
            ...receiptMetadata,
            selectedModel: request.fallbackModelId,
          },
          evidence,
        })
      : null;
    logger.warn('Jev model-routing evaluation failed', {
      decisionId: existing.externalId,
      requestId: request.requestId,
      failureCode,
      error,
    });
    const terminal = await transitionInFlightDecision(existing, {
      status: 'FALLBACK',
      failureCode,
      selectedModelId: request.fallbackModelId,
      benchmarkModelId: benchmarkModelId ?? null,
      gatewayGenerationId: evidence?.gatewayGenerationId ?? null,
      typesafeConfidence:
        evidence?.typesafeConfidence === undefined
          ? null
          : new Prisma.Decimal(evidence.typesafeConfidence),
      inputTokens:
        evidence?.inputTokens === undefined
          ? null
          : BigInt(evidence.inputTokens),
      costUsd:
        evidence?.costUsd === undefined
          ? null
          : new Prisma.Decimal(evidence.costUsd),
      billedCredits: null,
      completedAt: new Date(),
    });
    let completed = terminal.decision;
    if (!terminal.won && evidence && completed.status === 'FALLBACK') {
      completed = await attachMissingEvaluationEvidence(completed.id, evidence);
    }
    const billedCredits = prepared
      ? await settlePreparedRoutingEvaluation({
          userId,
          fundingOrganizationId: input.fundingOrganizationId,
          receiptId,
          decisionId: existing.id,
          decisionExternalId: existing.externalId,
          requestId: request.requestId,
          prepared,
        })
      : null;
    return responseFromDecision({ ...completed, billedCredits });
  }

  // Jev judges the turn in isolation. Switching away from a model whose prompt
  // cache is warm makes the new model re-read the whole conversation, so a
  // cheaper pick that would cost more than it saves keeps the current model.
  const currentModelId = request.currentModelId;
  const keptForCache =
    currentModelId !== undefined &&
    candidateSnapshot.candidates.some(
      (candidate) => candidate.modelId === currentModelId,
    ) &&
    shouldKeepCurrentModelForCache({
      currentModelId,
      selectedModelId: evaluated.modelId,
      ...(request.currentContext
        ? { currentContext: request.currentContext }
        : {}),
    });
  const selectedModelId =
    keptForCache && currentModelId !== undefined
      ? currentModelId
      : evaluated.modelId;
  if (keptForCache) {
    logger.info('Auto kept the warm current model over a costlier switch', {
      decisionId: existing.externalId,
      requestId: request.requestId,
      evaluatedModelId: evaluated.modelId,
      selectedModelId,
      contextTokens: request.currentContext?.tokens,
    });
  }
  const benchmarkModelId = benchmarkModelIdFor(request, selectedModelId);
  const evaluationMetadata: Prisma.InputJsonObject = {
    ...receiptMetadata,
    selectedModel: selectedModelId,
  };
  const prepared = await prepareRoutingEvaluation({
    userId,
    receiptId,
    metadata: evaluationMetadata,
    evidence: evaluated,
  });

  const terminal = await transitionInFlightDecision(existing, {
    status: 'SELECTED',
    failureCode: null,
    selectedModelId,
    benchmarkModelId: benchmarkModelId ?? null,
    gatewayGenerationId: evaluated.gatewayGenerationId ?? null,
    // Jev's probability describes its own pick, not a cache-kept model.
    selectedProbability:
      evaluated.selectedProbability === undefined || keptForCache
        ? null
        : new Prisma.Decimal(evaluated.selectedProbability),
    typesafeConfidence:
      evaluated.typesafeConfidence === undefined
        ? null
        : new Prisma.Decimal(evaluated.typesafeConfidence),
    inputTokens:
      evaluated.inputTokens === undefined
        ? null
        : BigInt(evaluated.inputTokens),
    costUsd:
      evaluated.costUsd === undefined
        ? null
        : new Prisma.Decimal(evaluated.costUsd),
    billedCredits: null,
    completedAt: new Date(),
  });
  let completed = terminal.decision;
  if (!terminal.won && completed.status === 'FALLBACK') {
    completed = await attachMissingEvaluationEvidence(completed.id, evaluated);
  }
  const billedCredits = await settlePreparedRoutingEvaluation({
    userId,
    fundingOrganizationId: input.fundingOrganizationId,
    receiptId,
    decisionId: existing.id,
    decisionExternalId: existing.externalId,
    requestId: request.requestId,
    prepared,
  });
  return responseFromDecision({ ...completed, billedCredits });
}

export async function resolveAutoModelRouting(
  input: ResolveAutoModelRoutingInput,
): Promise<AutoModelRoutingResponseV1> {
  const inputDigest = routingInputDigest(
    input.request,
    input.routingScopeId,
    input.owner,
  );
  const key = `${input.userId}:${input.request.requestId}`;
  const current = inFlight.get(key);
  if (current) {
    if (current.digest !== inputDigest) {
      throw new ModelRoutingDigestConflictError();
    }
    return current.promise;
  }

  const promise = execute(input, inputDigest);
  inFlight.set(key, { digest: inputDigest, promise });
  try {
    return await promise;
  } finally {
    if (inFlight.get(key)?.promise === promise) inFlight.delete(key);
  }
}
