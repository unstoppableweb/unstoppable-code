import { APIError } from 'better-auth/api';
import { resolveOAuthLinkEmail } from './auth/email-identity';
import { prisma } from './prisma';

interface AppleEmailVerificationProfile {
  email?: string;
  email_verified?: boolean | string;
}

export async function mapAppleProfileToUser(
  profile: AppleEmailVerificationProfile,
): Promise<{ email?: string }> {
  const emailVerified =
    profile.email_verified === true || profile.email_verified === 'true';

  if (!emailVerified) {
    throw new APIError('BAD_REQUEST', {
      message: 'Apple login requires a verified email address.',
    });
  }

  if (!profile.email) return {};
  return { email: await resolveOAuthLinkEmail(prisma, profile.email) };
}
