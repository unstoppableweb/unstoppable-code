import {
  CORE_ORG_PROJECT_LINKS_GRANTS,
  type CanopyCallerDescriptor,
  type CoreOrgProjectLinksListResult,
} from '@canopy/protocol/canopy-core';
import type { OrgProjectDeepLinkOpenEvent } from '@canopy/protocol/org-projects';
import type {
  OrgProjectLinksDecideRequest,
  OrgProjectLinksListResult,
  OrgProjectLinksUnknownReason,
  OrgProjectRelationship,
} from '@canopy/desktop-shared/types';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import type { ElectronDaemonSession } from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { organizationProjectsAvailable } from '../local-only/hosted-features';

/*
 * CAN-10302: Electron main's client for the org project links, which the core
 * daemon serves (`core.orgProject.links.*`) over its catalog, the W5 workspace
 * records and its Git reader. The daemon is the one writer of
 * `org-project-links.json`. There is no in-process fallback: a daemon outage
 * answers `unknown`, and a decision is refused.
 */

/** The daemon's catalog and request port serve every platform. */
export const DAEMON_ORG_PROJECT_LINKS_PLATFORMS = {
  darwin: true,
  linux: true,
  win32: true,
} as const;

export type OrgProjectRelationshipResolution =
  | { status: 'resolved'; links: OrgProjectRelationship[] }
  | { status: 'unknown'; reason: OrgProjectLinksUnknownReason }
  | { status: 'ineligible' };

type Session = ElectronDaemonSession<ElectronDaemonClient>;
let opened: Promise<Session> | null = null;

function session(): Promise<Session> {
  opened ??= (async (): Promise<Session> => {
    const { authorityId } = await getElectronDaemonFilesContext();
    const caller: CanopyCallerDescriptor = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-main:org-project-links',
      authorityId,
      interfaceKind: 'desktop',
      grants: [
        CORE_ORG_PROJECT_LINKS_GRANTS.read,
        CORE_ORG_PROJECT_LINKS_GRANTS.write,
      ],
    };
    const next = await getElectronDaemonConnections().get(
      caller,
      new AbortController().signal,
    );
    next.signal.addEventListener('abort', () => {
      if (opened === pending) opened = null;
    });
    return next;
  })();
  const pending = opened;
  pending.catch(() => {
    if (opened === pending) opened = null;
  });
  return pending;
}

/** The daemon's answer, or `catalog-unavailable` when the daemon can't answer. */
async function list(params: {
  organizationId?: string;
  includeDismissed?: boolean;
}): Promise<CoreOrgProjectLinksListResult> {
  if (!organizationProjectsAvailable()) return { status: 'ineligible' };
  if (getElectronDaemonHealth().isLatched())
    return { status: 'unknown', reason: 'catalog-unavailable' };
  try {
    return await (
      await session()
    ).client.query('core.orgProject.links.list', params);
  } catch {
    return { status: 'unknown', reason: 'catalog-unavailable' };
  }
}

function copyLinks(
  result: CoreOrgProjectLinksListResult,
): OrgProjectRelationshipResolution {
  return result.status === 'resolved'
    ? {
        status: 'resolved',
        links: result.links.map(({ projectId, personalWorkspaceId }) => ({
          projectId,
          personalWorkspaceId,
        })),
      }
    : result;
}

export async function resolveOrgProjectRelationships(
  organizationId: string,
): Promise<OrgProjectRelationshipResolution> {
  return copyLinks(await list({ organizationId }));
}

/** This response is desktop-only; never add it to a catalog/Portal snapshot. */
export async function listOrgProjectRelationships(): Promise<OrgProjectLinksListResult> {
  const result = copyLinks(await list({}));
  return result.status === 'ineligible'
    ? { status: 'resolved', links: [] }
    : result;
}

export async function decideOrgProjectRelationship(
  request: OrgProjectLinksDecideRequest,
): Promise<OrgProjectDeepLinkOpenEvent | null> {
  if (!organizationProjectsAvailable() || getElectronDaemonHealth().isLatched())
    throw new Error('Project not available');
  try {
    return await (
      await session()
    ).client.instruction('core.orgProject.links.decide', {
      projectId: request.projectId,
      personalWorkspaceId: request.personalWorkspaceId,
      decision: request.decision,
    });
  } catch {
    throw new Error('Project not available');
  }
}

/** Setup keeps a fresh directory even after the member dismisses the notice. */
export async function hasPersonalOrgProjectRelationship(
  projectId: string,
): Promise<boolean> {
  const result = await list({ includeDismissed: true });
  return (
    result.status === 'resolved' &&
    result.links.some(
      (relationship): boolean => relationship.projectId === projectId,
    )
  );
}
