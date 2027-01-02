import type { SettingsWriteObserver } from './account-organization-settings';
import { ORGANIZATION_SETTINGS_OPERATIONS } from '@canopy/protocol/settings/operations-organization';
import { isDesktopPostHogOperationCaptureEnabled } from '@canopy/desktop-instrumentation/node';
import {
  recordInviteAcceptTelemetry,
  recordInviteSendTelemetry,
  recordOrganizationCreateTelemetry,
} from '../lib/desktop-telemetry';

export function createInvitationSettingsWriteObserver(): SettingsWriteObserver {
  const accepted = new Map<string, number>();
  return (name, input, result, accountId): void => {
    try {
      if (!isDesktopPostHogOperationCaptureEnabled()) return;
      if (name === 'organization.create') {
        recordOrganizationCreateTelemetry({
          creationMethod: 'create',
          inviteIncluded: false,
          projectCount: 0,
        });
      } else if (name === 'organization.members.invite') {
        const parsed =
          ORGANIZATION_SETTINGS_OPERATIONS[name].result.safeParse(result);
        if (!parsed.success) return;
        const invite = parsed.data;
        const delivery =
          invite.delivery ??
          (invite.emailDeferred
            ? 'deferred-for-payment'
            : invite.emailSuppressed
              ? 'email-suppressed'
              : undefined);
        recordInviteSendTelemetry({
          inviteType: 'organization',
          inviteId: invite.id,
          recipientKind: 'email',
          sendSurface: 'members_tab',
          ...(delivery === undefined ? {} : { delivery }),
        });
      } else if (name === 'organization.invitations.respond') {
        const parsed =
          ORGANIZATION_SETTINGS_OPERATIONS[name].input.safeParse(input);
        if (!parsed.success || parsed.data.action !== 'accept') return;
        const time = Date.now();
        for (const [key, expiresAt] of Array.from(accepted))
          if (expiresAt <= time) accepted.delete(key);
        const key = JSON.stringify([accountId, parsed.data.inviteId]);
        if (accepted.has(key)) return;
        accepted.set(key, time + 86_400_000);
        if (accepted.size > 500) {
          const first = accepted.keys().next();
          if (!first.done) accepted.delete(first.value);
        }
        recordInviteAcceptTelemetry({
          inviteType: 'organization',
          inviteId: parsed.data.inviteId,
          acceptSurface: 'desktop_switcher',
        });
      }
    } catch {}
  };
}
