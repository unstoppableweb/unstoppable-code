export type SplitPrBlocker =
  | 'uncommitted_changes'
  | 'unpushed_commits'
  | 'merge_conflicts'
  | 'active_pipelines'
  | 'active_chats';
