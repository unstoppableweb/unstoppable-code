import 'server-only';
import {
  normalizeAccountDelegationSettings,
  type AccountDelegationSettings,
  type AccountDelegationSettingsUpdate,
} from '@canopy/protocol/settings/account-delegation';
import { prisma } from '@/lib/prisma';

/**
 * Account → Delegation (CAN-7571): the owner's limits for delegates in
 * their cloud chats, read by the settings route and by every delegation
 * create, which sends them to Core as `limits`. They live on the user, so
 * one owner's choice covers every workspace they own, and only the owner's
 * own session changes them.
 */
const SELECT = {
  cloudDelegationMaxDepth: true,
  cloudDelegationMaxConcurrent: true,
} as const;

function settingsOf(
  row: {
    readonly cloudDelegationMaxDepth: number | null;
    readonly cloudDelegationMaxConcurrent: number | null;
  } | null,
): AccountDelegationSettings {
  return normalizeAccountDelegationSettings({
    maxDepth: row?.cloudDelegationMaxDepth,
    maxConcurrent: row?.cloudDelegationMaxConcurrent,
  });
}

export async function readAccountDelegationSettings(user: {
  readonly id: number;
}): Promise<AccountDelegationSettings> {
  return settingsOf(
    await prisma.user.findUnique({ where: { id: user.id }, select: SELECT }),
  );
}

export async function updateAccountDelegationSettings(
  user: { readonly id: number },
  update: AccountDelegationSettingsUpdate,
): Promise<AccountDelegationSettings> {
  return settingsOf(
    await prisma.user.update({
      where: { id: user.id },
      data: {
        ...(update.maxDepth === undefined
          ? {}
          : { cloudDelegationMaxDepth: update.maxDepth }),
        ...(update.maxConcurrent === undefined
          ? {}
          : { cloudDelegationMaxConcurrent: update.maxConcurrent }),
      },
      select: SELECT,
    }),
  );
}
