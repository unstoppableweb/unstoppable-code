'use client';

import { useRouter } from 'next/navigation';
import { type ReactNode, useEffect, useState } from 'react';
import { canManageOrganizationProjects } from '@canopy/protocol/org-projects';
import { useRemoteControlOrgProjectCatalog } from '@/components/remote-control/org-project-catalog-context';
import { isRemoteControlOrgCatalogKnownEmpty } from '@/components/remote-control/org-project-catalog-known-empty';
import { useOrgProjectCatalogManagement } from '@/components/remote-control/use-org-project-catalog-management';

/** Keep catalog updates local to the open dialog (CAN-3984). */
export function AddWorkspaceOrgCatalogSession({
  organizationId,
  accountIdentity,
  dialogIdentity,
  role,
  onClose,
  children,
}: {
  readonly organizationId: string | null;
  readonly accountIdentity: string | null;
  readonly dialogIdentity: string;
  readonly role:
    | Parameters<typeof canManageOrganizationProjects>[0]
    | undefined;
  readonly onClose: () => void;
  readonly children: (session: {
    readonly orgCatalogKnownEmpty: boolean;
    readonly orgCatalogOpenRevision: number | null;
    readonly orgCatalogManagement: ReturnType<
      typeof useOrgProjectCatalogManagement
    >;
    readonly onNavigate: (path: string) => void;
  }) => ReactNode;
}): ReactNode {
  const {
    context: orgCatalogContext,
    catalog: orgCatalog,
    accountIdentity: catalogAccountIdentity,
  } = useRemoteControlOrgProjectCatalog();
  const orgCatalogOrganizationId = orgCatalogContext?.organizationId ?? null;
  const refreshOrgCatalog = orgCatalog.refresh;
  const [orgCatalogOpenRead, setOrgCatalogOpenRead] = useState<{
    readonly identity: string;
    readonly organizationId: string;
    readonly revision: number;
  } | null>(null);
  useEffect(() => {
    if (organizationId === null || orgCatalogOrganizationId !== organizationId)
      return undefined;
    const read = {
      identity: dialogIdentity,
      organizationId,
      revision: refreshOrgCatalog(),
    };
    let active = true;
    // Recorded after the request, like any answer from outside this render.
    void Promise.resolve().then((): void => {
      if (active) setOrgCatalogOpenRead(read);
    });
    return (): void => {
      active = false;
    };
  }, [
    organizationId,
    orgCatalogOrganizationId,
    dialogIdentity,
    refreshOrgCatalog,
  ]);
  const orgCatalogOpenRevision =
    orgCatalogOpenRead !== null &&
    orgCatalogOpenRead.identity === dialogIdentity &&
    orgCatalogOpenRead.organizationId === organizationId
      ? orgCatalogOpenRead.revision
      : null;
  const orgCatalogKnownEmpty = isRemoteControlOrgCatalogKnownEmpty({
    organizationId,
    catalogOrganizationId: orgCatalogOrganizationId,
    accountIdentity,
    catalogAccountIdentity,
    catalog: orgCatalog,
    openRevision: orgCatalogOpenRevision,
  });
  const router = useRouter();
  const orgCatalogManagement = useOrgProjectCatalogManagement({
    organizationId,
    sessionKey: dialogIdentity,
    manages: role !== undefined && canManageOrganizationProjects(role),
    knownEmpty: orgCatalogKnownEmpty,
    onOpen: (path): void => {
      onClose();
      router.push(path);
    },
  });
  return children({
    orgCatalogKnownEmpty,
    orgCatalogOpenRevision,
    orgCatalogManagement,
    onNavigate: (path): void => router.push(path),
  });
}
