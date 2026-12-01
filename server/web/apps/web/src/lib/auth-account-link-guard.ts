import {
  SSO_SERVER_PROVIDER_ID,
  UD_PROVIDER_ID,
} from './account-api-contracts';
import { deferCredentialSignup } from './auth/signup-completion';
import type { BetterAuthOptions } from 'better-auth';
import { APIError } from 'better-auth/api';
import {
  getCurrentAuthContext,
  hasRequestState,
} from '@better-auth/core/context';
import { prismaAdapter } from 'better-auth/adapters/prisma';
import type { DBAdapter } from '@better-auth/core/db/adapter';
import type { Prisma } from '../../generated/client';
import { prisma } from './prisma';
import { invalidateCredentialChallenges } from './auth/email-otp-delivery';
import { lockAuthEmail } from './auth/security-state';
import { emailAuthRequestState } from './auth/email-auth-request-state';

/** Permit pending credentials to recover only through verified same-email proof. */
export const validatePendingCredentialOAuthLink: NonNullable<
  NonNullable<BetterAuthOptions['user']>['validateUserInfo']
> = async ({ user, source }): Promise<void | { error: string }> => {
  if (source.action !== 'link-account') return;
  const local = await prisma.user.findUnique({
    where: { id: Number(user.id) },
    include: { accounts: { where: { providerId: 'credential' } } },
  });
  if (!local || local.emailVerified) return;
  if (
    local.isAnonymous ||
    local.isServiceAccount ||
    !local.accounts.some((account) => account.password) ||
    user.emailVerified !== true ||
    user.email?.toLowerCase() !== local.email.toLowerCase()
  ) {
    return { error: 'ACCOUNT_LINK_REQUIRES_VERIFIED_EMAIL' };
  }
};

/** The account insert and credential invalidation share one database commit. */
export function guardedAuthAdapter(options: BetterAuthOptions): DBAdapter {
  function build(tx?: Prisma.TransactionClient): DBAdapter {
    const base = prismaAdapter(tx ?? prisma, { provider: 'postgresql' })(
      options,
    );
    const adapter: DBAdapter = {
      ...base,
      transaction: async (callback) =>
        tx
          ? callback(adapter)
          : prisma.$transaction(
              async (transaction) => {
                const context = await getCurrentAuthContext();
                if (
                  context?.path === '/sign-up/email' &&
                  typeof context.body?.email === 'string'
                ) {
                  await lockAuthEmail(
                    transaction,
                    context.body.email.toLowerCase(),
                  );
                }
                return callback(build(transaction));
              },
              { timeout: 15_000 },
            ),
      create: async <T extends Record<string, unknown>, R = T>(input: {
        model: string;
        data: Omit<T, 'id'>;
        select?: string[];
        forceAllowId?: boolean;
      }): Promise<R> => {
        const credentialChallenge =
          input.model === 'verification' &&
          typeof input.data.identifier === 'string' &&
          (input.data.identifier.startsWith('2fa-') ||
            input.data.identifier.startsWith('trust-device-'));
        // The 2FA plugin creates its challenge after it removes the temporary
        // signin session. Revalidate proof under the same lock as reset so a
        // reset between those two writes cannot leave a stale-password proof.
        // Sessions minted outside a Better Auth request (the auth-link
        // consume route) carry no password proof, so there is none to check.
        if (
          (input.model === 'session' || credentialChallenge) &&
          (await hasRequestState())
        ) {
          const state = await emailAuthRequestState.get();
          if (state.userId && state.passwordHash) {
            const create = async (
              transaction: Prisma.TransactionClient,
            ): Promise<R> => {
              await lockAuthEmail(transaction, state.email ?? '');
              const credential = await transaction.account.findFirst({
                where: {
                  userId: state.userId,
                  providerId: 'credential',
                  password: state.passwordHash,
                },
              });
              if (!credential)
                throw new APIError('UNAUTHORIZED', {
                  code: 'INVALID_EMAIL_OR_PASSWORD',
                  message: 'Invalid email or password',
                });
              return prismaAdapter(transaction, { provider: 'postgresql' })(
                options,
              ).create<T, R>(input);
            };
            return tx ? create(tx) : prisma.$transaction(create);
          }
        }
        if (
          input.model === 'account' &&
          input.data.providerId === 'credential' &&
          tx
        ) {
          const context = await getCurrentAuthContext();
          const created = await base.create<T, R>(input);
          if (context?.path === '/sign-up/email')
            await deferCredentialSignup(
              Number(input.data.userId),
              context.headers,
              tx,
            );
          return created;
        }
        if (input.model !== 'account' || input.data.providerId === 'credential')
          return base.create<T, R>(input);
        const create = async (
          transaction: Prisma.TransactionClient,
        ): Promise<R> => {
          const userId = Number(input.data.userId);
          const user = await transaction.user.findUnique({
            where: { id: userId },
          });
          if (!user) throw new Error('Account user unavailable');
          await lockAuthEmail(transaction, user.email);
          const current = await transaction.user.findUnique({
            where: { id: userId },
          });
          const credential = await transaction.account.findFirst({
            where: { userId, providerId: 'credential' },
          });
          if (current && !current.emailVerified && credential) {
            const context = await getCurrentAuthContext();
            const path = context?.path ?? '';
            const provider = input.data.providerId;
            // These paths are reached only after Better Auth has validated
            // provider proof. Explicit linking of a different email is denied
            // for pending credential accounts rather than treating it as proof.
            if (
              !(
                path.startsWith('/callback/') ||
                path.startsWith('/oauth2/callback/') ||
                path === '/sign-in/social'
              ) ||
              ![
                'google',
                'github',
                'apple',
                SSO_SERVER_PROVIDER_ID,
                UD_PROVIDER_ID,
              ].includes(String(provider))
            ) {
              throw new APIError('FORBIDDEN', {
                code: 'ACCOUNT_LINK_REQUIRES_VERIFIED_EMAIL',
                message: 'Verify your email before linking this account',
              });
            }
            await transaction.account.deleteMany({
              where: { userId, providerId: 'credential' },
            });
            await invalidateCredentialChallenges(
              transaction,
              userId,
              current.email,
            );
            // OAuth's normal account-created hook now owns this signup. A
            // later reset must not replay the abandoned credential signup.
            await transaction.credentialSignupCompletion.deleteMany({
              where: { userId, completedAt: null },
            });
            await transaction.user.update({
              where: { id: userId },
              data: { emailVerified: true },
            });
          }
          return prismaAdapter(transaction, { provider: 'postgresql' })(
            options,
          ).create<T, R>(input);
        };
        return tx ? create(tx) : prisma.$transaction(create);
      },
    };
    return adapter;
  }
  return build();
}
