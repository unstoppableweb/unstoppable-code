import {
  analyzeThreeWay,
  type ThreeWayMergeSkipReason,
} from './three-way-conflicts';

export {
  THREE_WAY_MERGE_MAX_BYTES,
  THREE_WAY_MERGE_MAX_LINES,
  THREE_WAY_MERGE_MAX_WORK,
  mergeInputSkipReason,
  type ThreeWayMergeSkipReason,
} from './three-way-conflicts';

export type ThreeWayMergeResult =
  | { readonly kind: 'clean'; readonly content: string }
  | { readonly kind: 'conflict' }
  | { readonly kind: 'skipped'; readonly reason: ThreeWayMergeSkipReason };

export function threeWayMerge(
  base: string,
  ours: string,
  theirs: string,
): ThreeWayMergeResult {
  const analysis = analyzeThreeWay(base, ours, theirs);
  return analysis.kind === 'conflicts' ? { kind: 'conflict' } : analysis;
}
