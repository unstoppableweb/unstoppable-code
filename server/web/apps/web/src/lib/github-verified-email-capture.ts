import { fetchGithubVerifiedEmails } from './github-emails';
import { loggerFor } from './logger';
import {
  readStoredOAuthToken,
  type OAuthTokenHookContext,
} from './oauth-token-encryption';
import { prisma } from './prisma';

/**
 * Best-effort capture of every verified email a GitHub account owns. Runs from
 * Better Auth's account create/update hooks while the OAuth token is fresh (the
 * GitHub-App user token expires after ~8h), so invite matching can later succeed
 * for any verified address the user owns, not just their GitHub primary.
 *
 * Re-syncs on every call: prunes captured `github` rows no longer in the freshly
 * fetched set (so an email removed from GitHub stops authorizing invites) and
 * upserts the current set in a single transaction.
 *
 * The account row carries the token as stored (plaintext or Better Auth
 * ciphertext), so it is read through the tolerant OAuth token reader. Only
 * `github` accounts reach the GitHub API.
 *
 * Never throws: a failed fetch must not break sign-in.
 */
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
    // Best-effort: capturing verified emails must never block sign-in.
    logger.warn('Failed to capture GitHub verified emails', { error });
  }
}
