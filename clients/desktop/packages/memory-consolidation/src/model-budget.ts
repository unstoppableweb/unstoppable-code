// Token budgets for consolidation model calls (CAN-10328). A call must fit
// the selected model's context window, counting the instructions, the
// harness and schema overhead, and an output reserve for every turn the
// helper may take: a Claude helper retries a rejected structured answer in
// the same session, so each retry re-sends the prompt plus earlier answers.
//
// There is no tokenizer here. The estimate counts about three ASCII
// characters per token and one token per other code point, which is high for
// prose but can run low for dense code, JSON or base64. The margin is in the
// reserves: the harness overhead, and an output reserve for each of the three
// turns, which a call that succeeds on its first turn never uses.
//
// Ollama models carry no window in the registry, so they use the default;
// a local runtime with a smaller context is not covered yet.

/** Turns one consolidation or compaction helper call may take. */
export const CONSOLIDATION_MAX_MODEL_TURNS = 3;

/** The window assumed when the model registry has none for the model. */
export const DEFAULT_CONSOLIDATION_CONTEXT_WINDOW_TOKENS = 128_000;

/** Output reserved per turn: a tenth of the window, at most this many tokens. */
export const CONSOLIDATION_OUTPUT_RESERVE_MAX_TOKENS = 32_000;
const OUTPUT_RESERVE_WINDOW_DIVISOR = 10;

/** The harness's own framing around the system prompt and the schema. */
export const CONSOLIDATION_HARNESS_OVERHEAD_TOKENS = 4_000;

/**
 * Upper bound on model calls in one consolidation run. Each pass commits
 * before the next starts; notes left pending wait for the next run.
 */
export const MAX_CONSOLIDATION_PASSES_PER_RUN = 4;

export interface ConsolidationTokenBudget {
  /** The selected model's context window, or the default when unknown. */
  readonly contextWindowTokens: number;
  /** Whether the window came from the model registry. */
  readonly contextWindowKnown: boolean;
  /**
   * The window the model reports, when this budget uses a smaller one after
   * a failed request.
   */
  readonly reportedContextWindowTokens?: number;
  /** Tokens left for the user message after every reserve. */
  readonly promptTokens: number;
}

export function estimateConsolidationTokens(text: string): number {
  let ascii = 0;
  let other = 0;
  for (const character of text) {
    if ((character.codePointAt(0) ?? 0) < 0x80) ascii += 1;
    else other += 1;
  }
  return Math.ceil(ascii / 3) + other;
}

function isUsableWindow(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0;
}

/**
 * The user-message budget for one helper call on a model with
 * `contextWindowTokens`, after the system prompt and schema the call sends.
 * The result can be zero or negative for a window too small to use.
 */
export function consolidationTokenBudget(options: {
  contextWindowTokens?: number;
  reportedContextWindowTokens?: number;
  systemPrompt: string;
  schema: Record<string, unknown>;
}): ConsolidationTokenBudget {
  const known = isUsableWindow(options.contextWindowTokens);
  const contextWindowTokens = isUsableWindow(options.contextWindowTokens)
    ? options.contextWindowTokens
    : DEFAULT_CONSOLIDATION_CONTEXT_WINDOW_TOKENS;
  const outputReserve = Math.min(
    CONSOLIDATION_OUTPUT_RESERVE_MAX_TOKENS,
    Math.floor(contextWindowTokens / OUTPUT_RESERVE_WINDOW_DIVISOR),
  );
  const fixed =
    CONSOLIDATION_HARNESS_OVERHEAD_TOKENS +
    estimateConsolidationTokens(options.systemPrompt) +
    estimateConsolidationTokens(JSON.stringify(options.schema));
  const reported = options.reportedContextWindowTokens;
  return {
    contextWindowTokens,
    contextWindowKnown: known,
    ...(isUsableWindow(reported) && reported > contextWindowTokens
      ? { reportedContextWindowTokens: reported }
      : {}),
    promptTokens:
      contextWindowTokens -
      fixed -
      CONSOLIDATION_MAX_MODEL_TURNS * outputReserve,
  };
}

export function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return `${Number(millions.toFixed(1))}M`;
  }
  return `${Math.max(1, Math.round(tokens / 1_000))}K`;
}
