import { fetchGithubVerifiedEmails } from './github-emails';
import { loggerFor } from './logger';
import {
  readStoredOAuthToken,
  type OAuthTokenHookContext,
} from './oauth-token-encryption';
import { prisma } from './prisma';

const logger = loggerFor('github-verified-email-capture');

export async function captureGithubVerifiedEmails(
  account: {
    providerId: string;
    accessToken?: string | null;
    userId: string | number;
  },
  hookContext: OAuthTokenHookContext | null,
): Promise<void> {
  try {
    if (account.providerId !== 'github') {
      return;
    }
    if (!account.accessToken) {
      return;
    }
    const userId = Number(account.userId);
    if (!Number.isInteger(userId)) {
      return;
    }
    const accessToken = await readStoredOAuthToken(
      account.accessToken,
      hookContext,
    );
    if (!accessToken) {
      return;
    }

    const emails = await fetchGithubVerifiedEmails(accessToken);
    const verifiedAt = new Date();
    const deleteStaleGithubEmailsWhere =
      emails.length > 0
        ? { userId, provider: 'github', email: { notIn: emails } }
        : { userId, provider: 'github' };

    await prisma.$transaction([
      prisma.userVerifiedEmail.deleteMany({
        where: deleteStaleGithubEmailsWhere,
      }),
      ...emails.map((email) =>
        prisma.userVerifiedEmail.upsert({
          where: { userId_email: { userId, email } },
          create: { userId, email, provider: 'github', verifiedAt },
          update: { verifiedAt },
        }),
      ),
    ]);
  } catch (error) {
    logger.warn('Failed to capture GitHub verified emails', { error });
  }
}
