import { EARLY_ACCESS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import type { LabsExperimentsSnapshot } from '@canopy/desktop-shared/lib/labs-experiments';
import { isPageFeatureFlagGateOpen } from '@/lib/navigation/page-availability';

type LabsExperimentEntry = LabsExperimentsSnapshot['experiments'][number];

export function listedLabsExperiments(
  snapshot: LabsExperimentsSnapshot,
): readonly LabsExperimentEntry[] {
  return snapshot.experiments.filter(
    (entry) =>
      entry.id !== EARLY_ACCESS_EXPERIMENT_ID &&
      entry.id !== 'sidebar' &&
      entry.listed &&
      entry.pages.every(isPageFeatureFlagGateOpen),
  );
}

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
