import type {
  WorktreeDiscardDescription,
  WorktreeDiscardGitCleanup,
} from '@canopy/desktop-shared/types';

export type GitRefEvidence =
  | { state: 'read'; repoIds: readonly string[] }
  | { state: 'absent' }
  | { state: 'unknown' };

import {
  GIT_CLEANUP_OUTCOMES,
  type GitCleanupOutcome,
} from '@canopy/core-runtime/node/w5/worktree-discard-journal';

export { GIT_CLEANUP_OUTCOMES, type GitCleanupOutcome };

export type GitResidue = WorktreeDiscardDescription['mayRemain'][number];

export interface GitSourceObservation {
  reachable: boolean;
  recordedHere: boolean;
  registered: boolean;
  refsNamed: number;
  refsForeign: number;
  refsDeletable: number;
  gitFailed: boolean;
}

export interface GitCleanupFacts extends Omit<
  GitSourceObservation,
  'refsDeletable'
> {
  registrationsRemoved: boolean;
  refsDeleted: number;
}

export function gitCleanupRuns(observed: GitSourceObservation): boolean {
  return observed.reachable && observed.recordedHere && !observed.gitFailed;
}

export function gitCleanupFactsBefore(
  observed: GitSourceObservation,
): GitCleanupFacts {
  return {
    reachable: observed.reachable,
    recordedHere: observed.recordedHere,
    registered: observed.registered,
    refsNamed: observed.refsNamed,
    refsForeign: observed.refsForeign,
    gitFailed: observed.gitFailed,
    registrationsRemoved: false,
    refsDeleted: 0,
  };
}

export function predictedGitCleanupFacts(
  observed: GitSourceObservation,
): GitCleanupFacts {
  const before = gitCleanupFactsBefore(observed);
  return gitCleanupRuns(observed)
    ? {
        ...before,
        registrationsRemoved: true,
        refsDeleted: observed.refsDeletable,
      }
    : before;
}

export function gitCleanupOutcomeOf(
  evidence: GitRefEvidence,
  facts: GitCleanupFacts,
): GitCleanupOutcome {
  if (facts.gitFailed) return 'failed';
  if (!facts.reachable || !facts.recordedHere) return 'skipped';
  if (!facts.registrationsRemoved || facts.refsForeign > 0) return 'failed';
  if (evidence.state === 'unknown') return 'refs-unlisted';
  if (facts.refsNamed === 0 && !facts.registered) return 'skipped';
  return facts.refsDeleted >= facts.refsNamed ? 'cleaned' : 'failed';
}

export function publicGitCleanupStatus(
  outcome: GitCleanupOutcome,
): WorktreeDiscardGitCleanup['status'] {
  return outcome === 'refs-unlisted' ? 'failed' : outcome;
}

export function gitResidueAfter(
  outcome: GitCleanupOutcome,
  evidence: GitRefEvidence,
  repoId: string,
): GitResidue[] {
  const ref: GitResidue = { kind: 'git-ref', repoId };
  const namesRef =
    evidence.state === 'unknown' ||
    (evidence.state === 'read' && evidence.repoIds.includes(repoId));
  switch (outcome) {
    case 'cleaned':
      return [];
    case 'refs-unlisted':
      return [{ kind: 'git-registration', repoId }, ref];
    case 'skipped':
    case 'failed':
      return [{ kind: 'git-registration', repoId }, ...(namesRef ? [ref] : [])];
  }
}

export function gitResidueOf(
  sources: readonly { repoId: string; facts: GitCleanupFacts }[],
  evidence: GitRefEvidence,
  recorded?: ReadonlyMap<string, GitCleanupOutcome>,
): GitResidue[] {
  return sources.flatMap((source) =>
    gitResidueAfter(
      recorded
        ? (recorded.get(source.repoId) ?? 'failed')
        : gitCleanupOutcomeOf(evidence, source.facts),
      evidence,
      source.repoId,
    ),
  );
}

export function gitCleanupWarning(
  outcome: GitCleanupOutcome,
  repoId: string,
): string | null {
  return publicGitCleanupStatus(outcome) === 'failed'
    ? `Git metadata cleanup for repository ${repoId} did not finish; its registrations or refs may remain.`
    : null;
}
