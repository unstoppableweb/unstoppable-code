import { APIError } from 'better-auth/api';
import { resolveOAuthLinkEmail } from './auth/email-identity';
import { prisma } from './prisma';

/**
 * Runtime shape of the Apple identity-token profile fields this guard reads.
 *
 * Better Auth's `AppleProfile` type optimistically narrows `email_verified` to
 * `true | "true"`, but at runtime Apple can send `false` or the string
 * `"false"` — the claim is unverified for "Sign in with Apple at Work & School"
 * managed Apple IDs. We accept the wider runtime type so the check below is
 * genuinely reachable.
 */
interface AppleEmailVerificationProfile {
  email?: string;
  email_verified?: boolean | string;
}

/**
 * `mapProfileToUser` guard for the native "Sign in with Apple" provider.
 *
 * Better Auth only enforces `emailVerified` when *linking* an incoming provider
 * into an existing user (`handleOAuthUserInfo` in
 * `better-auth/oauth2/link-account`); it never checks it when *creating* a new
 * user. Without this guard, an unverified Apple email could seed a brand-new
 * account that a later verified google/github sign-in would implicitly link
 * into (account pre-hijacking) — the same vector we already close for the
 * `credential` path by keeping anonymous email/password sign-up disabled.
 *
 * Keeping `'apple'` out of `trustedProviders` only protects the
 * Apple-links-into-existing-user direction; it does nothing for the
 * Apple-creates-the-account direction, so we reject the sign-in here unless
 * Apple asserts the email as verified. Apple sends the claim as a boolean or
 * the string `"true"`/`"false"`.
 *
 * On the verified path, returns the email resolved for OAuth linking (a
 * Google-hosted alias of an existing account maps to its stored address), or
 * no overrides when Apple sent no email. Throwing an `APIError` fails the
 * sign-in closed with a `400` before any user row is created.
 */
export async function mapAppleProfileToUser(
  profile: AppleEmailVerificationProfile,
): Promise<{ email?: string }> {
  const emailVerified =
    profile.email_verified === true || profile.email_verified === 'true';

  if (!emailVerified) {
    throw new APIError('BAD_REQUEST', {
      message: 'Apple sign-in requires a verified email address.',
    });
  }

  if (!profile.email) return {};
  return { email: await resolveOAuthLinkEmail(prisma, profile.email) };
}
