import type {
  organizationInviteStatusViaSession as InviteStatus,
  sendOrganizationInviteViaSession as SendInvite,
  upgradePersonalOrganizationViaSession as Upgrade,
} from './organization-operations';

// Team creation and invitations run only from the team dialogs, so the
// clients load these transports on first use, not with every route.

export async function upgradePersonalOrganizationViaSession(
  ...args: Parameters<typeof Upgrade>
): ReturnType<typeof Upgrade> {
  const operations = await import('./organization-operations');
  return operations.upgradePersonalOrganizationViaSession(...args);
}

export async function sendOrganizationInviteViaSession(
  ...args: Parameters<typeof SendInvite>
): ReturnType<typeof SendInvite> {
  const operations = await import('./organization-operations');
  return operations.sendOrganizationInviteViaSession(...args);
}

export async function organizationInviteStatusViaSession(
  ...args: Parameters<typeof InviteStatus>
): ReturnType<typeof InviteStatus> {
  const operations = await import('./organization-operations');
  return operations.organizationInviteStatusViaSession(...args);
}
