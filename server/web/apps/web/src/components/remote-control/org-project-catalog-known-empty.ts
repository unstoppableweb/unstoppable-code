import { isOrgProjectCatalogKnownEmpty } from '@canopy/ui-app/org-project-catalog';
import type { OrgProjectCatalogValue } from './use-org-project-catalog';

export function isRemoteControlOrgCatalogKnownEmpty({
  organizationId,
  catalogOrganizationId,
  accountIdentity,
  catalogAccountIdentity,
  catalog,
  openRevision,
}: {
  readonly organizationId: string | null;
  readonly catalogOrganizationId: string | null;
  readonly accountIdentity: string | null;
  readonly catalogAccountIdentity: string | null;
  readonly catalog: Pick<
    OrgProjectCatalogValue,
    'projects' | 'loaded' | 'degraded' | 'settledRefresh' | 'error' | 'pending'
  >;
  readonly openRevision: number | null;
}): boolean {
  if (
    organizationId === null ||
    catalogOrganizationId !== organizationId ||
    accountIdentity === null ||
    catalogAccountIdentity !== accountIdentity ||
    openRevision === null ||
    catalog.settledRefresh < openRevision
  )
    return false;
  return isOrgProjectCatalogKnownEmpty({
    organizationId,
    projects: catalog.loaded ? catalog.projects : undefined,
    stale: catalog.degraded || catalog.pending,
    unauthorized: false,
    loadFailed: catalog.error !== null,
  });
}
