import { EARLY_ACCESS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import type { LabsExperimentsSnapshot } from '@canopy/desktop-shared/lib/labs-experiments';
import { isPageFeatureFlagGateOpen } from '@/lib/navigation/page-availability';

type LabsExperimentEntry = LabsExperimentsSnapshot['experiments'][number];

/**
 * The experiments the Labs box lists once main has answered: the listed ones
 * whose pages this build offers. Early access, the sidebar style and the
 * activity card have rows of their own.
 */
export function listedLabsExperiments(
  snapshot: LabsExperimentsSnapshot,
): readonly LabsExperimentEntry[] {
  return snapshot.experiments.filter(
    (entry) =>
      entry.id !== EARLY_ACCESS_EXPERIMENT_ID &&
      entry.id !== 'sidebar' &&
      entry.id !== 'activity-card' &&
      entry.listed &&
      entry.pages.every(isPageFeatureFlagGateOpen),
  );
}

/**
 * Whether main has confirmed a Labs choice with a row of its own (the
 * sidebar style, the activity card) as listed. Those rows also show, turned
 * off, while main has not answered; a reader that must not offer a row that
 * may yet be hidden asks this instead.
 */
export function labsExperimentConfirmedListed(
  snapshot: LabsExperimentsSnapshot | null,
  id: string,
): boolean {
  if (snapshot?.ready !== true) return false;
  return (
    snapshot.experiments.find((experiment) => experiment.id === id)?.listed ===
    true
  );
}
