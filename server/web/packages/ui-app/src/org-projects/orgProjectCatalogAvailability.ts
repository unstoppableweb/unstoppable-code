'use client';

import { useState } from 'react';
import type { OrgProjectSummary } from '@canopy/protocol/org-projects';
import type { WorkspaceContextOrganizationRole } from '@canopy/protocol/workspace-context';
import { selectOrgProjectCatalogProjects } from './OrgProjectCatalogList';

export interface OrgProjectCatalogKnownEmptyInput {
  readonly organizationId: string;
  readonly projects: readonly OrgProjectSummary[] | undefined;
  readonly stale: boolean;
  readonly unauthorized: boolean;
  readonly loadFailed: boolean;
}

export function isOrgProjectCatalogKnownEmpty({
  organizationId,
  projects,
  stale,
  unauthorized,
  loadFailed,
}: OrgProjectCatalogKnownEmptyInput): boolean {
  if (projects === undefined || stale || unauthorized || loadFailed)
    return false;
  return (
    selectOrgProjectCatalogProjects(projects, organizationId, new Set())
      .length === 0
  );
}

export interface OrgProjectCatalogTileInput {
  readonly knownEmpty: boolean;
  readonly role: WorkspaceContextOrganizationRole | undefined;
  readonly otherOptionsAvailable: boolean;
}

export function shouldWithholdOrgProjectCatalog({
  knownEmpty,
  role,
  otherOptionsAvailable,
}: OrgProjectCatalogTileInput): boolean {
  return role === 'MEMBER' && knownEmpty && otherOptionsAvailable;
}

export interface OrgProjectCatalogWithholdingInput extends OrgProjectCatalogTileInput {
  readonly sessionKey: string | null;
}

export function useOrgProjectCatalogWithheld({
  sessionKey,
  knownEmpty,
  role,
  otherOptionsAvailable,
}: OrgProjectCatalogWithholdingInput): boolean {
  const [latchedSession, setLatchedSession] = useState<string | null>(null);
  const eligible =
    sessionKey !== null && role === 'MEMBER' && otherOptionsAvailable;
  const latch =
    eligible &&
    (shouldWithholdOrgProjectCatalog({
      knownEmpty,
      role,
      otherOptionsAvailable,
    }) ||
      latchedSession === sessionKey)
      ? sessionKey
      : null;
  if (latch !== latchedSession) setLatchedSession(latch);
  return latch !== null;
}
