import 'server-only';
import {
  normalizeAccountDelegationSettings,
  type AccountDelegationSettings,
  type AccountDelegationSettingsUpdate,
} from '@canopy/protocol/settings/account-delegation';
import { prisma } from '@/lib/prisma';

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
