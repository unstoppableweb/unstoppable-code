import type {
  AccountNotificationPreferences,
  AccountNotificationPreferencesPatch,
  ArtifactShareEmailPreference,
  DecisionAlertsPreference,
} from '@canopy/protocol/account-notifications';
import { prisma } from '@/lib/prisma';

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
  return {
    pushEnabled: row?.pushEnabled ?? true,
    installUpdateEmailsEnabled: row?.installUpdateEmailsEnabled ?? true,
  };
}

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

export async function getArtifactShareEmailPreference(user: {
  id: number;
}): Promise<ArtifactShareEmailPreference> {
  const row = await prisma.user.findUnique({
    where: { id: user.id },
    select: { artifactShareEmailsEnabled: true },
  });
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

export async function getDecisionAlertsPreference(user: {
  id: number;
}): Promise<DecisionAlertsPreference> {
  const row = await prisma.user.findUnique({
    where: { id: user.id },
    select: { decisionAlertsEnabled: true },
  });
  return { enabled: row?.decisionAlertsEnabled ?? true };
}

export async function setDecisionAlertsPreference(
  user: { id: number },
  enabled: boolean,
): Promise<DecisionAlertsPreference> {
  const row = await prisma.user.update({
    where: { id: user.id },
    data: { decisionAlertsEnabled: enabled },
    select: { decisionAlertsEnabled: true },
  });
  return { enabled: row.decisionAlertsEnabled };
}
