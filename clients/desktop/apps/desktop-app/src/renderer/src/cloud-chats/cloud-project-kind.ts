import type { CoreCoworkProject } from '@canopy/app-state/core-cowork';
import { cloudCoworkStore } from './cloud-cowork-store';

export function cloudProjectIsCowork(
  projectId: string,
  projects: readonly CoreCoworkProject[] = cloudCoworkStore.getState().projects,
): boolean {
  return (
    projects.find((project) => project.key === projectId)?.kind === 'cowork'
  );
}
