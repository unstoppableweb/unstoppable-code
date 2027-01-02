export const CONSOLIDATION_MAX_MODEL_TURNS = 3;

export const DEFAULT_CONSOLIDATION_CONTEXT_WINDOW_TOKENS = 128_000;

export const CONSOLIDATION_OUTPUT_RESERVE_MAX_TOKENS = 32_000;
const OUTPUT_RESERVE_WINDOW_DIVISOR = 10;

export const CONSOLIDATION_HARNESS_OVERHEAD_TOKENS = 4_000;

export const MAX_CONSOLIDATION_PASSES_PER_RUN = 4;

export interface ConsolidationTokenBudget {
  readonly contextWindowTokens: number;
  readonly contextWindowKnown: boolean;
  readonly reportedContextWindowTokens?: number;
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
