/**
 * Reasons the split-PR workflow cannot safely start for an otherwise
 * eligible worktree. Declaration order is also the stable display order used
 * by the renderer's `deriveSplitPrReadiness` (`@/lib/splitPrEligibilityInputs`,
 * which re-exports this type) and the `worktree.pullRequest` App Advisor
 * UI-state slice (`AppAdvisorUiStateSnapshot.pullRequest.splitPrBlockers`).
 * Shared here (rather than renderer-local) so both the renderer hook and the
 * cross-environment snapshot type can reference the same closed set.
 */
export type SplitPrBlocker =
  | 'uncommitted_changes'
  | 'unpushed_commits'
  | 'merge_conflicts'
  | 'active_pipelines'
  | 'active_chats';
