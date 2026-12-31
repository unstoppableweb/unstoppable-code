import type { RemoteControlChatUsage } from '../remote-control/shell';

export interface ChatUsageTokens {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly contextTokens?: number;
  readonly contextWindow?: number;
}

export interface ChatUsageModelRef {
  readonly id: string;
  readonly contextWindow?: number;
}

export interface ChatUsageAnswer {
  readonly usage?: ChatUsageTokens;
  readonly model?: ChatUsageModelRef;
  readonly costUsd?: number;
  readonly createdAtMs?: number;
}

export interface ChatUsageCompaction {
  readonly tokensAfter?: number;
  readonly occurredAtMs?: number;
}

export type CatalogContextWindow = (modelId: string) => number | undefined;

export function resolveChatContextWindow(
  usage: ChatUsageTokens | undefined,
  model: ChatUsageModelRef | string | undefined,
  catalogContextWindow: CatalogContextWindow = () => undefined,
): number | undefined {
  if (usage?.contextWindow !== undefined && usage.contextWindow > 0) {
    return usage.contextWindow;
  }
  const snapshotWindow =
    typeof model === 'string' ? undefined : model?.contextWindow;
  if (snapshotWindow !== undefined && snapshotWindow > 0) return snapshotWindow;
  const modelId = typeof model === 'string' ? model : model?.id;
  const catalogWindow =
    modelId === undefined ? undefined : catalogContextWindow(modelId);
  return catalogWindow !== undefined && catalogWindow > 0
    ? catalogWindow
    : undefined;
}

function contextTokensOf(
  usage: ChatUsageTokens | undefined,
): number | undefined {
  return usage?.contextTokens;
}

export function foldChatUsage(
  answers: readonly ChatUsageAnswer[],
  options: {
    readonly catalogContextWindow?: CatalogContextWindow;
    readonly compactions?: readonly ChatUsageCompaction[];
  } = {},
): RemoteControlChatUsage | undefined {
  if (answers.length === 0) return undefined;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let sawUsage = false;
  let totalCostUsd: number | undefined;
  for (const answer of answers) {
    if (answer.costUsd !== undefined)
      totalCostUsd = (totalCostUsd ?? 0) + answer.costUsd;
    if (answer.usage === undefined) continue;
    sawUsage = true;
    inputTokens += answer.usage.inputTokens ?? 0;
    outputTokens += answer.usage.outputTokens ?? 0;
    cacheReadTokens += answer.usage.cacheReadTokens ?? 0;
    cacheWriteTokens += answer.usage.cacheWriteTokens ?? 0;
  }
  const newestFirst = [...answers].reverse();
  const latest = newestFirst.find(
    (answer) => answer.usage !== undefined || answer.model !== undefined,
  );
  if (!sawUsage && latest === undefined) return undefined;
  const latestMeasured = newestFirst.find(
    (answer) => contextTokensOf(answer.usage) !== undefined,
  );
  let contextWindow: number | undefined;
  for (const answer of newestFirst) {
    contextWindow = resolveChatContextWindow(
      answer.usage,
      answer.model,
      options.catalogContextWindow,
    );
    if (contextWindow !== undefined) break;
  }
  let contextTokens = contextTokensOf(latestMeasured?.usage);
  const latestCompaction = (options.compactions ?? [])
    .filter((compaction) => compaction.tokensAfter !== undefined)
    .reduce<ChatUsageCompaction | undefined>(
      (best, candidate) =>
        best === undefined ||
        (candidate.occurredAtMs ?? 0) >= (best.occurredAtMs ?? 0)
          ? candidate
          : best,
      undefined,
    );
  if (
    latestCompaction?.tokensAfter !== undefined &&
    (latestCompaction.occurredAtMs ?? 0) > (latestMeasured?.createdAtMs ?? 0)
  ) {
    contextTokens = latestCompaction.tokensAfter;
  }
  return {
    ...(contextTokens === undefined ? {} : { contextTokens }),
    ...(contextWindow === undefined ? {} : { contextWindow }),
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    ...(totalCostUsd === undefined ? {} : { totalCostUsd }),
    numTurns: answers.length,
    ...(latest?.model?.id === undefined ? {} : { model: latest.model.id }),
  };
}
