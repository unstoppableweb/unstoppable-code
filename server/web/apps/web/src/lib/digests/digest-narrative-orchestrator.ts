import { loggerFor } from '@/lib/logger';
import {
  GatewayConfigurationError,
  GatewayHttpError,
  GatewayRequestTimeoutError,
  GatewayTransportError,
} from '@/lib/ai-gateway/gateway';
import { LlmCompletionError, type LlmUsage } from '@/lib/ai-gateway/llm';
import { digestLlmMaxModels, digestLlmTotalTimeoutMs } from './config';
import {
  buildDigestNarrativePrompt,
  DigestNarrativeGenerationError,
  generateDeterministicDigestNarrative,
  generateDigestNarrative,
  type DigestNarrative,
  type DigestPrimaryModelOutcomes,
} from './digest-narrative';
import {
  buildCompletedWorkInventory,
  type CompletedWorkInventory,
} from './completed-work';
import {
  createDigestLlmClient,
  type DigestLlmClientSession,
} from './llm-client';
import {
  digestModelCircuitBreaker,
  type DigestModelCircuitBreaker,
} from './model-circuit-breaker';
import {
  digestModelFailureRootCause,
  isRetryableDigestModelFailure,
} from './model-failure';
import {
  planDigestNarrative,
  planDigestNarrativeForModel,
  type DigestNarrativePlan,
} from './narrative-plan';

export type DigestNarrativeAttemptOutcome =
  | 'succeeded'
  | 'timeout'
  | 'gateway_error'
  | 'content_error'
  | 'cancelled'
  | 'circuit_open'
  | 'deadline_skipped';

export interface DigestNarrativeAttempt {
  model: string;
  candidateIndex: number;
  elapsedMs: number;
  gatewayRequests: number;
  outcome: DigestNarrativeAttemptOutcome;
  usage: LlmUsage;
}

export interface DigestNarrativeBillingLeg {
  candidateIndex: number;
  modelVersion: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
}

export interface DigestNarrativeOutcome {
  narrative: DigestNarrative;
  attempts: readonly DigestNarrativeAttempt[];
  billingLegs: readonly DigestNarrativeBillingLeg[];
  fallbackReason: string | null;
  degradedReason: string | null;
}

export class DigestNarrativeCancelledError extends Error {
  override name = 'DigestNarrativeCancelledError';

  constructor(
    message: string,
    public readonly billingLegs: readonly DigestNarrativeBillingLeg[] = [],
  ) {
    super(message);
  }
}

interface OrchestratorDependencies {
  signal?: AbortSignal;
  digestExternalId?: string;
  rowAttempt?: number;
  attemptTimeoutMs?: number;
  totalTimeoutMs?: number;
  maxModels?: number;
  now?: () => number;
  breaker?: DigestModelCircuitBreaker;
  createClient?: (options: {
    signal: AbortSignal;
    timeoutMs: number;
    maxRequests: number;
  }) => DigestLlmClientSession;
  generate?: typeof generateDigestNarrative;
  plan?: DigestNarrativePlan;
  inventory?: CompletedWorkInventory;
}

const rootCause = digestModelFailureRootCause;

function usageFromError(error: unknown, gatewayRequests: number): LlmUsage {
  const usage =
    error instanceof DigestNarrativeGenerationError ||
    error instanceof LlmCompletionError
      ? error.usage
      : { inputTokens: 0, outputTokens: 0, gatewayRequests };
  return { ...usage, gatewayRequests };
}

function errorOutcome(
  error: unknown,
  timedOut: boolean,
): 'timeout' | 'gateway_error' | 'content_error' {
  if (timedOut || rootCause(error) instanceof GatewayRequestTimeoutError) {
    return 'timeout' as const;
  }
  const cause = rootCause(error);
  if (
    cause instanceof GatewayConfigurationError ||
    cause instanceof GatewayHttpError ||
    cause instanceof GatewayTransportError ||
    cause instanceof TypeError
  ) {
    return 'gateway_error' as const;
  }
  return 'content_error' as const;
}

function shouldOpenCircuit(error: unknown, timedOut: boolean): boolean {
  return timedOut || isRetryableDigestModelFailure(error);
}

type CandidateResult =
  | { succeeded: true; outcomes: DigestPrimaryModelOutcomes | undefined }
  | { succeeded: false; error: unknown; timedOut: boolean };

function recordCandidateCircuit(
  breaker: DigestModelCircuitBreaker,
  model: string,
  result: CandidateResult,
): void {
  const outcomes = result.succeeded
    ? result.outcomes
    : !result.timedOut && result.error instanceof DigestNarrativeGenerationError
      ? result.error.diagnostics?.primaryModelOutcomes
      : undefined;
  if (outcomes !== undefined) {
    if (outcomes.retryableFailures > 0) breaker.recordRetryableFailure(model);
    else if (result.succeeded && outcomes.successes > 0) {
      breaker.recordSuccess(model);
    } else breaker.recordNeutral(model);
    return;
  }
  if (result.succeeded) breaker.recordSuccess(model);
  else if (shouldOpenCircuit(result.error, result.timedOut)) {
    breaker.recordRetryableFailure(model);
  } else {
    breaker.recordNeutral(model);
  }
}

function isConfigurationFailure(error: unknown): boolean {
  const cause = rootCause(error);
  return (
    cause instanceof GatewayConfigurationError ||
    (cause instanceof GatewayHttpError &&
      cause.status < 500 &&
      cause.status !== 429)
  );
}

function billableLeg(
  model: string,
  candidateIndex: number,
  usage: LlmUsage,
): DigestNarrativeBillingLeg | null {
  if (
    usage.inputTokens === 0 &&
    usage.outputTokens === 0 &&
    usage.costUsd === undefined
  ) {
    return null;
  }
  return {
    candidateIndex,
    modelVersion: model,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    costUsd: usage.costUsd ?? null,
  };
}

function aggregateNarrative(
  narrative: DigestNarrative,
  legs: readonly DigestNarrativeBillingLeg[],
): DigestNarrative {
  if (legs.length === 0) return narrative;
  const completeCost = legs.every((leg) => leg.costUsd !== null);
  return {
    ...narrative,
    inputTokens: legs.reduce((total, leg) => total + leg.inputTokens, 0),
    outputTokens: legs.reduce((total, leg) => total + leg.outputTokens, 0),
    costUsd: completeCost
      ? legs.reduce((total, leg) => total + (leg.costUsd ?? 0), 0)
      : null,
  };
}

export async function generateDigestNarrativeWithFailover(
  input: Parameters<typeof generateDigestNarrative>[0],
  models: readonly string[],
  dependencies: OrchestratorDependencies = {},
): Promise<DigestNarrativeOutcome> {
  const now = dependencies.now ?? Date.now;
  const breaker = dependencies.breaker ?? digestModelCircuitBreaker;
  const totalTimeoutMs =
    dependencies.totalTimeoutMs ?? digestLlmTotalTimeoutMs();
  const maxModels = dependencies.maxModels ?? digestLlmMaxModels();
  const createClient = dependencies.createClient ?? createDigestLlmClient;
  const generate = dependencies.generate ?? generateDigestNarrative;
  const inventory =
    dependencies.inventory ??
    buildCompletedWorkInventory({
      mergedPullRequests: input.rollup.metrics.mergedPullRequests,
      coworkDeliveryEntries: input.rollup.metrics.coworkDeliveryEntries ?? [],
    });
  const prompt = buildDigestNarrativePrompt(input, inventory);
  const promptCharacters = prompt.system.length + prompt.user.length;
  const candidates = models;
  const firstCandidate = candidates[0];
  const basePlan =
    dependencies.plan ??
    (firstCandidate === undefined
      ? planDigestNarrative(inventory.totalCount, process.env, promptCharacters)
      : planDigestNarrativeForModel(
          inventory.totalCount,
          firstCandidate,
          process.env,
          promptCharacters,
        ));
  const startedAt = now();
  const attempts: DigestNarrativeAttempt[] = [];
  const billingLegs: DigestNarrativeBillingLeg[] = [];
  let attemptedModels = 0;
  let attemptedChunkedCandidate = false;
  let lastError: unknown = new Error('No digest model was available');
  let lastDiagnostics: DigestNarrative['diagnostics'];

  for (
    let candidateIndex = 0;
    candidateIndex < candidates.length;
    candidateIndex += 1
  ) {
    if (attemptedModels >= maxModels) break;
    const model = candidates[candidateIndex];
    if (model === undefined) continue;
    const remainingMs = totalTimeoutMs - (now() - startedAt);
    if (remainingMs <= 0) break;
    const candidatePlan =
      candidateIndex === 0 && model === basePlan.model
        ? basePlan
        : planDigestNarrativeForModel(
            inventory.totalCount,
            model,
            process.env,
            promptCharacters,
          );
    if (attemptedChunkedCandidate) break;
    if (attemptedModels > 0 && remainingMs < candidatePlan.requestTimeoutMs) {
      attempts.push({
        model,
        candidateIndex,
        elapsedMs: 0,
        gatewayRequests: 0,
        outcome: 'deadline_skipped',
        usage: { inputTokens: 0, outputTokens: 0, gatewayRequests: 0 },
      });
      loggerFor('digests/narrative').info(
        'digest narrative model skipped because too little budget remains',
        {
          digestExternalId: dependencies.digestExternalId,
          rowAttempt: dependencies.rowAttempt,
          model,
          candidateIndex,
          remainingBudgetMs: remainingMs,
          requestTimeoutMs: candidatePlan.requestTimeoutMs,
          outcome: 'deadline_skipped',
        },
      );
      continue;
    }
    if (!breaker.tryAcquire(model)) {
      attempts.push({
        model,
        candidateIndex,
        elapsedMs: 0,
        gatewayRequests: 0,
        outcome: 'circuit_open',
        usage: { inputTokens: 0, outputTokens: 0, gatewayRequests: 0 },
      });
      loggerFor('digests/narrative').info(
        'digest narrative model skipped because circuit is open',
        {
          digestExternalId: dependencies.digestExternalId,
          rowAttempt: dependencies.rowAttempt,
          model,
          candidateIndex,
          elapsedMs: 0,
          remainingBudgetMs: Math.max(0, totalTimeoutMs - (now() - startedAt)),
          gatewayRequests: 0,
          outcome: 'circuit_open',
          inputTokens: 0,
          outputTokens: 0,
          knownCostUsd: null,
          completedItemCount: inventory.totalCount,
          chunkCount: candidatePlan.chunkCount,
          failedChunks: 0,
          reduceRounds: candidatePlan.reduceRounds,
          costReportingCalls: 0,
        },
      );
      continue;
    }
    attemptedModels += 1;
    attemptedChunkedCandidate = candidatePlan.chunked;
    const candidateStartedAt = now();
    const candidateController = new AbortController();
    let timedOut = false;
    const cancel = (): void =>
      candidateController.abort(dependencies.signal?.reason);
    if (dependencies.signal?.aborted) {
      throw new DigestNarrativeCancelledError(
        'Digest narrative cancelled',
        billingLegs,
      );
    }
    dependencies.signal?.addEventListener('abort', cancel, { once: true });
    const candidateBudgetMs = Math.min(
      dependencies.attemptTimeoutMs ?? candidatePlan.candidateTimeoutMs,
      remainingMs,
    );
    const timer = setTimeout(() => {
      timedOut = true;
      candidateController.abort();
    }, candidateBudgetMs);
    const session = createClient({
      signal: candidateController.signal,
      timeoutMs: candidatePlan.requestTimeoutMs,
      maxRequests: candidatePlan.maxGatewayRequests,
    });
    try {
      const narrative = await generate(input, {
        llm: session.llm,
        model,
        plan: candidatePlan,
        inventory,
        fallbackModels: candidates.slice(candidateIndex + 1),
        breaker,
      });
      const usage: LlmUsage = {
        inputTokens: narrative.inputTokens,
        outputTokens: narrative.outputTokens,
        gatewayRequests: session.budget.usedRequests,
        ...(narrative.costUsd === null ? {} : { costUsd: narrative.costUsd }),
      };
      if (dependencies.signal?.aborted) {
        const leg = billableLeg(model, candidateIndex, usage);
        if (leg !== null) billingLegs.push(leg);
        attempts.push({
          model,
          candidateIndex,
          elapsedMs: now() - candidateStartedAt,
          gatewayRequests: session.budget.usedRequests,
          outcome: 'cancelled',
          usage,
        });
        throw new DigestNarrativeCancelledError(
          'Digest narrative cancelled',
          billingLegs,
        );
      }
      if (timedOut) {
        throw new DigestNarrativeGenerationError(
          new GatewayRequestTimeoutError(
            `Digest narrative candidate timed out after ${candidateBudgetMs}ms`,
          ),
          usage,
          narrative.diagnostics,
        );
      }
      const leg = billableLeg(narrative.model ?? model, candidateIndex, usage);
      if (leg !== null) billingLegs.push(leg);
      const attempt: DigestNarrativeAttempt = {
        model,
        candidateIndex,
        elapsedMs: now() - candidateStartedAt,
        gatewayRequests: session.budget.usedRequests,
        outcome: 'succeeded',
        usage,
      };
      attempts.push(attempt);
      recordCandidateCircuit(breaker, model, {
        succeeded: true,
        outcomes: narrative.diagnostics?.primaryModelOutcomes,
      });
      loggerFor('digests/narrative').info('digest narrative model completed', {
        digestExternalId: dependencies.digestExternalId,
        rowAttempt: dependencies.rowAttempt,
        model,
        candidateIndex,
        elapsedMs: attempt.elapsedMs,
        remainingBudgetMs: Math.max(0, totalTimeoutMs - (now() - startedAt)),
        gatewayRequests: attempt.gatewayRequests,
        outcome: attempt.outcome,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        knownCostUsd: usage.costUsd ?? null,
        fallbackUsed: false,
        recordedModel: narrative.model,
        completedItemCount: inventory.totalCount,
        chunkCount: narrative.diagnostics?.chunkCount ?? 0,
        failedChunks: narrative.diagnostics?.failedChunks ?? 0,
        reduceRounds: narrative.diagnostics?.reduceRounds ?? 0,
        costReportingCalls:
          narrative.diagnostics?.costReportingCalls ??
          (narrative.costUsd === null ? 0 : 1),
      });
      return {
        narrative: aggregateNarrative(narrative, billingLegs),
        attempts,
        billingLegs,
        fallbackReason: null,
        degradedReason: narrative.degradedReason ?? null,
      };
    } catch (error) {
      if (error instanceof DigestNarrativeCancelledError) throw error;
      if (dependencies.signal?.aborted) {
        const usage = usageFromError(error, session.budget.usedRequests);
        const leg = billableLeg(model, candidateIndex, usage);
        if (leg !== null) billingLegs.push(leg);
        attempts.push({
          model,
          candidateIndex,
          elapsedMs: now() - candidateStartedAt,
          gatewayRequests: session.budget.usedRequests,
          outcome: 'cancelled',
          usage,
        });
        throw new DigestNarrativeCancelledError(
          'Digest narrative cancelled',
          billingLegs,
        );
      }
      lastError = rootCause(error);
      lastDiagnostics =
        error instanceof DigestNarrativeGenerationError
          ? error.diagnostics
          : undefined;
      const usage = usageFromError(error, session.budget.usedRequests);
      const leg = billableLeg(model, candidateIndex, usage);
      if (leg !== null) billingLegs.push(leg);
      const outcome = errorOutcome(error, timedOut);
      attempts.push({
        model,
        candidateIndex,
        elapsedMs: now() - candidateStartedAt,
        gatewayRequests: session.budget.usedRequests,
        outcome,
        usage,
      });
      recordCandidateCircuit(breaker, model, {
        succeeded: false,
        error,
        timedOut,
      });
      loggerFor('digests/narrative').warn('digest narrative model failed', {
        digestExternalId: dependencies.digestExternalId,
        rowAttempt: dependencies.rowAttempt,
        model,
        candidateIndex,
        outcome,
        elapsedMs: now() - candidateStartedAt,
        remainingBudgetMs: Math.max(0, totalTimeoutMs - (now() - startedAt)),
        gatewayRequests: session.budget.usedRequests,
        errorName: lastError instanceof Error ? lastError.name : 'UnknownError',
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        knownCostUsd: usage.costUsd ?? null,
        fallbackUsed: false,
        completedItemCount: inventory.totalCount,
        chunkCount: lastDiagnostics?.chunkCount ?? candidatePlan.chunkCount,
        failedChunks: lastDiagnostics?.failedChunks ?? 0,
        reduceRounds:
          lastDiagnostics?.reduceRounds ?? candidatePlan.reduceRounds,
        costReportingCalls:
          lastDiagnostics?.costReportingCalls ??
          (usage.costUsd === undefined ? 0 : 1),
      });
      if (isConfigurationFailure(error)) break;
    } finally {
      clearTimeout(timer);
      dependencies.signal?.removeEventListener('abort', cancel);
    }
  }

  const errorName =
    lastError instanceof Error ? lastError.name : 'UnknownError';
  const fallbackReason = `narrative generation exhausted ${attemptedModels} model candidates within the ${totalTimeoutMs}ms budget; deterministic narrative delivered: ${errorName}`;
  const fallback = aggregateNarrative(
    generateDeterministicDigestNarrative(input, { enumerateAll: false }),
    billingLegs,
  );
  loggerFor('digests/narrative').error(
    'digest narrative generation exhausted; using deterministic fallback',
    {
      digestExternalId: dependencies.digestExternalId,
      rowAttempt: dependencies.rowAttempt,
      attemptedModels,
      elapsedMs: now() - startedAt,
      remainingBudgetMs: Math.max(0, totalTimeoutMs - (now() - startedAt)),
      gatewayRequests: attempts.reduce(
        (total, attempt) => total + attempt.gatewayRequests,
        0,
      ),
      inputTokens: billingLegs.reduce(
        (total, leg) => total + leg.inputTokens,
        0,
      ),
      outputTokens: billingLegs.reduce(
        (total, leg) => total + leg.outputTokens,
        0,
      ),
      knownCostUsd: billingLegs.some((leg) => leg.costUsd !== null)
        ? billingLegs.reduce((total, leg) => total + (leg.costUsd ?? 0), 0)
        : null,
      knownCostComplete:
        billingLegs.length > 0 &&
        billingLegs.every((leg) => leg.costUsd !== null),
      fallbackUsed: true,
      errorName,
      completedItemCount: inventory.totalCount,
      chunkCount: lastDiagnostics?.chunkCount ?? basePlan.chunkCount,
      failedChunks: lastDiagnostics?.failedChunks ?? 0,
      reduceRounds: lastDiagnostics?.reduceRounds ?? basePlan.reduceRounds,
      costReportingCalls:
        lastDiagnostics?.costReportingCalls ??
        attempts.filter((attempt) => attempt.usage.costUsd !== undefined)
          .length,
    },
  );
  return {
    narrative: fallback,
    attempts,
    billingLegs,
    fallbackReason,
    degradedReason: null,
  };
}
