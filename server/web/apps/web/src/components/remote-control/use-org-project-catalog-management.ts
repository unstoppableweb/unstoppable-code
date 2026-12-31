'use client';

import { useEffect, useRef, useState } from 'react';
import type {
  OrgProjectCatalogGithubConnection,
  OrgProjectCatalogManagement,
} from '@canopy/ui-app/org-project-catalog';
import {
  organizationIntegrationsPath,
  organizationProjectsPath,
} from '@canopy/protocol/org-projects';
import { getOrganizationDetail } from '@/components/team/team-api';
import { orgProjectCatalogSettingsClient } from './org-project-catalog-settings-client';

export function useOrgProjectCatalogManagement({
  organizationId,
  sessionKey,
  manages,
  knownEmpty,
  onOpen,
}: {
  readonly organizationId: string | null;
  readonly sessionKey: string;
  readonly manages: boolean;
  readonly knownEmpty: boolean;
  readonly onOpen: (path: string) => void;
}): OrgProjectCatalogManagement | undefined {
  const authorityKey =
    manages && organizationId !== null
      ? JSON.stringify([organizationId, sessionKey])
      : null;
  const request = useRef<{
    readonly key: string;
    readonly result: ReturnType<typeof getOrganizationDetail>;
  } | null>(null);
  useEffect((): void => {
    if (request.current !== null && request.current.key !== authorityKey)
      request.current = null;
  }, [authorityKey]);
  const [checkKey, setCheckKey] = useState<string | null>(null);
  if (checkKey !== authorityKey && (checkKey !== null || knownEmpty))
    setCheckKey(knownEmpty ? authorityKey : null);
  const [checked, setChecked] = useState<{
    readonly key: string;
    readonly connection: OrgProjectCatalogGithubConnection;
  } | null>(null);
  if (checked !== null && checked.key !== authorityKey) setChecked(null);
  const checkedKey = checked?.key ?? null;
  useEffect((): (() => void) | undefined => {
    if (checkKey === null || organizationId === null || checkedKey === checkKey)
      return undefined;
    let active = true;
    if (request.current?.key !== checkKey)
      request.current = {
        key: checkKey,
        result: getOrganizationDetail(
          orgProjectCatalogSettingsClient,
          organizationId,
        ),
      };
    request.current.result.then(
      (detail): void => {
        if (active)
          setChecked({
            key: checkKey,
            connection: detail.githubConnection.connected
              ? 'connected'
              : 'not-connected',
          });
      },
      (): void => {
        if (active) setChecked({ key: checkKey, connection: 'unavailable' });
      },
    );
    return (): void => {
      active = false;
    };
  }, [checkKey, checkedKey, organizationId]);
  if (!manages || organizationId === null) return undefined;
  return {
    connection:
      checked !== null && checked.key === authorityKey
        ? checked.connection
        : 'checking',
    onConnectGithub: (): void =>
      onOpen(organizationIntegrationsPath(organizationId)),
    onChooseProjects: (): void =>
      onOpen(organizationProjectsPath(organizationId)),
  };
}
