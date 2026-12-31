import {
  authSourceLabel,
  CREDENTIAL_PROVIDER_ID,
  type AuthSourcesResponse,
} from '@/lib/account-api-contracts';
import {
  configuredSocialProviders,
  SOCIAL_PROVIDER_IDS,
} from '@/lib/config/social-provider-settings';
import { writeGitHubCloudDisconnect } from '@/lib/github/cloud-connection-store';
import { prisma } from '@/lib/prisma';
import { Prisma } from '../../../generated/client';

const GITHUB_PROVIDER_ID = 'github';

const SOCIAL_PROVIDERS: ReadonlySet<string> = new Set(SOCIAL_PROVIDER_IDS);

function signInUsableFilter(options: {
  emailPasswordAuthEnabled: boolean;
}): (account: { providerId: string }) => boolean {
  const configured: ReadonlySet<string> = new Set(configuredSocialProviders());
  return (account) => {
    if (account.providerId === CREDENTIAL_PROVIDER_ID) {
      return options.emailPasswordAuthEnabled;
    }
    return (
      !SOCIAL_PROVIDERS.has(account.providerId) ||
      configured.has(account.providerId)
    );
  };
}

interface AccountSourceRow {
  id: number;
  providerId: string;
  accountId: string;
  password: string | null;
  createdAt: Date;
}

interface AccountSourcesUser {
  id: number;
  name: string;
  email: string;
  twoFactorEnabled: boolean;
}

export type RemoveAuthSourceResult =
  | { status: 'removed' }
  | { status: 'last-source' }
  | { status: 'not-found' };

function isVisibleAuthSource(account: {
  providerId: string;
  password: string | null;
}): boolean {
  return (
    account.providerId !== CREDENTIAL_PROVIDER_ID || account.password !== null
  );
}

export async function listAuthSourcesForUser(
  user: AccountSourcesUser,
  options: { emailPasswordAuthEnabled?: boolean } = {},
): Promise<AuthSourcesResponse> {
  const accounts = (
    await prisma.account.findMany({
      where: { userId: user.id },
      orderBy: { createdAt: 'asc' },
    })
  )
    .filter(isVisibleAuthSource)
    .filter(
      (account) =>
        options.emailPasswordAuthEnabled !== false ||
        account.providerId !== CREDENTIAL_PROVIDER_ID,
    );
  const usable = signInUsableFilter({
    emailPasswordAuthEnabled: options.emailPasswordAuthEnabled !== false,
  });

  return {
    user: {
      name: user.name,
      email: user.email,
      twoFactorEnabled: user.twoFactorEnabled,
    },
    sources: accounts.map((account) => ({
      providerId: account.providerId,
      accountId: account.accountId,
      label: authSourceLabel(account.providerId),
      linkedAt: account.createdAt.toISOString(),
      canUnlink: accounts.some((other) => other !== account && usable(other)),
    })),
  };
}

export async function removeAuthSourceForUser(input: {
  userId: number;
  providerId: string;
  accountId: string | null;
  emailPasswordAuthEnabled: boolean;
}): Promise<RemoveAuthSourceResult> {
  return prisma.$transaction(
    async (tx) => {
      const accounts: AccountSourceRow[] = await tx.account.findMany({
        where: { userId: input.userId },
      });
      const visibleAccounts = accounts.filter(isVisibleAuthSource);

      if (visibleAccounts.length <= 1) {
        return { status: 'last-source' };
      }

      const account = visibleAccounts.find((candidate) => {
        if (candidate.providerId !== input.providerId) return false;
        return (
          input.accountId === null || candidate.accountId === input.accountId
        );
      });

      if (!account) {
        return { status: 'not-found' };
      }

      const usable = signInUsableFilter({
        emailPasswordAuthEnabled: input.emailPasswordAuthEnabled,
      });
      if (
        !visibleAccounts.some(
          (other) => other.id !== account.id && usable(other),
        )
      ) {
        return { status: 'last-source' };
      }

      await tx.account.delete({
        where: { id: account.id },
      });

      if (account.providerId === GITHUB_PROVIDER_ID) {
        await writeGitHubCloudDisconnect(tx, input.userId);
      }

      return { status: 'removed' };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}
