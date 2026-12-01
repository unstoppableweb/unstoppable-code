import type { SearchDependencies } from './search';
import { retrieveMemory } from './search';
import type {
  MemoryEvalPairInput,
  MemoryEvalResult,
  MemoryEvalSliceMetrics,
} from './types';

interface Totals {
  pairs: number;
  recall: number;
  precision: number;
  reciprocalRank: number;
}

export async function evaluateMemory(
  deps: SearchDependencies,
  organizationId: number,
  pairs: MemoryEvalPairInput[],
): Promise<MemoryEvalResult> {
  const totals = new Map<string, Totals>();
  for (const pair of pairs) {
    const expected = new Set(pair.expectedFactIds);
    const retrieval = await retrieveMemory(deps, {
      organizationId,
      text: pair.queryText,
    });
    const firstRelevant = retrieval.postRerank.findIndex((candidate) =>
      expected.has(candidate.factId),
    );
    const current = totals.get(pair.slice) ?? {
      pairs: 0,
      recall: 0,
      precision: 0,
      reciprocalRank: 0,
    };
    current.pairs += 1;
    current.recall += retrieval.preRerank
      .slice(0, 20)
      .some((candidate) => expected.has(candidate.factId))
      ? 1
      : 0;
    current.precision +=
      retrieval.postRerank
        .slice(0, 8)
        .filter((candidate) => expected.has(candidate.factId)).length / 8;
    current.reciprocalRank +=
      firstRelevant === -1 ? 0 : 1 / (firstRelevant + 1);
    totals.set(pair.slice, current);
  }

  const slices: Record<string, MemoryEvalSliceMetrics> = {};
  totals.forEach((value, slice) => {
    slices[slice] = {
      pairs: value.pairs,
      recallAt20: value.recall / value.pairs,
      precisionAt8: value.precision / value.pairs,
      mrr: value.reciprocalRank / value.pairs,
    };
  });
  return { slices };
}
