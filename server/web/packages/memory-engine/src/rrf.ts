import { MEMORY_CONSTANTS } from './constants';
import type { LaneResults, RetrievedFact } from './types';

export interface RrfFact {
  fact: RetrievedFact;
  score: number;
  vectorCosine: number | null;
}

export function rrfMerge(lanes: LaneResults): RrfFact[] {
  const merged = new Map<string, RrfFact>();
  const laneEntries = [
    lanes.vector,
    lanes.fts,
    lanes.trigram,
    lanes.graph ?? [],
  ];
  laneEntries.forEach((lane, laneIndex) => {
    lane.forEach((ranked, index) => {
      const existing = merged.get(ranked.fact.id) ?? {
        fact: ranked.fact,
        score: 0,
        vectorCosine: null,
      };
      existing.score += 1 / (MEMORY_CONSTANTS.RRF_K + index + 1);
      if (laneIndex === 0) existing.vectorCosine = ranked.score;
      merged.set(ranked.fact.id, existing);
    });
  });
  return Array.from(merged.values()).sort(
    (left, right) =>
      right.score - left.score ||
      right.fact.createdAt.getTime() - left.fact.createdAt.getTime() ||
      left.fact.id.localeCompare(right.fact.id),
  );
}
