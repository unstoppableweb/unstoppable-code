import type { DesktopOrgProjectDeepLink } from '@canopy/protocol';
import type { OrgProjectDeepLinkOpenEvent } from '@canopy/protocol/org-projects';
import { getCanopyCloudCredentials } from '../lib/canopy-cloud-account-store';
import { getWorkspaceContextService } from '../lib/workspace-context-service';
import { readAllSidebarItems } from '../lib/sidebar-items';
import { getOrgProjectCatalogService } from '../services/org-project-catalog-service';
import { openOrgProjectDeepLink } from './org-project-deep-link';
import { organizationProjectsAvailable } from '../local-only/hosted-features';

let pending: Promise<void> = Promise.resolve();

export type OrgProjectDeepLinkSender = (
  event: OrgProjectDeepLinkOpenEvent,
) => boolean;

let sender: OrgProjectDeepLinkSender | null = null;
let undelivered: OrgProjectDeepLinkOpenEvent | null = null;

function flush(): void {
  if (sender === null || undelivered === null) return;
  const event = undelivered;
  if (sender(event) && undelivered === event) undelivered = null;
}

export function setOrgProjectDeepLinkSender(
  next: OrgProjectDeepLinkSender,
): void {
  sender = next;
  flush();
}

export function flushPendingOrgProjectDeepLink(): void {
  flush();
}

function send(event: OrgProjectDeepLinkOpenEvent): void {
  undelivered = event;
  flush();
}

export function handleOrgProjectDeepLink(
  link: DesktopOrgProjectDeepLink,
): void {
  pending = pending
    .then(() =>
      openOrgProjectDeepLink(link.projectId, link.organizationId, {
        accountId: async (): Promise<string> =>
          (await getCanopyCloudCredentials()).account?.id ?? '',
        accountEpoch: (): number => getWorkspaceContextService().accountEpoch(),
        enabled: (): boolean => organizationProjectsAvailable(),
        projects: async (organizationId) => {
          const snapshot = await getOrgProjectCatalogService().refresh(
            { kind: 'organization', organizationId },
            { force: true },
          );
          return snapshot.error === null &&
            snapshot.context === `org:${organizationId}`
            ? snapshot.projects
            : [];
        },
        workspaceId: async (
          organizationId,
          projectId,
        ): Promise<string | null> => {
          const { items } = await readAllSidebarItems();
          return (
            items.find(
              (item) =>
                item.owner?.type === 'organization' &&
                item.owner.organizationId === organizationId &&
                item.owner.projectId === projectId,
            )?.id ?? null
          );
        },
        switchContext: async (organizationId): Promise<void> => {
          await getWorkspaceContextService().setContext({
            kind: 'organization',
            organizationId,
          });
        },
        deliver: (target): void => send({ ok: true, ...target }),
        unavailable: (): void => send({ ok: false }),
      }),
    )
    .catch((): void => send({ ok: false }));
}
