import { organizationProjectsAvailableInBuild } from '@/lib/local-only-build';

export function organizationProjectsAvailable(): boolean {
  return organizationProjectsAvailableInBuild();
}

export function useCanopyOrgProjectsEnabled(): boolean {
  return organizationProjectsAvailable();
}
