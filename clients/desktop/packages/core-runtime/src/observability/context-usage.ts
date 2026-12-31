import type {
  AgentAuditContextCategory,
  AgentAuditContextCategoryKind,
  AgentAuditContextUsage,
} from '@canopy/protocol/observability';

const CONTEXT_CATEGORY_LIMIT = 24;
const CONTEXT_CATEGORY_NAME_LIMIT = 80;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface ClaudeContextSummary {
  readonly categories: readonly AgentAuditContextCategory[];
  readonly totalTokens: number;
  readonly maxTokens: number;
}

export interface ClaudeContextSnapshotEvent {
  type: 'canopy_context_snapshot';
  userMessageId?: string;
  context: AgentAuditContextUsage;
}

function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

export function claudeContextEndTokens(usage: unknown): number | undefined {
  if (!isRecord(usage)) return undefined;
  const record = usage;
  const input = nonNegativeInteger(record.input_tokens);
  const cacheRead = nonNegativeInteger(record.cache_read_input_tokens);
  const cacheCreation = nonNegativeInteger(record.cache_creation_input_tokens);
  if (
    input === undefined &&
    cacheRead === undefined &&
    cacheCreation === undefined
  ) {
    return undefined;
  }
  const total = (input ?? 0) + (cacheRead ?? 0) + (cacheCreation ?? 0);
  return Number.isSafeInteger(total) ? total : undefined;
}

function isContextCategoryKind(
  value: unknown,
): value is AgentAuditContextCategoryKind {
  return (
    value === 'used' ||
    value === 'free' ||
    value === 'buffer' ||
    value === 'deferred'
  );
}

function normalizeCategories(
  value: unknown,
): AgentAuditContextCategory[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const categories = value
    .slice(0, CONTEXT_CATEGORY_LIMIT)
    .flatMap((candidate): AgentAuditContextCategory[] => {
      if (!isRecord(candidate)) return [];
      const record = candidate;
      const name = typeof record.name === 'string' ? record.name.trim() : '';
      const tokens = nonNegativeInteger(record.tokens);
      if (
        !name ||
        tokens === undefined ||
        !isContextCategoryKind(record.kind)
      ) {
        return [];
      }
      return [
        {
          name: name.slice(0, CONTEXT_CATEGORY_NAME_LIMIT),
          tokens,
          kind: record.kind,
        },
      ];
    });
  return categories.length > 0 ? categories : undefined;
}

export function normalizeAuditContextUsage(
  value: unknown,
): AgentAuditContextUsage | undefined {
  if (!isRecord(value)) return undefined;
  const record = value;
  const endTokens = nonNegativeInteger(record.endTokens);
  const windowTokens = nonNegativeInteger(record.windowTokens);
  if (
    endTokens === undefined ||
    windowTokens === undefined ||
    windowTokens === 0
  ) {
    return undefined;
  }
  const peakTokens = nonNegativeInteger(record.peakTokens);
  const categories = normalizeCategories(record.categories);
  return {
    endTokens,
    windowTokens,
    ...(peakTokens === undefined ? {} : { peakTokens }),
    ...(categories === undefined ? {} : { categories }),
  };
}

function contextCategoriesFromSummary(
  categories: ClaudeContextSummary['categories'],
): AgentAuditContextCategory[] | undefined {
  return normalizeCategories(categories);
}

export function captureClaudeContextSnapshot(options: {
  summary: Promise<ClaudeContextSummary | null>;
  includeCategories: boolean;
  endTokens?: number;
  userMessageId?: string;
  onSnapshot: (event: ClaudeContextSnapshotEvent) => void;
}): void {
  void options.summary
    .then((summary): void => {
      if (!summary) return;
      const endTokens =
        nonNegativeInteger(options.endTokens) ??
        nonNegativeInteger(summary.totalTokens);
      const windowTokens = nonNegativeInteger(summary.maxTokens);
      if (
        endTokens === undefined ||
        windowTokens === undefined ||
        windowTokens === 0
      ) {
        return;
      }
      const categories = options.includeCategories
        ? contextCategoriesFromSummary(summary.categories)
        : undefined;
      options.onSnapshot({
        type: 'canopy_context_snapshot',
        ...(options.userMessageId
          ? { userMessageId: options.userMessageId }
          : {}),
        context: {
          endTokens,
          windowTokens,
          ...(categories ? { categories } : {}),
        },
      });
    })
    .catch((): void => undefined);
}
