import { isOrgProjectCatalogKnownEmpty } from '@canopy/ui-app/org-project-catalog';
import type { OrgProjectCatalogValue } from './use-org-project-catalog';

/**
 * Whether the portal's catalog read for this open of the Add project dialog
 * says the selected organization has nothing a member could add (CAN-3984).
 * The read must be the provider's for that organization and must have
 * settled the refresh this open asked for. A failed read, lost access
 * included, is `degraded`, which never reads as empty; a read that settled
 * clean was authorized. Without a provider nothing is known.
 */
export function isRemoteControlOrgCatalogKnownEmpty({
  organizationId,
  catalogOrganizationId,
  accountIdentity,
  catalogAccountIdentity,
  catalog,
  openRevision,
}: {
  readonly organizationId: string | null;
  /** The organization the catalog provider is reading, if any. */
  readonly catalogOrganizationId: string | null;
  readonly accountIdentity: string | null;
  readonly catalogAccountIdentity: string | null;
  readonly catalog: Pick<
    OrgProjectCatalogValue,
    'projects' | 'loaded' | 'degraded' | 'settledRefresh' | 'error' | 'pending'
  >;
  /** The refresh this open of the dialog asked for; `null` until asked. */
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
