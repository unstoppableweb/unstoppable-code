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

/** Better Auth provider id of a GitHub sign-in account. */
const GITHUB_PROVIDER_ID = 'github';

const SOCIAL_PROVIDERS: ReadonlySet<string> = new Set(SOCIAL_PROVIDER_IDS);

/**
 * Whether `providerId` can still sign the user in on this server. A Google,
 * GitHub or Apple account counts only while that provider is configured:
 * an unconfigured provider has no sign-in route (CAN-7959), so it must not be
 * the method that lets the user remove their last working one. Every other
 * source counts as before. A stored password counts only while email and
 * password sign-in is on for the user (CAN-8123): with it off, the password
 * cannot sign them in either.
 */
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
  /**
   * Whether email and password sign-in is on for this user. Required so every
   * caller passes the real flag: with it off, a stored password is not a
   * usable remaining method.
   */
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

      // REG-3020: unlinking a GitHub sign-in account fences GitHub for cloud
      // atomically with the removal: generation advanced (in-flight Connect,
      // sync and callbacks are superseded), consent DISCONNECTED and any
      // pending install nonce cleared. The removal never commits without it.
      // Any GitHub account counts, even with another one still linked: the
      // user reconnects explicitly. Other providers leave Cloud Git untouched.
      if (account.providerId === GITHUB_PROVIDER_ID) {
        await writeGitHubCloudDisconnect(tx, input.userId);
      }

      return { status: 'removed' };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}
