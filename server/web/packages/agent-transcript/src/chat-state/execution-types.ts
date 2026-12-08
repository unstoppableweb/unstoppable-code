export interface UsageLimitedChatTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export type TrackedPlanSource =
  | 'copilot'
  | 'antigravity'
  | 'opencode'
  | 'cursor'
  | 'claude'
  | 'codex'
  | 'ollama'
  | 'pipeline'
  | 'imported'
  | 'detected';

export type TrackedPlanReviewStatus = 'pending' | 'approved' | 'dismissed';
