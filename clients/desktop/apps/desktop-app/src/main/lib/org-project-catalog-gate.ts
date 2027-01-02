import {
  serializeWorkspaceContext,
  type DesktopOrgProjectCatalogSnapshot,
  type WorkspaceContext,
} from '@canopy/desktop-shared/types';
import { organizationProjectsAvailable } from '../local-only/hosted-features';

export function disabledOrgProjectCatalog(
  context: WorkspaceContext,
): DesktopOrgProjectCatalogSnapshot | null {
  if (organizationProjectsAvailable()) return null;
  return {
    context: serializeWorkspaceContext(context),
    revision: '',
    projects: [],
    fetchedAt: new Date(0).toISOString(),
    stale: true,
    error: 'unavailable',
  };
}
