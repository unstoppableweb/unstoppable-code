import type { WorktreeDiscardTargetKind } from '@canopy/protocol/remote-control/shell';
import type { DestructiveRecoveryRecord } from '@canopy/protocol/remote-control/shell/lifecycle-journal';

/*
 * What a worktree discard (CAN-5334) records in its journal and reads back on
 * a retry (CAN-4098 L6b-1): its step phases, its source set and its Git
 * cleanup outcomes. Pure; both the describe and the discard read them.
 */

/**
 * One repository's Git metadata cleanup. `refs-unlisted`: Git's entries are
 * gone, but the unreadable descriptor could not name its refs.
 */
export type GitCleanupOutcome =
  | 'cleaned'
  | 'refs-unlisted'
  | 'skipped'
  | 'failed';

export const GIT_CLEANUP_OUTCOMES: readonly GitCleanupOutcome[] = [
  'cleaned',
  'refs-unlisted',
  'skipped',
  'failed',
];

export const TARGET_PHASE_PREFIX = 'discard:target:';
/** One per repository, recorded inside `discard:git-cleanup` (phase strings only). */
export const GIT_RESULT_PHASE_PREFIX = 'discard:git-result:';
/** The repository ids an attempt with the row used, as a JSON array; the last wins. */
export const SOURCE_SET_PHASE_PREFIX = 'discard:source-set:';

export function sourceSetPhaseOf(
  sources: readonly { repoId: string }[],
): `discard:${string}` {
  return `${SOURCE_SET_PHASE_PREFIX}${JSON.stringify(
    sources.map((source) => source.repoId),
  )}`;
}

export function lastSourceSetPhase(
  record: DestructiveRecoveryRecord | undefined,
): string | undefined {
  let last: string | undefined;
  for (const step of record?.steps ?? [])
    if (step.state === 'done' && step.phase.startsWith(SOURCE_SET_PHASE_PREFIX))
      last = step.phase;
  return last;
}

function recordedSourceSet(
  record: DestructiveRecoveryRecord,
): Set<string> | null {
  const phase = lastSourceSetPhase(record);
  if (phase === undefined) return null;
  try {
    const ids: unknown = JSON.parse(
      phase.slice(SOURCE_SET_PHASE_PREFIX.length),
    );
    return Array.isArray(ids) &&
      ids.every((id): id is string => typeof id === 'string')
      ? new Set(ids)
      : null;
  } catch {
    return null;
  }
}

/**
 * The sources a resume without its row reports. A journal from before the
 * source set was recorded falls back to the repositories its Git cleanup
 * recorded, which the row removal always follows: never the configuration,
 * which a placeholder row reads as every repository (review r5 finding 1).
 */
export function missingRowSourceScope(
  record: DestructiveRecoveryRecord,
): ReadonlySet<string> {
  return (
    recordedSourceSet(record) ?? new Set(recordedGitCleanup(record).keys())
  );
}
export const REMOVAL_ORDER: readonly WorktreeDiscardTargetKind[] = [
  'recreated-checkout-path',
  'live-checkout',
  'git-quarantine',
  'files-only-recovery',
];

/**
 * What an interrupted discard already removed: each target an earlier
 * attempt started on that is now gone, so the plan no longer lists it.
 */
export function removedByEarlierAttempts(
  resume: DestructiveRecoveryRecord,
  remaining: readonly { kind: WorktreeDiscardTargetKind }[],
): WorktreeDiscardTargetKind[] {
  return REMOVAL_ORDER.filter(
    (kind) =>
      resume.steps.some(
        (step) => step.phase === `${TARGET_PHASE_PREFIX}${kind}`,
      ) && !remaining.some((target) => target.kind === kind),
  );
}

/** The finished Git cleanup's outcomes by repository; a rerun's later entry wins. */
export function recordedGitCleanup(
  resume: DestructiveRecoveryRecord,
): Map<string, GitCleanupOutcome> {
  const byRepo = new Map<string, GitCleanupOutcome>();
  for (const step of resume.steps) {
    if (
      step.state !== 'done' ||
      !step.phase.startsWith(GIT_RESULT_PHASE_PREFIX)
    )
      continue;
    const rest = step.phase.slice(GIT_RESULT_PHASE_PREFIX.length);
    const separator = rest.indexOf(':');
    const outcome = GIT_CLEANUP_OUTCOMES.find(
      (candidate) => candidate === rest.slice(0, separator),
    );
    if (separator < 0 || !outcome) continue;
    byRepo.set(rest.slice(separator + 1), outcome);
  }
  return byRepo;
}

/**
 * A finished cleanup's results for a retry, in source order. As the
 * description counts it, a source it did not record did not finish.
 */
export function resumedGitCleanup(
  resume: DestructiveRecoveryRecord,
  sources: readonly { repoId: string }[],
): { repoId: string; outcome: GitCleanupOutcome }[] {
  const recorded = recordedGitCleanup(resume);
  return [
    ...sources.map((source) => ({
      repoId: source.repoId,
      outcome: recorded.get(source.repoId) ?? ('failed' as const),
    })),
    ...Array.from(recorded)
      .filter(([repoId]) => sources.every((source) => source.repoId !== repoId))
      .map(([repoId, outcome]) => ({ repoId, outcome })),
  ];
}
