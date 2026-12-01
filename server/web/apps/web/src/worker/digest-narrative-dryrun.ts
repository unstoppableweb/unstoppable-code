import type { DigestCadence } from '../../generated/client';
import {
  buildCompletedWorkInventory,
  validateCompletedCoverage,
  type CompletedTopic,
} from '@/lib/digests/completed-work';
import {
  CHUNK_MAP_PROMPT_MARKER,
  CHUNK_MERGE_PROMPT_MARKER,
  CHUNK_REDUCE_PROMPT_MARKER,
  DigestNarrativePipelineAbortError,
} from '@/lib/digests/digest-narrative-chunked';
import {
  buildDigestNarrativePrompt,
  generateDigestNarrative,
  type DigestNarrative,
  type DigestNarrativeInput,
} from '@/lib/digests/digest-narrative';
import type { DigestLlmJson } from '@/lib/digests/llm-client';
import {
  planDigestNarrativeForModel,
  type DigestNarrativePlan,
} from '@/lib/digests/narrative-plan';
import { LlmCompletionError, type LlmUsage } from '@/lib/memory/llm';

export interface DigestNarrativeDryRunOptions {
  organizationExternalId: string;
  cadence: DigestCadence;
  periodStart: Date;
  periodEnd: Date;
  maxCostUsd: number;
  syntheticItemCount?: number;
  syntheticTitleLength?: number;
}

export interface DigestNarrativeDryRunCall {
  stage: 'single' | 'map' | 'merge' | 'reduce';
  model: string;
  chunkIndex: number | null;
  outcome: 'succeeded' | 'failed';
  promptCharacters: number;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
  attempts: number | null;
  coverageValid: boolean | null;
  errorName: string | null;
}

export interface DigestNarrativeDryRunResult {
  model: string;
  itemCount: number;
  singleCallPromptCharacters: number;
  chunkCount: number;
  totalWallClockMs: number;
  costReportingCalls: number;
  totalCalls: number;
  calls: DigestNarrativeDryRunCall[];
  narrative: DigestNarrative;
}

export class DigestNarrativeDryRunCostLimitError extends DigestNarrativePipelineAbortError {
  override name = 'DigestNarrativeDryRunCostLimitError';
}

const VALUE_FLAGS = new Set([
  '--organization-external-id',
  '--confirm-organization-external-id',
  '--cadence',
  '--period-start',
  '--period-end',
  '--max-cost-usd',
  '--synthetic-item-count',
  '--synthetic-title-length',
]);

function valueFor(argv: string[], name: string): string {
  const index = argv.indexOf(name);
  const value = index < 0 ? undefined : argv[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`${name} is required`);
  return value;
}

function instant(value: string, name: string): Date {
  if (!/(?:Z|[+-]\d\d:\d\d)$/i.test(value)) {
    throw new Error(`${name} must include an explicit UTC offset`);
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) throw new Error(`${name} is invalid`);
  return parsed;
}

function optionalPositiveInteger(
  argv: string[],
  name: string,
): number | undefined {
  if (!argv.includes(name)) return undefined;
  const parsed = Number(valueFor(argv, name));
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > 100_000) {
    throw new Error(`${name} must be an integer between 1 and 100000`);
  }
  return parsed;
}

export function parseDigestNarrativeDryRunOptions(
  argv: string[],
): DigestNarrativeDryRunOptions {
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    if (flag === undefined || !VALUE_FLAGS.has(flag)) {
      throw new Error(`Unknown option: ${flag ?? '(missing)'}`);
    }
  }
  const organizationExternalId = valueFor(argv, '--organization-external-id');
  if (
    valueFor(argv, '--confirm-organization-external-id') !==
    organizationExternalId
  ) {
    throw new Error(
      '--confirm-organization-external-id must exactly match --organization-external-id',
    );
  }
  const cadence = valueFor(argv, '--cadence').toUpperCase();
  if (!['DAILY', 'WEEKLY', 'MONTHLY', 'ON_DEMAND'].includes(cadence)) {
    throw new Error('--cadence must be DAILY, WEEKLY, MONTHLY, or ON_DEMAND');
  }
  const periodStart = instant(
    valueFor(argv, '--period-start'),
    '--period-start',
  );
  const periodEnd = instant(valueFor(argv, '--period-end'), '--period-end');
  if (periodStart >= periodEnd) {
    throw new Error('--period-start must be earlier than --period-end');
  }
  const maxCostUsd = Number(valueFor(argv, '--max-cost-usd'));
  if (!Number.isFinite(maxCostUsd) || maxCostUsd <= 0) {
    throw new Error('--max-cost-usd must be a positive number');
  }
  const syntheticItemCount = optionalPositiveInteger(
    argv,
    '--synthetic-item-count',
  );
  const syntheticTitleLength = optionalPositiveInteger(
    argv,
    '--synthetic-title-length',
  );
  return {
    organizationExternalId,
    cadence: cadence as DigestCadence,
    periodStart,
    periodEnd,
    maxCostUsd,
    ...(syntheticItemCount === undefined ? {} : { syntheticItemCount }),
    ...(syntheticTitleLength === undefined ? {} : { syntheticTitleLength }),
  };
}

function stageOf(user: string): DigestNarrativeDryRunCall['stage'] {
  if (chunkIndexOf(user) !== null) return 'map';
  if (user.startsWith(CHUNK_MERGE_PROMPT_MARKER)) return 'merge';
  if (
    new RegExp(
      `^Create (?:an on-demand|a (?:daily|weekly|monthly)) work digest in (?:second-person singular|third-person team) voice from the ${CHUNK_REDUCE_PROMPT_MARKER}\\.`,
    ).test(user)
  ) {
    return 'reduce';
  }
  return 'single';
}

function chunkIndexOf(user: string): number | null {
  const match = new RegExp(
    `^Group completed work for (?:daily|weekly|monthly|on_demand) digest, ${CHUNK_MAP_PROMPT_MARKER} (\\d+) of \\d+\\.`,
  ).exec(user);
  return match?.[1] === undefined ? null : Number(match[1]) - 1;
}

function promptIndexes(user: string): number[] {
  return user.split('\n').flatMap((line) => {
    const match = /^(\d+)\. /.exec(line);
    return match === null ? [] : [Number(match[1])];
  });
}

export function planDigestNarrativeForAllowedModels(
  totalCount: number,
  promptCharacters: number,
  models: readonly string[],
  env: Record<string, string | undefined> = process.env,
): DigestNarrativePlan {
  const model = models[0];
  if (model === undefined) {
    throw new Error(
      'Dry run refused: organization policy allows no configured digest model',
    );
  }
  return planDigestNarrativeForModel(totalCount, model, env, promptCharacters);
}

export async function runDigestNarrativeDryRun(
  input: DigestNarrativeInput,
  dependencies: {
    llm: DigestLlmJson;
    maxCostUsd: number;
    models: readonly string[];
    plan?: DigestNarrativePlan;
    now?: () => number;
    abort?: () => void;
  },
): Promise<DigestNarrativeDryRunResult> {
  const now = dependencies.now ?? Date.now;
  const inventory = buildCompletedWorkInventory({
    mergedPullRequests: input.rollup.metrics.mergedPullRequests,
    coworkDeliveryEntries: input.rollup.metrics.coworkDeliveryEntries ?? [],
  });
  const singleCallPrompt = buildDigestNarrativePrompt(input, inventory);
  const singleCallPromptCharacters =
    singleCallPrompt.system.length + singleCallPrompt.user.length;
  const plan =
    dependencies.plan ??
    planDigestNarrativeForAllowedModels(
      inventory.totalCount,
      singleCallPromptCharacters,
      dependencies.models,
    );
  if (!dependencies.models.includes(plan.model)) {
    throw new Error(
      `Dry run refused: planned model ${plan.model} is not allowed by organization policy`,
    );
  }
  const calls: DigestNarrativeDryRunCall[] = [];
  let knownCostUsd = 0;
  let costLimitError: DigestNarrativeDryRunCostLimitError | null = null;
  const recordCost = (costUsd: number | undefined): void => {
    if (costUsd === undefined && costLimitError === null) {
      costLimitError = new DigestNarrativeDryRunCostLimitError(
        'Dry run stopped: gateway cost reporting was unavailable, so --max-cost-usd could not be enforced',
      );
      dependencies.abort?.();
    }
    if (costUsd !== undefined) knownCostUsd += costUsd;
    if (knownCostUsd > dependencies.maxCostUsd && costLimitError === null) {
      costLimitError = new DigestNarrativeDryRunCostLimitError(
        `Dry run stopped: reported cost $${knownCostUsd.toFixed(6)} exceeded --max-cost-usd ${dependencies.maxCostUsd}`,
      );
      dependencies.abort?.();
    }
    if (costLimitError !== null) throw costLimitError;
  };
  const measuredLlm: DigestLlmJson = {
    async complete<T>(request: {
      model: string;
      system: string;
      user: string;
      schema: object;
      maxTokens?: number;
      reasoningEffort?: 'low' | 'medium' | 'high';
    }) {
      if (costLimitError !== null) throw costLimitError;
      const startedAt = now();
      let result: {
        value: T;
        inputTokens: number;
        outputTokens: number;
        attempts: number;
        costUsd?: number;
      };
      try {
        result = await dependencies.llm.complete<T>(request);
      } catch (error) {
        const usage: LlmUsage =
          error instanceof LlmCompletionError
            ? error.usage
            : { inputTokens: 0, outputTokens: 0, gatewayRequests: 0 };
        calls.push({
          stage: stageOf(request.user),
          model: request.model,
          chunkIndex: chunkIndexOf(request.user),
          outcome: 'failed',
          promptCharacters: request.system.length + request.user.length,
          latencyMs: now() - startedAt,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          costUsd: usage.costUsd ?? null,
          // LlmCompletionError.gatewayRequests is a delta against a session
          // counter shared by concurrent calls, so it cannot be attributed to
          // this one call reliably.
          attempts: null,
          coverageValid: null,
          errorName: error instanceof Error ? error.name : 'UnknownError',
        });
        recordCost(usage.costUsd);
        throw error;
      }
      const indexes = promptIndexes(request.user);
      let coverageValid: boolean | null = null;
      if (indexes.length > 0) {
        const expected = new Set(indexes);
        const slice = inventory.items.filter((item) =>
          expected.has(item.index),
        );
        const value = result.value as { completedTopics?: CompletedTopic[] };
        coverageValid = Array.isArray(value.completedTopics)
          ? validateCompletedCoverage(
              { totalCount: slice.length, items: slice },
              value.completedTopics,
            ).valid
          : false;
      }
      calls.push({
        stage: stageOf(request.user),
        model: request.model,
        chunkIndex: chunkIndexOf(request.user),
        outcome: 'succeeded',
        promptCharacters: request.system.length + request.user.length,
        latencyMs: now() - startedAt,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        costUsd: result.costUsd ?? null,
        attempts: result.attempts,
        coverageValid,
        errorName: null,
      });
      recordCost(result.costUsd);
      return result;
    },
  };
  const startedAt = now();
  const narrative = await generateDigestNarrative(input, {
    llm: measuredLlm,
    model: plan.model,
    plan,
    inventory,
    fallbackModels: dependencies.models.slice(
      dependencies.models.indexOf(plan.model) + 1,
    ),
  });
  return {
    model: plan.model,
    itemCount: inventory.totalCount,
    singleCallPromptCharacters,
    chunkCount: plan.chunkCount,
    totalWallClockMs: now() - startedAt,
    costReportingCalls: calls.filter((call) => call.costUsd !== null).length,
    totalCalls: calls.length,
    calls,
    narrative,
  };
}
