import { randomUUID } from 'node:crypto';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import { getCanopyCloudCredentials } from '../lib/canopy-cloud-account-store';
import { getWorkspaceContextService } from '../lib/workspace-context-service';
import { listDaemonPersonalProjects } from '../lib/daemon-personal-upgrade-route';
import { startPersonalUpgradeHostBridge } from '../lib/daemon-personal-upgrade-conversion-route';
import { getOrgProjectMigrationPassesFilePath } from '../lib/paths';
import { createOrgProjectMigrationPassStore } from '../lib/org-project-migration-passes';
import {
  createPersonalOrganizationUpgradeService,
  type UpgradeIdentity,
  type PersonalOrganizationUpgradeService,
} from './personal-organization-upgrade';
import {
  personalOrganizationUpgradeCredentials,
  promotePersonalOrganization,
  inviteToOrganization,
  readOrganizationInvitationStatus,
} from '../canopy-cloud/personal-organization-upgrade';
import { reprobeAndApplyCanopyCloudEnforcedSettings } from '../ipc/settings';
import { sendToAllWindows } from '../lib/window-send';
import {
  recordInviteSendTelemetry,
  recordOrganizationCreateTelemetry,
} from '../lib/desktop-telemetry';

let service:
  | ReturnType<typeof createPersonalOrganizationUpgradeService>
  | undefined;

async function identity(): Promise<UpgradeIdentity> {
  const context = getWorkspaceContextService();
  const epoch = context.accountEpoch();
  const credentials = await getCanopyCloudCredentials();
  const accountId = credentials.account?.id;
  if (!accountId || context.accountEpoch() !== epoch)
    throw new Error('account-changed');
  return {
    accountId,
    epoch,
    credentials: await personalOrganizationUpgradeCredentials(accountId),
  };
}

export function getPersonalOrganizationUpgradeService(): PersonalOrganizationUpgradeService {
  service ??= createPersonalOrganizationUpgradeService({
    identity,
    previewProjects: listDaemonPersonalProjects,
    promote: (request, captured) =>
      promotePersonalOrganization(request, captured.credentials),
    onPromotion: (result) => {
      if (!result.alreadyUpgraded)
        recordOrganizationCreateTelemetry({
          creationMethod: 'promote_personal',
          inviteIncluded: false,
          projectCount: 0,
        });
    },
    suppress: async (organizationId) => {
      const now = new Date().toISOString();
      await createOrgProjectMigrationPassStore(
        getOrgProjectMigrationPassesFilePath,
      ).update((file) => ({
        ...file,
        organizations: {
          ...file.organizations,
          [organizationId]: {
            ...file.organizations[organizationId],
            startedAt: file.organizations[organizationId]?.startedAt ?? now,
            eligibleWorkspaceIds:
              file.organizations[organizationId]?.eligibleWorkspaceIds ?? [],
            completedAt: now,
          },
        },
      }));
    },
    async refreshAccount(captured) {
      const before = await identity();
      if (
        before.accountId !== captured.accountId ||
        before.epoch !== captured.epoch
      )
        throw new Error('account-changed');
      await reprobeAndApplyCanopyCloudEnforcedSettings();
      await getWorkspaceContextService().whenIdle();
      const after = await identity();
      // This refresh may publish one same-account event; any further epoch is external.
      if (
        after.accountId !== before.accountId ||
        after.credentials.apiKey !== before.credentials.apiKey ||
        after.epoch < before.epoch ||
        after.epoch > before.epoch + 1
      )
        throw new Error('account-changed');
      return after;
    },
    async switchContext(organizationId) {
      await getWorkspaceContextService().whenIdle();
      await getWorkspaceContextService().setContext({
        kind: 'organization',
        organizationId,
      });
      sendToAllWindows(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, {
        requestId: randomUUID(),
      });
    },
    invite: (organizationId, request, captured) =>
      inviteToOrganization(organizationId, request, captured.credentials),
    onInvite: (result) =>
      recordInviteSendTelemetry({
        inviteType: 'organization',
        inviteId: result.inviteId,
        recipientKind: 'email',
        sendSurface: 'invite_dialog',
        delivery: result.status,
      }),
    inviteStatus: (organizationId, email, captured) =>
      readOrganizationInvitationStatus(
        organizationId,
        email,
        captured.credentials,
      ),
  });
  return service;
}

/**
 * Attaches Electron main's peer host responder bridge for daemon-owned
 * personal-upgrade conversion and startup recovery (CAN-9912 L6).
 * Core-daemon itself owns `<data>/personal-organization-upgrade.json` and
 * runs `resume()` on startup and context/account changes.
 */
export function startPersonalOrganizationUpgradeRecovery(): void {
  const context = getWorkspaceContextService();
  const attach = (): void => {
    void context.whenIdle().then(() => {
      startPersonalUpgradeHostBridge();
    });
  };
  context.subscribe(attach);
  attach();
}
