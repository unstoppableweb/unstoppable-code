import type { SubagentChatKind } from '@canopy/agent-transcript';

export interface SubagentChangeTotals {
  readonly filesChanged: number;
  readonly additions: number;
  readonly deletions: number;
}

export type SubagentWorktreeFileStatus =
  | 'added'
  | 'modified'
  | 'deleted'
  | 'renamed'
  | 'untracked';

export interface SubagentWorktreeFile {
  readonly path: string;
  readonly additions: number;
  readonly deletions: number;
  readonly status: SubagentWorktreeFileStatus;
}

export type SubagentWorktreeCheckout = 'retained' | 'discarded' | 'missing';

export type SubagentWorktreeApplyState =
  | 'not_applied'
  | 'applied'
  | 'apply_failed'
  | 'discarded';

export interface SubagentWorktreeSummary {
  readonly checkout: SubagentWorktreeCheckout;
  readonly startingRevision: string;
  readonly startingSubject?: string;
  readonly startingBranch?: string;
  readonly filesChanged: number;
  readonly additions: number;
  readonly deletions: number;
  readonly commitsAhead: number;
  readonly untrackedFiles: number;
  readonly applyState: SubagentWorktreeApplyState;
  readonly topFiles: readonly SubagentWorktreeFile[];
  readonly truncated: boolean;
}

export type SubagentWorktreeSummaryState =
  | { readonly status: 'loading' }
  | {
      readonly status: 'error';
      readonly error: string;
      readonly onRetry?: () => void;
    }
  | { readonly status: 'unavailable'; readonly reason?: string }
  | { readonly status: 'ready'; readonly summary: SubagentWorktreeSummary };

export interface SubagentChatTarget {
  readonly kind: SubagentChatKind;
  readonly id: string;
  readonly title: string;
}
