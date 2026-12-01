import type { BetterAuthPlugin } from 'better-auth';
import { emailAuthRequestState } from './email-auth-request-state';
import {
  createAuthEndpoint,
  createAuthMiddleware,
  getSessionFromCtx,
  APIError,
} from 'better-auth/api';
import { twoFactor } from 'better-auth/plugins';
import {
  getCurrentAdapter,
  runWithTransaction,
} from '@better-auth/core/context';
import { prismaAdapter } from 'better-auth/adapters/prisma';
import type { DBAdapter } from '@better-auth/core/db/adapter';
import { prisma } from '@/lib/prisma';
import { lockAuthEmail } from './security-state';

/** Serialize factor consumption with reset and OAuth credential invalidation. */
async function verifyAtomically<T>(
  ctx: Parameters<typeof getSessionFromCtx>[0],
  callback: (adapter: DBAdapter) => Promise<T>,
): Promise<T> {
  const session = await getSessionFromCtx(ctx, { disableCookieCache: true });
  const cookie = ctx.context.createAuthCookie('two_factor');
  const challenge = await ctx.getSignedCookie(cookie.name, ctx.context.secret);
  const proof = challenge
    ? await prisma.verification.findFirst({
        where: { identifier: challenge, expiresAt: { gt: new Date() } },
      })
    : null;
  const userId = Number(session?.user.id ?? proof?.value);
  if (!Number.isSafeInteger(userId) || userId <= 0)
    throw new APIError('UNAUTHORIZED', {
      message: 'Invalid two-factor challenge',
    });
  const transactionAdapter: DBAdapter = {
    ...ctx.context.adapter,
    transaction: (verify) =>
      prisma.$transaction(
        async (tx) => {
          const user = await tx.user.findUnique({ where: { id: userId } });
          if (!user || user.isServiceAccount || user.isAnonymous)
            throw new APIError('UNAUTHORIZED', {
              message: 'Invalid two-factor challenge',
            });
          await lockAuthEmail(tx, user.email);
          if (challenge && !session) {
            const current = await tx.verification.findFirst({
              where: {
                identifier: challenge,
                value: String(userId),
                expiresAt: { gt: new Date() },
              },
            });
            if (!current)
              throw new APIError('UNAUTHORIZED', {
                message: 'Invalid two-factor challenge',
              });
          } else if (session) {
            const current = await tx.session.findFirst({
              where: {
                token: session.session.token,
                userId,
                expiresAt: { gt: new Date() },
              },
            });
            if (!current)
              throw new APIError('UNAUTHORIZED', {
                message: 'Invalid two-factor session',
              });
          }
          const adapter = prismaAdapter(tx, { provider: 'postgresql' })(
            ctx.context.options,
          );
          return verify(adapter);
        },
        { timeout: 15_000 },
      ),
  };
  // Better Auth 1.7 consumes challenges in runWithTransaction. Establish the
  // transaction here so those nested operations join the locked adapter and
  // after-commit hooks run only after Prisma commits.
  const outcome = await runWithTransaction(transactionAdapter, async () => {
    try {
      return {
        value: await callback({
          ...(await getCurrentAdapter(transactionAdapter)),
          transaction: transactionAdapter.transaction,
        }),
      };
    } catch (error) {
      if (
        error instanceof APIError &&
        [
          'INVALID_CODE',
          'INVALID_BACKUP_CODE',
          'TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE',
          'OTP_HAS_EXPIRED',
        ].includes(error.body?.code ?? '')
      ) {
        // These rejected proofs persist counters or retire exhausted codes.
        // Throw only after commit; unexpected failures must still roll back.
        return { error };
      }
      throw error;
    }
  });
  if ('error' in outcome) throw outcome.error;
  return outcome.value;
}

export function credentialTwoFactorPlugin() {
  const plugin = twoFactor({
    issuer: 'Canopy',
    twoFactorTable: 'userTwoFactor',
    allowPasswordless: true,
    twoFactorCookieMaxAge: 600,
    trustDeviceMaxAge: 60 * 60 * 24 * 30,
    backupCodeOptions: { storeBackupCodes: 'encrypted' },
  });
  const { verifyTOTP, verifyTwoFactorOTP, verifyBackupCode } = plugin.endpoints;
  return {
    ...plugin,
    hooks: {
      ...plugin.hooks,
      after: [
        {
          matcher: (ctx: { path?: string }) =>
            ctx.path?.startsWith('/two-factor/verify-') === true,
          handler: createAuthMiddleware(async (ctx) => {
            const state = await emailAuthRequestState.get();
            for (const cookie of state.factorResponseCookies ?? [])
              ctx.responseHeaders.append('set-cookie', cookie);
          }),
        },
        ...plugin.hooks.after,
      ],
    },
    endpoints: {
      ...plugin.endpoints,
      verifyTOTP: createAuthEndpoint(
        verifyTOTP.path,
        verifyTOTP.options,
        async (ctx) =>
          verifyAtomically(ctx, async (adapter) => {
            const originalAdapter = ctx.context.adapter;
            ctx.context.adapter = adapter;
            try {
              const result = await verifyTOTP({
                ...ctx,
                context: ctx.context,
                asResponse: false,
                returnHeaders: true,
                returnStatus: false,
              });
              const state = await emailAuthRequestState.get();
              state.factorResponseCookies = result.headers.getSetCookie();
              return result.response;
            } finally {
              ctx.context.adapter = originalAdapter;
            }
          }),
      ),
      verifyTwoFactorOTP: createAuthEndpoint(
        verifyTwoFactorOTP.path,
        verifyTwoFactorOTP.options,
        async (ctx) =>
          verifyAtomically(ctx, async (adapter) => {
            const originalAdapter = ctx.context.adapter;
            ctx.context.adapter = adapter;
            try {
              const result = await verifyTwoFactorOTP({
                ...ctx,
                context: ctx.context,
                asResponse: false,
                returnHeaders: true,
                returnStatus: false,
              });
              const state = await emailAuthRequestState.get();
              state.factorResponseCookies = result.headers.getSetCookie();
              return result.response;
            } finally {
              ctx.context.adapter = originalAdapter;
            }
          }),
      ),
      verifyBackupCode: createAuthEndpoint(
        verifyBackupCode.path,
        verifyBackupCode.options,
        async (ctx) =>
          verifyAtomically(ctx, async (adapter) => {
            const originalAdapter = ctx.context.adapter;
            ctx.context.adapter = adapter;
            try {
              const result = await verifyBackupCode({
                ...ctx,
                context: ctx.context,
                asResponse: false,
                returnHeaders: true,
                returnStatus: false,
              });
              const state = await emailAuthRequestState.get();
              state.factorResponseCookies = result.headers.getSetCookie();
              return result.response;
            } finally {
              ctx.context.adapter = originalAdapter;
            }
          }),
      ),
    },
  } satisfies BetterAuthPlugin;
}
