import { getFeatureFlagService } from '../feature-flags';
import { getWorkspaceContextService } from '../lib/workspace-context-service';
import { requestDesktopSessionSnapshotInvalidation } from './desktop-session-snapshot-invalidation';
import { getOrgProjectCatalogService } from './org-project-catalog-service';

export function installOrgProjectSnapshotInvalidation(): void {
  const schedule = (): void =>
    requestDesktopSessionSnapshotInvalidation('org-project');
  getOrgProjectCatalogService().subscribe(schedule);
  getWorkspaceContextService().subscribe(schedule);
  getFeatureFlagService().onSnapshotChanged(schedule);
}
