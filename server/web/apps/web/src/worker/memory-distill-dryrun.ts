// Read-only dry-run logic for the org-memory triage + distill stages.
//
// This module contains the pure, unit-testable half of the operator dry-run
// harness (`apps/web/scripts/memory-distill-dryrun.ts`): the CLI option parser
// and `dryRunDistillEpisode`, which runs triage → chunk → distill → candidate
// filtering over an assembled episode and reports exactly what live ingestion
// WOULD extract — without the judge stage and without any store mutation.
import {
  MEMORY_CONSTANTS,
  chunkEpisodeDetailed,
  normalizedContentHash,
  DISTILL_RESPONSE_SCHEMA,
  DISTILL_SYSTEM_PROMPT,
  buildDistillUserPrompt,
  TRIAGE_RESPONSE_SCHEMA,
  TRIAGE_SYSTEM_PROMPT,
  buildTriageUserPrompt,
  type DistillResponse,
  type DistilledFactResponse,
  type Episode,
  type EpisodeChunk,
  type EvidenceType,
  type FactRow,
  type LlmJson,
  type MemoryConfigSnapshot,
  type Redactor,
  type TriageResponse,
} from '@canopy/memory-engine';

// ---------------------------------------------------------------------------
// CLI options
// ---------------------------------------------------------------------------

export const DEFAULT_MEMORY_DISTILL_DRYRUN_OUT_DIR = 'apps/web/scripts/out';
const MAX_EPISODES_LIMIT = 100;

export interface MemoryDistillDryRunOptions {
  organizationExternalId: string;
  userExternalIds: string[];
  since?: Date;
  before?: Date;
  maxEpisodes: number;
  maxCostUsd: number;
  outDir: string;
  unsafeRaw: boolean;
}

const VALUE_FLAGS = new Set([
  '--organization-external-id',
  '--confirm-organization-external-id',
  '--user-external-id',
  '--since',
  '--before',
  '--max-episodes',
  '--max-cost-usd',
  '--out',
]);

const BOOLEAN_FLAGS = new Set(['--unsafe-raw']);

function validFlagList(): string {
  return [...VALUE_FLAGS, ...BOOLEAN_FLAGS].join(', ');
}

function valueFor(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  if (index < 0) return undefined;
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) {
    throw new Error(`${name} requires a value`);
  }
  return value;
}

function allValuesFor(argv: string[], name: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] !== name) continue;
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) {
      throw new Error(`${name} requires a value`);
    }
    values.push(value);
  }
  return Array.from(new Set(values));
}

function requiredValue(argv: string[], name: string): string {
  const value = valueFor(argv, name);
  if (value === undefined) {
    throw new Error(`${name} is required`);
  }
  return value;
}

function integerInRange(
  value: string,
  name: string,
  minimum: number,
  maximum: number,
): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(
      `${name} must be an integer between ${minimum} and ${maximum}`,
    );
  }
  return parsed;
}

function positiveNumber(value: string, name: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive number`);
  }
  return parsed;
}

function parseInstant(
  value: string | undefined,
  name: string,
): Date | undefined {
  if (value === undefined) return undefined;
  if (!/(?:Z|[+-]\d\d:\d\d)$/i.test(value)) {
    throw new Error(`${name} must include an explicit UTC offset`);
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`${name} must be a valid ISO-8601 timestamp`);
  }
  return parsed;
}

function validateFlags(argv: string[]): void {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg?.startsWith('--')) continue;
    if (BOOLEAN_FLAGS.has(arg)) continue;
    if (!VALUE_FLAGS.has(arg)) {
      throw new Error(
        `Unknown option: ${arg}. Valid flags: ${validFlagList()}`,
      );
    }
    index += 1;
  }
}

export function parseMemoryDistillDryRunOptions(
  argv: string[],
): MemoryDistillDryRunOptions {
  validateFlags(argv);
  const organizationExternalId = requiredValue(
    argv,
    '--organization-external-id',
  );
  // Copied safety gate from the backfill CLI: the operator must type the org
  // id twice so a pasted-in wrong id cannot silently target another org.
  const confirmation = requiredValue(
    argv,
    '--confirm-organization-external-id',
  );
  if (confirmation !== organizationExternalId) {
    throw new Error(
      '--confirm-organization-external-id must exactly match --organization-external-id',
    );
  }
  const since = parseInstant(valueFor(argv, '--since'), '--since');
  const before = parseInstant(valueFor(argv, '--before'), '--before');
  if (since && before && since >= before) {
    throw new Error('--since must be earlier than --before');
  }
  return {
    organizationExternalId,
    userExternalIds: allValuesFor(argv, '--user-external-id'),
    ...(since ? { since } : {}),
    ...(before ? { before } : {}),
    maxEpisodes: integerInRange(
      requiredValue(argv, '--max-episodes'),
      '--max-episodes',
      1,
      MAX_EPISODES_LIMIT,
    ),
    maxCostUsd: positiveNumber(
      requiredValue(argv, '--max-cost-usd'),
      '--max-cost-usd',
    ),
    outDir: valueFor(argv, '--out') ?? DEFAULT_MEMORY_DISTILL_DRYRUN_OUT_DIR,
    unsafeRaw: argv.includes('--unsafe-raw'),
  };
}

// ---------------------------------------------------------------------------
// Cost budget
// ---------------------------------------------------------------------------

// Prices mirror `estimatedBackfillCost` in src/worker/memory-worker.ts
// (checked 2025-06-17 for the default Gemini 2.5 Flash models). Like the
// worker, this is an estimate: usage is aggregated by token direction, not by
// triage/distill model.
const DRYRUN_INPUT_USD_PER_MILLION = 0.3;
const DRYRUN_OUTPUT_USD_PER_MILLION = 2.5;
// GatewayLlmJson reports the gateway's `usage.prompt_tokens` /
// `usage.completion_tokens` and falls back to 0 when the gateway omits usage.
// For those zero-usage calls the budget estimates tokens from character
// counts at this ratio — once per billable attempt (see chargeDryRunBudget) —
// and the run output labels how many calls needed it.
const ESTIMATED_CHARS_PER_TOKEN = 4;

export interface DryRunUsageTotals {
  inputTokens: number;
  outputTokens: number;
  llmCalls: number;
  // Billable gateway requests behind the llmCalls: GatewayLlmJson.complete
  // may issue a JSON-repair retry, so llmAttempts >= llmCalls. Token totals
  // already include every attempt (complete() reports cumulative usage).
  llmAttempts: number;
  // Calls where the gateway returned no usage and tokens were estimated from
  // character counts (ESTIMATED_CHARS_PER_TOKEN).
  charEstimatedCalls: number;
}

export interface DryRunBudget {
  readonly maxCostUsd: number;
  readonly totals: DryRunUsageTotals;
}

export function createDryRunBudget(maxCostUsd: number): DryRunBudget {
  return {
    maxCostUsd,
    totals: {
      inputTokens: 0,
      outputTokens: 0,
      llmCalls: 0,
      llmAttempts: 0,
      charEstimatedCalls: 0,
    },
  };
}

export function estimatedDryRunCostUsd(totals: {
  inputTokens: number;
  outputTokens: number;
}): number {
  return (
    (totals.inputTokens * DRYRUN_INPUT_USD_PER_MILLION +
      totals.outputTokens * DRYRUN_OUTPUT_USD_PER_MILLION) /
    1_000_000
  );
}

export class DryRunCostExceededError extends Error {
  // Partial summary for the episode that was being processed when the budget
  // ran out. Its triage/candidate events were already emitted, so the caller
  // must include this summary (marked aborted) in the artifact to keep
  // aggregates consistent with the emitted events.
  partialSummary: DryRunEpisodeSummary | null = null;

  constructor(message: string) {
    super(message);
    this.name = 'DryRunCostExceededError';
  }
}

interface ChargedUsage {
  inputTokens: number;
  outputTokens: number;
}

// GatewayLlmJson exposes how many billable gateway requests (JSON-repair
// retries included) backed one complete() call; plain LlmJson implementations
// do not, so default to a single attempt.
function attemptsOf(result: object): number {
  if ('attempts' in result) {
    const { attempts } = result;
    if (typeof attempts === 'number' && Number.isFinite(attempts)) {
      return Math.max(1, attempts);
    }
  }
  return 1;
}

function chargeDryRunBudget(
  budget: DryRunBudget,
  reported: { inputTokens: number; outputTokens: number; attempts: number },
  chars: { input: number; output: number },
): ChargedUsage {
  const estimatedFromChars =
    reported.inputTokens === 0 && reported.outputTokens === 0;
  // When the gateway omitted usage, every attempt behind the call was still a
  // billable request: the JSON-repair retry re-sends the original prompt
  // (plus a short repair instruction) and produces another full response.
  // The failed intermediate responses are not observable here, so each
  // attempt is approximated with the final call's prompt/response character
  // counts — i.e. `attempts * chars / ESTIMATED_CHARS_PER_TOKEN` per token
  // direction, deliberately conservative-high rather than exact.
  const inputTokens = estimatedFromChars
    ? Math.ceil((chars.input * reported.attempts) / ESTIMATED_CHARS_PER_TOKEN)
    : reported.inputTokens;
  const outputTokens = estimatedFromChars
    ? Math.ceil((chars.output * reported.attempts) / ESTIMATED_CHARS_PER_TOKEN)
    : reported.outputTokens;
  budget.totals.llmCalls += 1;
  budget.totals.llmAttempts += reported.attempts;
  if (estimatedFromChars) budget.totals.charEstimatedCalls += 1;
  budget.totals.inputTokens += inputTokens;
  budget.totals.outputTokens += outputTokens;
  const cost = estimatedDryRunCostUsd(budget.totals);
  if (cost > budget.maxCostUsd) {
    throw new DryRunCostExceededError(
      `Dry run aborted: estimated LLM cost $${cost.toFixed(6)} exceeded --max-cost-usd ${budget.maxCostUsd}`,
    );
  }
  return { inputTokens, outputTokens };
}

// ---------------------------------------------------------------------------
// Dry-run distill
// ---------------------------------------------------------------------------

export type DryRunRejection =
  | 'EMPTY'
  | 'OVERSIZE'
  | 'EMPTY_QUOTE'
  | 'INTRA_BATCH_HASH'
  | 'EPISODE_BUDGET';

export type DryRunWouldBe = 'NEW' | 'DUPLICATE';

export interface DryRunCandidate {
  chunkIndex: number;
  // Anonymized through the engine redactor unless deps.unsafeRaw is set. The
  // content hash below is ALWAYS computed over the anonymized text so it
  // matches what live ingestion would persist.
  factText: string;
  evidenceType: EvidenceType;
  evidenceQuote: string;
  validAt: string | null;
  sourceTurnIds: string[];
  contentHash: string | null;
  wouldBe: DryRunWouldBe | null;
  existingFactId: string | null;
  rejectedBy: DryRunRejection | null;
}

export interface DryRunEpisodeEvent {
  event: 'episode';
  organizationId: number;
  worktreeId: string;
  episodeDiscriminator: string;
  worktreeName: string | null;
  repoName: string | null;
  turns: number;
}

export interface DryRunTriageEvent {
  event: 'triage';
  worktreeId: string;
  episodeDiscriminator: string;
  worthDistilling: boolean;
  reason: string;
  tokens: { input: number; output: number };
}

export interface DryRunCandidateEvent extends DryRunCandidate {
  event: 'candidate';
  worktreeId: string;
  episodeDiscriminator: string;
}

export type DryRunEvent =
  | DryRunEpisodeEvent
  | DryRunTriageEvent
  | DryRunCandidateEvent;

export interface DryRunEpisodeSummary {
  worktreeId: string;
  episodeDiscriminator: string;
  turns: number;
  // True when every turn had neither summary nor body text; live ingestion
  // returns an empty result without any LLM call in that case (ingest.ts).
  skippedNoContent: boolean;
  triagedIn: boolean;
  triageReason: string | null;
  chunks: number;
  candidates: DryRunCandidate[];
  tokens: { input: number; output: number };
  // True when the cost cap aborted this episode mid-flight: the summary then
  // reflects only the triage/candidates observed before the abort.
  aborted: boolean;
}

// Read-only subset of the engine MemoryStore used to report whether a
// candidate would be an exact content-hash duplicate of an existing fact.
export interface DryRunFactLookup {
  findByContentHash(
    organizationId: number,
    contentHash: string,
  ): Promise<FactRow | null>;
}

export interface DryRunDependencies {
  llm: LlmJson;
  redactor: Redactor;
  hash: (text: string) => string;
  config: MemoryConfigSnapshot;
  budget: DryRunBudget;
  emit: (event: DryRunEvent) => void;
  // Optional: when omitted every accepted candidate reports wouldBe NEW.
  store?: DryRunFactLookup;
  unsafeRaw?: boolean;
}

// Mirrors ingest.ts parseValidAt (not exported from the engine).
function parseValidAt(value: string | null): Date | null {
  if (value === null) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

// Mirrors the post-distill candidate filter loop in
// packages/memory-engine/src/ingest.ts (ingestEpisode, the `response.value.
// facts` loop plus the budget enforcement right after it): trim, ≤300-char
// evidence-quote truncation, empty-text / oversize-text / empty-quote
// rejection, redactor anonymization, sourceTurnIds resolution via
// chunk.turnIds, normalizedContentHash intra-batch dedup, and the
// MAX_FACTS_PER_EPISODE transcript-wide budget that keeps only the first
// accepted candidates in distill emission order. That logic is not exported,
// so the semantics are replicated here — keep the two in sync when ingest.ts
// changes.
async function evaluateCandidate(
  deps: DryRunDependencies,
  organizationId: number,
  chunk: EpisodeChunk,
  chunkIndex: number,
  raw: DistilledFactResponse,
  seenHashes: Set<string>,
  acceptedCount: number,
): Promise<DryRunCandidate> {
  const trimmedText = raw.factText.trim();
  const quote = raw.evidenceQuote
    .trim()
    .slice(0, MEMORY_CONSTANTS.MAX_EVIDENCE_QUOTE_CHARS);
  const anonymizedText = deps.redactor.anonymize(trimmedText);
  const validIds = raw.sourceTurnIndices
    .map((index) => chunk.turnIds[index])
    .filter((id): id is string => id !== undefined);
  const base: DryRunCandidate = {
    chunkIndex,
    factText: deps.unsafeRaw === true ? trimmedText : anonymizedText,
    evidenceType: raw.evidenceType,
    evidenceQuote:
      deps.unsafeRaw === true ? quote : deps.redactor.anonymize(quote),
    validAt: parseValidAt(raw.validAt)?.toISOString() ?? null,
    sourceTurnIds:
      validIds.length > 0 ? Array.from(new Set(validIds)) : chunk.turnIds,
    contentHash: null,
    wouldBe: null,
    existingFactId: null,
    rejectedBy: null,
  };
  if (trimmedText.length === 0) {
    return { ...base, rejectedBy: 'EMPTY' };
  }
  if (trimmedText.length > MEMORY_CONSTANTS.MAX_FACT_TEXT_CHARS) {
    return { ...base, rejectedBy: 'OVERSIZE' };
  }
  if (quote.length === 0) {
    return { ...base, rejectedBy: 'EMPTY_QUOTE' };
  }
  // Ingest hashes the anonymized fact text; do the same even under
  // --unsafe-raw so DUPLICATE detection matches production behavior.
  const contentHash = normalizedContentHash(anonymizedText, deps.hash);
  if (seenHashes.has(contentHash)) {
    return { ...base, contentHash, rejectedBy: 'INTRA_BATCH_HASH' };
  }
  seenHashes.add(contentHash);
  // Transcript-wide fact budget, mirrored from ingest.ts: after the filters
  // and intra-batch dedup, only the first MAX_FACTS_PER_EPISODE accepted
  // candidates in distill emission order are kept. The hash above still
  // occupies its dedup slot first — ingest inserts every survivor into the
  // deduped map during the chunk loop and only deletes the overflow keys
  // afterwards, so later same-hash candidates are intra-batch duplicates,
  // not budget rejections. Overflow candidates never reach the judge stage,
  // so no store duplicate probe and no wouldBe verdict.
  if (acceptedCount >= MEMORY_CONSTANTS.MAX_FACTS_PER_EPISODE) {
    return { ...base, contentHash, rejectedBy: 'EPISODE_BUDGET' };
  }
  const existing =
    deps.store === undefined
      ? null
      : await deps.store.findByContentHash(organizationId, contentHash);
  return {
    ...base,
    contentHash,
    wouldBe: existing === null ? 'NEW' : 'DUPLICATE',
    existingFactId: existing?.id ?? null,
  };
}

// The read-only half of packages/memory-engine/src/ingest.ts ingestEpisode:
// triage LLM call → chunkEpisodeDetailed → per-chunk distill LLM call → the
// same candidate filters ingest applies post-distill. It stops before the
// judge stage and never touches the store beyond the optional read-only
// findByContentHash duplicate probe.
export async function dryRunDistillEpisode(
  deps: DryRunDependencies,
  episode: Episode,
): Promise<DryRunEpisodeSummary> {
  const tokens = { input: 0, output: 0 };
  const meta = {
    worktreeId: episode.worktreeId,
    episodeDiscriminator: episode.episodeDiscriminator,
  };
  deps.emit({
    event: 'episode',
    organizationId: episode.organizationId,
    ...meta,
    worktreeName: episode.worktreeName,
    repoName: episode.repoName,
    turns: episode.turns.length,
  });
  const summaryBase = {
    ...meta,
    turns: episode.turns.length,
    skippedNoContent: false,
    triagedIn: false,
    triageReason: null,
    chunks: 0,
    candidates: [],
    tokens,
    aborted: false,
  };
  // Mirrors ingest.ts: an episode with no summary or body text anywhere is
  // skipped before any LLM call.
  if (
    episode.turns.every(
      (turn) => turn.summaryText === null && turn.bodyText === null,
    )
  ) {
    return { ...summaryBase, skippedNoContent: true };
  }

  // Progress observed so far, kept outside the try block so a cost-cap abort
  // can attach a partial summary that matches the events already emitted.
  let triagedIn = false;
  let triageReason: string | null = null;
  let chunkCount = 0;
  const candidates: DryRunCandidate[] = [];
  try {
    const triageUser = buildTriageUserPrompt(episode);
    const triage = await deps.llm.complete<TriageResponse>({
      model: deps.config.triageModel,
      system: TRIAGE_SYSTEM_PROMPT,
      user: triageUser,
      schema: TRIAGE_RESPONSE_SCHEMA,
    });
    const triageUsage = chargeDryRunBudget(
      deps.budget,
      {
        inputTokens: triage.inputTokens,
        outputTokens: triage.outputTokens,
        attempts: attemptsOf(triage),
      },
      {
        input: TRIAGE_SYSTEM_PROMPT.length + triageUser.length,
        output: JSON.stringify(triage.value).length,
      },
    );
    tokens.input += triageUsage.inputTokens;
    tokens.output += triageUsage.outputTokens;
    triageReason = triage.value.reason;
    deps.emit({
      event: 'triage',
      ...meta,
      worthDistilling: triage.value.worthDistilling,
      reason: triage.value.reason,
      tokens: {
        input: triageUsage.inputTokens,
        output: triageUsage.outputTokens,
      },
    });
    if (!triage.value.worthDistilling) {
      return { ...summaryBase, triageReason };
    }
    triagedIn = true;

    const chunks = chunkEpisodeDetailed(episode);
    chunkCount = chunks.length;
    // Mirrors the `deduped` map keys in ingest.ts: first candidate with a
    // given normalized content hash wins, later ones are intra-batch
    // duplicates.
    const seenHashes = new Set<string>();
    // Accepted (rejectedBy === null) candidates so far, across all chunks,
    // for the MAX_FACTS_PER_EPISODE budget check in evaluateCandidate.
    let acceptedCount = 0;
    for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
      const chunk = chunks[chunkIndex];
      if (!chunk) continue;
      const distillUser = buildDistillUserPrompt({
        episode,
        chunkText: chunk.text,
        chunkIndex,
        chunkCount: chunks.length,
      });
      const response = await deps.llm.complete<DistillResponse>({
        model: deps.config.distillModel,
        system: DISTILL_SYSTEM_PROMPT,
        user: distillUser,
        schema: DISTILL_RESPONSE_SCHEMA,
        reasoningEffort: 'high',
      });
      const usage = chargeDryRunBudget(
        deps.budget,
        {
          inputTokens: response.inputTokens,
          outputTokens: response.outputTokens,
          attempts: attemptsOf(response),
        },
        {
          input: DISTILL_SYSTEM_PROMPT.length + distillUser.length,
          output: JSON.stringify(response.value).length,
        },
      );
      tokens.input += usage.inputTokens;
      tokens.output += usage.outputTokens;
      for (const raw of response.value.facts) {
        const candidate = await evaluateCandidate(
          deps,
          episode.organizationId,
          chunk,
          chunkIndex,
          raw,
          seenHashes,
          acceptedCount,
        );
        if (candidate.rejectedBy === null) acceptedCount += 1;
        candidates.push(candidate);
        deps.emit({ event: 'candidate', ...meta, ...candidate });
      }
    }

    return {
      ...summaryBase,
      triagedIn: true,
      triageReason,
      chunks: chunkCount,
      candidates,
    };
  } catch (error) {
    // A cost-cap abort fires after this episode's episode/triage/candidate
    // events were already emitted; attach the partial summary (marked
    // aborted) so the caller can keep artifact aggregates consistent with
    // the emitted events.
    if (error instanceof DryRunCostExceededError) {
      error.partialSummary = {
        ...summaryBase,
        triagedIn,
        triageReason,
        chunks: chunkCount,
        candidates,
        aborted: true,
      };
    }
    throw error;
  }
}
