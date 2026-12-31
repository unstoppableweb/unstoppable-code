import type { ProgressStepStatus } from '../components/ProgressChecklist';

export type PullRequestCreationPhase =
  | 'gathering_changes'
  | 'summarizing'
  | 'pushing'
  | 'creating_pr'
  | 'skipped'
  | 'done'
  | 'error';

export const PR_ORDERED_PHASES: readonly PullRequestCreationPhase[] = [
  'gathering_changes',
  'summarizing',
  'pushing',
  'creating_pr',
];

export const PR_PHASE_LABELS: Record<PullRequestCreationPhase, string> = {
  gathering_changes: 'Gathering changes',
  summarizing: 'Summarizing changes',
  pushing: 'Pushing to remote',
  creating_pr: 'Creating pull request',
  skipped: 'Skipped (no changes)',
  done: 'Done',
  error: 'Error',
};

interface DerivePhaseStatusParams {
  phase: string;
  orderedPhases: readonly string[];
  steps: ReadonlyArray<{ phase: string; error?: string }>;
  currentPhase: string;
  isActive: boolean;
}

export function derivePhaseStatus({
  phase,
  orderedPhases,
  steps,
  currentPhase,
  isActive,
}: DerivePhaseStatusParams): ProgressStepStatus {
  if (currentPhase === 'error') {
    const hasError = steps.some((s) => s.phase === 'error' && s.error);
    const reached = new Set(steps.map((s) => s.phase));
    if (reached.has(phase)) {
      const reachedOrderedIdx = steps
        .filter((s) => orderedPhases.some((p) => p === s.phase))
        .map((s) => orderedPhases.findIndex((p) => p === s.phase));
      const lastReachedIdx =
        reachedOrderedIdx.length > 0 ? Math.max(...reachedOrderedIdx) : -1;
      if (orderedPhases.indexOf(phase) === lastReachedIdx && hasError) {
        return 'error';
      }
      return 'completed';
    }
    return 'pending';
  }

  if (currentPhase === 'done') return 'completed';

  const currentIdx = orderedPhases.findIndex((p) => p === currentPhase);
  const phaseIdx = orderedPhases.indexOf(phase);
  if (phaseIdx < currentIdx) return 'completed';
  if (phaseIdx === currentIdx) return isActive ? 'active' : 'completed';
  return 'pending';
}
