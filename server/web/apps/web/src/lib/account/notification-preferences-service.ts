import type {
  AccountNotificationPreferences,
  AccountNotificationPreferencesPatch,
  ArtifactShareEmailPreference,
} from '@canopy/protocol/account-notifications';
import { prisma } from '@/lib/prisma';

/**
 * Account notification preferences, shared by the session route
 * (`/api/account/notification-preferences`) and the desktop bearer route
 * (`/api/v1/account/notification-preferences`).
 */
export type NotificationPreferences = AccountNotificationPreferences;

const PREFERENCES_SELECT = {
  pushEnabled: true,
  installUpdateEmailsEnabled: true,
} as const;

export async function getNotificationPreferences(user: {
  id: number;
}): Promise<NotificationPreferences> {
  const row = await prisma.user.findUnique({
    where: { id: user.id },
    select: PREFERENCES_SELECT,
  });
  // Both columns default to on, matching the column defaults.
  return {
    pushEnabled: row?.pushEnabled ?? true,
    installUpdateEmailsEnabled: row?.installUpdateEmailsEnabled ?? true,
  };
}

/** Apply a partial update. Fields absent from `patch` keep their value. */
export async function updateNotificationPreferences(
  user: { id: number },
  patch: AccountNotificationPreferencesPatch,
): Promise<NotificationPreferences> {
  const row = await prisma.user.update({
    where: { id: user.id },
    data: {
      ...(patch.pushEnabled === undefined
        ? {}
        : { pushEnabled: patch.pushEnabled }),
      ...(patch.installUpdateEmailsEnabled === undefined
        ? {}
        : { installUpdateEmailsEnabled: patch.installUpdateEmailsEnabled }),
    },
    select: PREFERENCES_SELECT,
  });
  return {
    pushEnabled: row.pushEnabled,
    installUpdateEmailsEnabled: row.installUpdateEmailsEnabled,
  };
}

/**
 * "Artifacts shared with me" emails, a separate resource from the combined
 * preferences above so that response keeps exactly its two fields (shipped
 * desktops parse it strictly).
 */
export async function getArtifactShareEmailPreference(user: {
  id: number;
}): Promise<ArtifactShareEmailPreference> {
  const row = await prisma.user.findUnique({
    where: { id: user.id },
    select: { artifactShareEmailsEnabled: true },
  });
  // Defaults to on, matching the column default.
  return { enabled: row?.artifactShareEmailsEnabled ?? true };
}

export async function setArtifactShareEmailPreference(
  user: { id: number },
  enabled: boolean,
): Promise<ArtifactShareEmailPreference> {
  const row = await prisma.user.update({
    where: { id: user.id },
    data: { artifactShareEmailsEnabled: enabled },
    select: { artifactShareEmailsEnabled: true },
  });
  return { enabled: row.artifactShareEmailsEnabled };
}
