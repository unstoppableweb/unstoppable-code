import type { CanopyOrgEnforcedSettings } from '@canopy/protocol';
import { MAX_EMAIL_BODY_SECTION_LENGTH } from '@canopy/email-events';
import { isModelBlockedByPolicy } from '@/lib/model-policy/model-policy-service';
import type { DigestRollup } from './digest-rollup';
import type { DigestCadence } from '../../../generated/client';
import { createDigestLlmClient, type DigestLlmJson } from './llm-client';
import type { DigestModelCircuitBreaker } from './model-circuit-breaker';
import {
  digestDefaultModel,
  digestModelLadder,
  digestModelProfile,
} from './config';
import {
  buildCompletedWorkInventory,
  completedCoverageFallback,
  renderCompletedInventoryPrompt,
  renderCompletedSection,
  validateCompletedCoverage,
  type CompletedWorkInventory,
  type CompletedTopic,
} from './completed-work';
import { renderHighImpactSection, selectHighImpactTopic } from './high-impact';
import {
  generateDeterministicDigestHeadline,
  selectDigestHeadline,
} from './digest-headline';
// Re-exported so existing importers (and tests) keep a single entry point,
// while `completed-work.ts` / `high-impact.ts` can import it without a cycle.
export { stripModelAuthoredLinks } from './model-text';
import { stripModelAuthoredLinks } from './model-text';
import { LlmCompletionError, type LlmUsage } from '@/lib/memory/llm';
import {
  planDigestNarrative,
  planDigestNarrativeForModel,
  type DigestNarrativePlan,
} from './narrative-plan';

export interface DigestNarrative {
  headline: string;
  executiveSummaryMarkdown: string;
  bodyMarkdown: string;
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
  degradedReason: string | null;
  diagnostics?: DigestNarrativeDiagnostics;
}

/** Outcomes of the candidate model's own calls within a chunked run. */
export interface DigestPrimaryModelOutcomes {
  successes: number;
  retryableFailures: number;
  neutral: number;
}

export interface DigestNarrativeDiagnostics {
  chunkCount: number;
  failedChunks: number;
  primaryModelOutcomes?: DigestPrimaryModelOutcomes;
  reduceRounds: number;
  costReportingCalls: number;
  totalCalls: number;
}

export class DigestNarrativeGenerationError extends Error {
  override name = 'DigestNarrativeGenerationError';

  constructor(
    public readonly cause: unknown,
    public readonly usage: LlmUsage,
    public readonly diagnostics?: DigestNarrativeDiagnostics,
    message?: string,
  ) {
    super(message ?? (cause instanceof Error ? cause.message : String(cause)));
  }
}

function combinedNarrativeUsage(current: LlmUsage, error: unknown): LlmUsage {
  const failed =
    error instanceof LlmCompletionError
      ? error.usage
      : { inputTokens: 0, outputTokens: 0, gatewayRequests: 0 };
  const currentCost = current.costUsd;
  const failedCost = failed.costUsd;
  const completeCost = currentCost !== undefined && failedCost !== undefined;
  return {
    inputTokens: current.inputTokens + failed.inputTokens,
    outputTokens: current.outputTokens + failed.outputTokens,
    gatewayRequests: current.gatewayRequests + failed.gatewayRequests,
    ...(completeCost ? { costUsd: currentCost + failedCost } : {}),
  };
}

export interface DigestNarrativeInput {
  subjectType: 'USER' | 'ORGANIZATION';
  cadence: DigestCadence;
  periodStart: Date;
  periodEnd: Date;
  /**
   * When the narrative is being generated, used only to detect an
   * in-progress period. See the period line in the prompt.
   */
  generatedAt?: Date;
  rollup: DigestRollup;
}

function digestNarrativePeriodIsInProgress(
  input: Pick<DigestNarrativeInput, 'generatedAt' | 'periodEnd'>,
): input is Pick<DigestNarrativeInput, 'periodEnd'> & { generatedAt: Date } {
  return input.generatedAt !== undefined && input.generatedAt < input.periodEnd;
}

export function digestNarrativePeriodLine(
  input: Pick<
    DigestNarrativeInput,
    'generatedAt' | 'periodStart' | 'periodEnd'
  >,
): string {
  const nominalPeriod = `UTC period: ${input.periodStart.toISOString()} to ${input.periodEnd.toISOString()} (end exclusive).`;
  return digestNarrativePeriodIsInProgress(input)
    ? `${nominalPeriod} This period is still in progress: the supplied facts cover only ${input.periodStart.toISOString()} through ${input.generatedAt.toISOString()}. Describe it as work so far, never as a complete period.`
    : nominalPeriod;
}

export function digestNarrativePeriodPhrase(
  input: Pick<DigestNarrativeInput, 'generatedAt' | 'periodEnd'>,
): 'so far in this period' | 'during this period' {
  return digestNarrativePeriodIsInProgress(input)
    ? 'so far in this period'
    : 'during this period';
}

export interface NarrativeSection {
  title: string;
  bodyMarkdown: string;
}

interface NarrativeResponse {
  headlineCandidates: string[];
  executiveSummaryMarkdown: string;
  sections: NarrativeSection[];
  completedTopics: CompletedTopic[];
}

export interface DigestModelSelectionConfig {
  defaultModel: string;
  ladder: readonly string[];
}

/**
 * Prefer the configured primary model. If policy blocks it, resolve the first
 * policy-allowed model from the configured fallback ladder.
 */
export function selectDigestNarrativeModel(
  settings: readonly CanopyOrgEnforcedSettings[],
  config: DigestModelSelectionConfig,
): string | null {
  return selectDigestNarrativeModels(settings, config)[0] ?? null;
}

/** Ordered policy-allowed candidates used for bounded runtime failover. */
export function selectDigestNarrativeModels(
  settings: readonly CanopyOrgEnforcedSettings[],
  config: DigestModelSelectionConfig,
): string[] {
  return [...new Set([config.defaultModel, ...config.ladder])].filter(
    (model) => !isModelBlockedByPolicy(model, settings),
  );
}

const RESPONSE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'headlineCandidates',
    'executiveSummaryMarkdown',
    'sections',
    'completedTopics',
  ],
  properties: {
    headlineCandidates: {
      type: 'array',
      minItems: 3,
      maxItems: 3,
      items: { type: 'string', minLength: 1 },
    },
    executiveSummaryMarkdown: { type: 'string' },
    sections: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'bodyMarkdown'],
        properties: {
          title: { type: 'string' },
          bodyMarkdown: { type: 'string' },
        },
      },
    },
    completedTopics: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'blurb', 'itemIndexes', 'keyItemIndexes'],
        properties: {
          title: { type: 'string' },
          blurb: { type: 'string' },
          itemIndexes: { type: 'array', items: { type: 'integer' } },
          keyItemIndexes: {
            type: 'array',
            minItems: 1,
            maxItems: 5,
            items: { type: 'integer' },
          },
        },
      },
    },
  },
};

/**
 * Project the rollup down to what the narrative is allowed to say.
 *
 * The generated `bodyMarkdown` is stored once and served to every viewer of the
 * digest, so anything the model is told becomes readable by the *least*
 * privileged reader: an org `MEMBER` below `OrganizationConfig.usageStatsMinRole`,
 * and — if the owner enables sharing — an anonymous visitor. Redacting the
 * structured `metrics` at read time (see `digest-read-service.ts`) does nothing
 * for prose, so the redaction has to happen here, before generation.
 *
 * For an ORGANIZATION digest that means the model never receives per-person
 * identities or any dollar figure. Those still reach privileged readers through
 * the gated `metrics` payload, which is where the cost tile and Team table are
 * rendered from — so nothing is lost for a viewer entitled to see it.
 *
 * A USER digest is single-subject, so identities need no redaction — but spend
 * still does, because the stored prose is served to anonymous share viewers
 * that the read layer withholds costs from. See `USER_NARRATIVE_FORBIDDEN_KEYS`.
 */
/**
 * Keys that must never reach the model for an organization digest, wherever
 * they appear in the rollup.
 *
 * A first attempt at this projection spread the rest of the rollup after
 * removing `contributors` and `turnTotals.totalCostUsd`, which missed two live
 * carriers of exactly the data it claimed to remove: `metrics.mergedPullRequests`
 * rows include `userExternalId`/`userName` (per-PR author), and
 * `metrics.pipelines` rows include `totalCostUsd`. `qualitative.worktrees`
 * additionally carries `branchName`, which routinely embeds the author's handle
 * (`qrtp/can-2443-...`).
 *
 * Scrubbing by key name rather than by shape means a future rollup field that
 * reuses one of these names is redacted automatically instead of silently
 * reopening the hole.
 */
const ORG_NARRATIVE_FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  'userExternalId',
  'userName',
  'userId',
  'email',
  'totalCostUsd',
  'costUsd',
  'branchName',
  'impactScore',
]);

/**
 * Cost keys are stripped from the USER prompt too, even though a user digest
 * has no cross-member disclosure to prevent.
 *
 * The narrative is generated once and stored, then returned as `bodyMarkdown`
 * on EVERY read path — including `loadSharedDigest`, which is anonymous and
 * passes `includeCosts: false`. So prose generated from `totalCostUsd` put the
 * owner's spend in front of share viewers that the structured metrics layer
 * had just withheld from them: two redaction layers in one response
 * contradicting each other.
 *
 * Work product (PR titles, plan and worktree summaries) is deliberately kept,
 * matching the organization rationale — a digest the owner chose to share is a
 * report of that work. Spend is the part that is gated, so spend is the part
 * that goes.
 */
const USER_NARRATIVE_FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  'totalCostUsd',
  'costUsd',
  'impactScore',
]);

function scrubKeys(value: unknown, forbidden: ReadonlySet<string>): unknown {
  if (Array.isArray(value))
    return value.map((item) => scrubKeys(item, forbidden));
  // `Date` (and anything else without enumerable own properties) must not go
  // through the record branch: `Object.entries(new Date())` is `[]`, so the
  // rebuild would collapse it to `{}`. The rollup carries real `Date`s —
  // `turnsByDay[].day` and merged-PR `openedAt`/`mergedAt` — and silently
  // replacing them with empty objects would strip all shipping chronology from
  // the prompt.
  if (value instanceof Date) return value.toISOString();
  if (typeof value !== 'object' || value === null) return value;
  const result: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value)) {
    if (forbidden.has(key)) continue;
    result[key] = scrubKeys(nested, forbidden);
  }
  return result;
}

export function narrativeFacts(input: {
  subjectType: 'USER' | 'ORGANIZATION';
  rollup: DigestRollup;
}): unknown {
  const { metrics, ...rest } = input.rollup;
  const { contributors, coworkDeliveryEntries, ...restMetrics } = metrics;
  // Detailed PR rows carry per-person attribution. Keep the exact aggregate
  // count in the prompt, but remove the bounded detail collection itself.
  Reflect.deleteProperty(restMetrics, 'mergedPullRequests');
  const projected = {
    ...rest,
    metrics: {
      ...restMetrics,
      coworkDeliveryEntryCount: coworkDeliveryEntries?.length ?? 0,
      ...(input.subjectType === 'ORGANIZATION'
        ? { contributorCount: contributors.length }
        : {}),
    },
  };
  if (input.subjectType === 'USER')
    return scrubKeys(projected, USER_NARRATIVE_FORBIDDEN_KEYS);
  // The work itself — PR titles, plan summaries, worktree summaries — is
  // deliberately kept: an organization digest is a shared report of team work
  // product, and membership is what grants access to it. What
  // `usageStatsMinRole` gates is specifically per-person attribution and spend,
  // so that is what the scrub removes.
  return scrubKeys(projected, ORG_NARRATIVE_FORBIDDEN_KEYS);
}

export function buildDigestNarrativePrompt(
  input: DigestNarrativeInput,
  inventory: CompletedWorkInventory = buildCompletedWorkInventory({
    mergedPullRequests: input.rollup.metrics.mergedPullRequests,
    coworkDeliveryEntries: input.rollup.metrics.coworkDeliveryEntries ?? [],
  }),
): { system: string; user: string } {
  const voice =
    input.subjectType === 'USER'
      ? 'second-person singular'
      : 'third-person team';
  const cadence =
    input.cadence === 'ON_DEMAND'
      ? 'an on-demand'
      : `a ${input.cadence.toLowerCase()}`;
  // An on-demand range may end today, so the supplied facts can cover only
  // part of the nominal period. Saying "to <periodEnd> (end exclusive)" alone
  // tells the model it is summarizing a full day it does not have data for,
  // and it writes prose accordingly. Name the real coverage instead.
  return {
    system:
      'You write concise executive work reports. Use only supplied facts. Never invent tickets, pull requests, outcomes, people, or numbers. Return JSON matching the schema.',
    user: [
      `Create ${cadence} work digest in ${voice} voice.`,
      digestNarrativePeriodLine(input),
      'Summary must be 2–4 sentences and valid restricted markdown.',
      'Return exactly three headlineCandidates alternatives, strongest substantive outcome first.',
      'Each headline candidate must be 4–12 words and no more than 72 characters, naming one or two concrete outcomes, capabilities, decisions, or coherent work themes.',
      'Use vocabulary traceable to supplied pull requests, Work Entries, plans, worktree summaries, or pipelines.',
      'Do not include dates, months, years, date ranges, cadence, digest, report, sender/product name, organization name, productivity adjectives, or counts-only summaries.',
      'Bad headlines: "A productive week across three projects"; "On-demand report for Aug 14-20"; "Steady progress and improvements".',
      'Good headlines: "Authentication hardening and faster desktop releases"; "Plugin discovery lands across desktop and web".',
      // "Completed"/"In progress" rather than "Shipped"/"In flight": the same
      // reason the settings copy avoids "shipped". A digest goes to whoever is
      // working in the organization, and those two are engineering idiom. Kept
      // in step with the deterministic narrative's headings below, or the two
      // generation paths would produce differently-shaped reports.
      'Sections, in this order: Highlights, In progress, Automation, By the numbers. Do not return Completed prose in sections.',
      'Assign every completed item to exactly one completedTopics topic. Never omit, duplicate, or invent an item index.',
      "Use 3–8 topical headings when the inventory size supports it. Each topic must have 1–5 keyItemIndexes, all drawn from that topic's full itemIndexes assignment.",
      'Choose representative key items only; unkeyed assigned items will be counted by the renderer.',
      'Coverage must be even across the whole period. Items are oldest-first; do not over-weight the final days.',
      'Summary and Highlights must draw on the full completed list and span the period, not only the newest items.',
      'Cite items only by the listed ref. Never invent a ref or URL. Work Entries have no ref; refer to them by title.',
      // Defense in depth alongside the fact scrub. Omitting spend from the
      // facts is the real control, but this body is stored once and served to
      // anonymous share viewers, so it is worth also saying so outright rather
      // than relying on the model never inferring a figure from token counts.
      'Never state any cost, spend, or dollar figure.',
      ...(input.subjectType === 'ORGANIZATION'
        ? [
            // Aggregate only: this body is served to members below the org's
            // usage-stats threshold and to anonymous share viewers.
            'Add Team after Automation. Report team size only — never name individuals.',
          ]
        : []),
      'Prefer 3–6 evidence-based bullets in Highlights. Omit unsupported claims, not whole required sections.',
      renderCompletedInventoryPrompt(inventory),
      `Facts:\n${JSON.stringify(narrativeFacts(input))}`,
    ].join('\n'),
  };
}

export function composeDigestNarrativeBody(
  input: DigestNarrativeInput,
  inventory: CompletedWorkInventory,
  value: {
    headlineCandidates: readonly string[];
    executiveSummaryMarkdown: string;
    sections: readonly NarrativeSection[];
    completedTopics: readonly CompletedTopic[];
  },
  options: {
    model: string;
    inputTokens: number;
    outputTokens: number;
    costUsd: number | null;
    coverageFallback?: boolean;
    headline?: string;
    degradedReason?: string | null;
    diagnostics?: DigestNarrativeDiagnostics;
  },
): DigestNarrative {
  const coverageFallback = options.coverageFallback ?? false;
  const topics = coverageFallback
    ? completedCoverageFallback(inventory)
    : value.completedTopics;
  const headline = (
    options.headline ??
    selectDigestHeadline({
      candidates: value.headlineCandidates,
      rollup: input.rollup,
      inventory,
      topics: coverageFallback ? [] : topics,
    }).headline
  ).slice(0, 512);
  const completedMarkdown = renderCompletedSection(inventory, topics);
  const highImpact = coverageFallback
    ? null
    : selectHighImpactTopic(inventory, topics);
  const highlights = value.sections.find(
    (section) => section.title.trim().toLowerCase() === 'highlights',
  );
  const remainingSections = value.sections.filter((section) => {
    const title = section.title.trim().toLowerCase();
    return (
      title !== 'highlights' &&
      title !== 'completed' &&
      title !== 'completed work'
    );
  });
  const executiveSummaryMarkdown = stripModelAuthoredLinks(
    value.executiveSummaryMarkdown.trim(),
  );
  const bodyMarkdown = [
    `# ${headline}`,
    `## Summary\n\n${executiveSummaryMarkdown}`,
    ...(highImpact ? [renderHighImpactSection(highImpact)] : []),
    ...(highlights
      ? [
          `## ${stripModelAuthoredLinks(highlights.title.trim())}\n\n${stripModelAuthoredLinks(highlights.bodyMarkdown.trim())}`,
        ]
      : []),
    `## Completed Work\n\n${completedMarkdown}`,
    ...remainingSections.map(
      (section) =>
        `## ${stripModelAuthoredLinks(section.title.trim())}\n\n${stripModelAuthoredLinks(section.bodyMarkdown.trim())}`,
    ),
  ].join('\n\n');
  return {
    headline,
    executiveSummaryMarkdown: executiveSummaryMarkdown.slice(
      0,
      MAX_EMAIL_BODY_SECTION_LENGTH,
    ),
    bodyMarkdown,
    model: options.model,
    inputTokens: options.inputTokens,
    outputTokens: options.outputTokens,
    costUsd: options.costUsd,
    degradedReason: options.degradedReason ?? null,
    ...(options.diagnostics === undefined
      ? {}
      : { diagnostics: options.diagnostics }),
  };
}

export async function generateDigestNarrative(
  input: DigestNarrativeInput,
  dependencies: {
    llm?: DigestLlmJson;
    model?: string;
    plan?: DigestNarrativePlan;
    inventory?: CompletedWorkInventory;
    /** Policy-allowed models after `model`, for chunk and reduce retries. */
    fallbackModels?: readonly string[];
    /** Gates and records chunk and reduce retries on fallback models. */
    breaker?: DigestModelCircuitBreaker;
  } = {},
): Promise<DigestNarrative> {
  const inventory =
    dependencies.inventory ??
    buildCompletedWorkInventory({
      mergedPullRequests: input.rollup.metrics.mergedPullRequests,
      coworkDeliveryEntries: input.rollup.metrics.coworkDeliveryEntries ?? [],
    });
  const prompt = buildDigestNarrativePrompt(input, inventory);
  const promptCharacters = prompt.system.length + prompt.user.length;
  const plan =
    dependencies.plan ??
    (dependencies.model === undefined
      ? planDigestNarrative(inventory.totalCount, process.env, promptCharacters)
      : planDigestNarrativeForModel(
          inventory.totalCount,
          dependencies.model,
          process.env,
          promptCharacters,
        ));
  const model = dependencies.model ?? plan.model;
  if (plan.chunked) {
    const { generateChunkedDigestNarrative } =
      await import('./digest-narrative-chunked');
    const llm =
      dependencies.llm ??
      createDigestLlmClient({
        timeoutMs: plan.requestTimeoutMs,
        maxRequests: plan.maxGatewayRequests,
      }).llm;
    return (
      await generateChunkedDigestNarrative(input, {
        llm,
        model,
        plan,
        inventory,
        ...(dependencies.fallbackModels === undefined
          ? {}
          : { fallbackModels: dependencies.fallbackModels }),
        ...(dependencies.breaker === undefined
          ? {}
          : { breaker: dependencies.breaker }),
      })
    ).narrative;
  }
  const llm = dependencies.llm ?? createDigestLlmClient().llm;
  const request = async (user: string) =>
    llm.complete<NarrativeResponse>({
      model,
      system: prompt.system,
      user,
      schema: RESPONSE_SCHEMA,
      maxTokens: Math.min(16_000, 4_000 + inventory.totalCount * 40),
      reasoningEffort: digestModelProfile(model).reasoningEffort,
    });
  const result = await request(prompt.user);
  let value = result.value;
  const headlineCandidates = [...value.headlineCandidates];
  let inputTokens = result.inputTokens;
  let outputTokens = result.outputTokens;
  let gatewayRequests = result.attempts;
  // Cost accumulates alongside the tokens, but degrades to null rather than a
  // partial sum: `complete()` omits `costUsd` when any gateway attempt did not
  // report one, and billing consumers must not read an under-count as the true
  // spend for this narrative.
  let costUsd: number | null = result.costUsd ?? null;
  let coverage = validateCompletedCoverage(inventory, value.completedTopics);
  let coverageFallback = false;
  if (!coverage.valid) {
    let repair: Awaited<ReturnType<typeof request>>;
    try {
      repair = await request(
        `${prompt.user}\n\nYour previous completedTopics assignment was invalid: ${coverage.errors.join('; ')}. Return a fully corrected response with every index assigned exactly once and every key index inside its own topic.`,
      );
    } catch (error) {
      throw new DigestNarrativeGenerationError(
        error instanceof LlmCompletionError ? error.cause : error,
        combinedNarrativeUsage(
          {
            inputTokens,
            outputTokens,
            gatewayRequests,
            ...(costUsd === null ? {} : { costUsd }),
          },
          error,
        ),
      );
    }
    inputTokens += repair.inputTokens;
    outputTokens += repair.outputTokens;
    gatewayRequests += repair.attempts;
    costUsd =
      costUsd === null || repair.costUsd === undefined
        ? null
        : costUsd + repair.costUsd;
    // Adopt only what the repair was asked to fix. A retry that corrects the
    // grouping but returns an empty headline/summary/sections would otherwise
    // replace a first response that was fine apart from its grouping, and then
    // throw 'Digest narrative was empty' below — discarding a usable (already
    // paid for) narrative that `completedCoverageFallback` exists to salvage.
    const repaired = repair.value;
    headlineCandidates.push(...repaired.headlineCandidates);
    value = {
      ...value,
      completedTopics: repaired.completedTopics,
      ...(repaired.executiveSummaryMarkdown.trim()
        ? { executiveSummaryMarkdown: repaired.executiveSummaryMarkdown }
        : {}),
      ...(repaired.sections.length > 0 ? { sections: repaired.sections } : {}),
    };
    coverage = validateCompletedCoverage(inventory, value.completedTopics);
    coverageFallback = !coverage.valid;
  }
  if (!value.executiveSummaryMarkdown.trim() || value.sections.length === 0) {
    throw new DigestNarrativeGenerationError(
      new Error('Digest narrative was empty'),
      {
        inputTokens,
        outputTokens,
        gatewayRequests,
        ...(costUsd === null ? {} : { costUsd }),
      },
    );
  }
  return composeDigestNarrativeBody(
    input,
    inventory,
    { ...value, headlineCandidates },
    {
      model,
      inputTokens,
      outputTokens,
      costUsd,
      coverageFallback,
    },
  );
}

function numberLine(label: string, value: number): string {
  return `- ${label}: ${value.toLocaleString('en-US')}`;
}

/** Honest metrics-only fallback used when policy permits no configured model. */
export function generateDeterministicDigestNarrative(
  input: DigestNarrativeInput,
  options: { enumerateAll?: boolean } = {},
): DigestNarrative {
  const metrics = input.rollup.metrics;
  const subject = input.subjectType === 'USER' ? 'You' : 'The team';
  const inventory = buildCompletedWorkInventory({
    mergedPullRequests: metrics.mergedPullRequests,
    coworkDeliveryEntries: metrics.coworkDeliveryEntries ?? [],
  });
  const selected = generateDeterministicDigestHeadline(input.rollup, inventory);
  // Only the metrics fallback is app-authored boilerplate that reads better
  // with a subject prefix. Factual titles render verbatim — inferring the
  // source from a `Completed ` prefix rewrote real completed work such as
  // "Completed API migration" into "You completed API migration".
  const headline =
    selected.source === 'metrics'
      ? `${subject} ${selected.headline.charAt(0).toLocaleLowerCase('en-US')}${selected.headline.slice(1)}`
      : selected.headline;
  // The same in-progress honesty the model prompt gets. This path is not a
  // rare corner: it runs whenever an enforcing org model policy blocks every
  // candidate (`models.length === 0`) and whenever the narrative failover
  // budget is exhausted. Without this, a 09:00Z partial digest still shipped
  // prose asserting a complete period.
  const periodPhrase = digestNarrativePeriodPhrase(input);
  const executiveSummaryMarkdown = `${subject} worked across **${metrics.worktreeCount.toLocaleString('en-US')} worktrees** and completed **${metrics.mergedPullRequestCount.toLocaleString('en-US')} merged pull requests** ${periodPhrase}.`;
  const sections = [
    `## Highlights\n\n${numberLine('Worktrees', metrics.worktreeCount)}\n${numberLine('Plans', metrics.planCount)}\n${numberLine('Pull requests opened', metrics.openedPullRequestCount)}`,
    `## Completed Work\n\n${renderCompletedSection(
      inventory,
      completedCoverageFallback(inventory, {
        // Policy-blocked generation has no failed model response and preserves
        // the complete historical behavior. A terminal LLM failure explicitly
        // opts out so a huge inventory cannot become a huge stored body.
        maxKeyItems: options.enumerateAll === false ? undefined : null,
      }),
    )}`,
    `## In progress\n\n${numberLine('Plans tracked', metrics.planCount)}`,
    `## Automation\n\n${numberLine('Workflows used', metrics.pipelines.length)}`,
    ...(input.subjectType === 'ORGANIZATION'
      ? [
          `## Team\n\n${numberLine('Contributors', metrics.contributors.length)}`,
        ]
      : []),
    // Cost is omitted for BOTH subject types. This body is stored once and
    // served to every viewer, including members below the org's
    // `usageStatsMinRole` and anonymous share visitors; spend reaches entitled
    // readers through the gated `metrics` payload instead.
    //
    // The USER branch used to keep it, on the reasoning that a user digest's
    // only cost is the reader's own. That reasoning ignores sharing: this
    // string becomes `encryptedBody`, and `loadSharedDigest` returns it as
    // `bodyMarkdown` to anonymous viewers while passing `includeCosts: false`
    // — so the prose contradicted the structured redaction in the same
    // response.
    //
    // This path is not a rare fallback: `generateDigest` selects it whenever
    // org model policy blocks every configured model, so leaving it in place
    // made the redaction depend on which policy an org happens to have. The
    // matching scrub for the LLM path is `USER_NARRATIVE_FORBIDDEN_KEYS`;
    // both producers of `bodyMarkdown` have to agree or neither guarantee
    // holds.
    `## By the numbers\n\n${numberLine('Turns', metrics.turnTotals.turnCount)}\n${numberLine('Input tokens', metrics.turnTotals.inputTokens)}\n${numberLine('Output tokens', metrics.turnTotals.outputTokens)}`,
  ];
  return {
    headline: headline.slice(0, 512),
    executiveSummaryMarkdown,
    bodyMarkdown: [
      `# ${headline}`,
      `## Summary\n\n${executiveSummaryMarkdown}`,
      ...sections,
    ].join('\n\n'),
    model: null,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    degradedReason: null,
  };
}

export function configuredDigestModelSelection(): DigestModelSelectionConfig {
  return {
    defaultModel: digestDefaultModel(),
    ladder: digestModelLadder(),
  };
}
