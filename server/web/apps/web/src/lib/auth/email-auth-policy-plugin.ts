import type { BetterAuthPlugin } from 'better-auth';
import {
  APIError,
  createAuthEndpoint,
  createAuthMiddleware,
  getSessionFromCtx,
  changePassword,
  setPassword,
} from 'better-auth/api';
import { emailOTP } from 'better-auth/plugins';
import { safeErrorMeta } from '@canopy/backend-logging';
import { parseUserOutput } from 'better-auth/db';
import {
  queueAfterTransactionHook,
  runWithTransaction,
} from '@better-auth/core/context';
import { prismaAdapter } from 'better-auth/adapters/prisma';
import type { DBAdapter } from '@better-auth/core/db/adapter';
import { z } from 'zod';
import { CLIENT_IP_HEADER, normalizeIpLiteral } from '@/lib/client-ip';
import { isServiceAccountEmail } from '@/lib/admin/service-accounts-service';
import { prisma } from '@/lib/prisma';
import { hashPassword, needsPasswordRehash } from '@/lib/password-hashing';
import { loggerFor } from '@/lib/logger';
import { EMAIL_DELIVERY_UNAVAILABLE_CODE } from '@/lib/email-auth-contracts';
import { retryCredentialGuestMerges } from './guest-merge-retry';
import {
  EMAIL_AUTH_PATHS,
  deniedEmailAuthPath,
  requireEmailAuthEnabled,
} from './email-auth-policy';
import {
  consumeEmailOtp,
  deliverEmailOtp,
  flushAuthEmailDeliveriesOnRequestPath,
  notifyPasswordChanged,
} from './email-otp-delivery';
import { emailAuthRequestState } from './email-auth-request-state';
import { resolveAuthEmail } from './email-identity';
import {
  rateLimited,
  releaseWindow,
  requireRequestBudget,
  reserveWindow,
  lockAuthEmail,
} from './security-state';
import { admitEmailSignUp } from './sign-up-gate';
import { completeCredentialSignup } from './signup-completion';

const log = loggerFor('email-auth-policy');

/**
 * A synchronous transport refused this request's verification or
 * existing-account mail. Both causes answer the same, so the response doesn't
 * reveal whether the address has an account.
 */
function emailDeliveryUnavailable(): APIError {
  return new APIError('SERVICE_UNAVAILABLE', {
    code: EMAIL_DELIVERY_UNAVAILABLE_CODE,
    message: 'Email could not be sent',
  });
}

/**
 * The same answer for `/sign-in/email`. Better Auth keeps the endpoint's own
 * status when an after-hook replaces its error, so a thrown 503 would go out
 * as `EMAIL_NOT_VERIFIED`'s 403 (and mobile sign-in would map that to invalid
 * credentials). A whole `Response` keeps its status. Every caller of sign-in
 * asks for a response (HTTP, and `auth.api.signInEmail` with `asResponse`).
 */
function emailDeliveryUnavailableResponse(): Response {
  const error = emailDeliveryUnavailable();
  return Response.json(error.body, { status: error.statusCode });
}
const emailBody = z.object({ email: z.email().max(256) });
const twoFactorVerificationPaths = new Set([
  '/two-factor/verify-totp',
  '/two-factor/verify-otp',
  '/two-factor/verify-backup-code',
]);

export function emailAuthOtpPlugin() {
  const plugin = emailOTP({
    overrideDefaultEmailVerification: true,
    disableSignUp: true,
    otpLength: 6,
    expiresIn: 600,
    allowedAttempts: 5,
    storeOTP: 'encrypted',
    resendStrategy: 'reuse',
    rateLimit: { window: 60, max: 5 },
    sendVerificationOTP: async (data): Promise<void> => {
      await deliverEmailOtp(data);
    },
  });
  // Pathless OTP creation/retrieval methods would expose secrets to direct
  // auth.api consumers. They are deliberately absent from the server API.
  const {
    createVerificationOTP: _create,
    getVerificationOTP: _get,
    ...endpoints
  } = plugin.endpoints;
  return {
    ...plugin,
    init: () => ({
      options: {
        emailVerification: {
          sendVerificationEmail: async (data: {
            user: { email: string };
          }): Promise<void> => {
            // Better Auth queues even on rollback. Delivery revalidates durable user
            // and credential state, so rolled-back signup cannot emit an email.
            // The hook finishes before the plugin's after-hooks, which read
            // the failure flag it may set (CAN-7959 Step 0).
            await queueAfterTransactionHook(async () => {
              await deliverEmailOtp({
                email: data.user.email,
                type: 'email-verification',
              });
            });
          },
        },
      },
    }),
    endpoints: {
      ...endpoints,
      verifyEmailOTP: createAuthEndpoint(
        '/email-otp/verify-email',
        { method: 'POST', body: emailBody.extend({ otp: z.string().max(6) }) },
        async (ctx) => {
          await consumeEmailOtp(ctx.body);
          await completeCredentialSignup(ctx.body.email);
          const user = await ctx.context.internalAdapter.findUserByEmail(
            ctx.body.email.toLowerCase(),
          );
          if (!user)
            throw new APIError('BAD_REQUEST', { message: 'User unavailable' });
          return ctx.json({
            status: true,
            token: null,
            user: parseUserOutput(ctx.context.options, user.user),
          });
        },
      ),
      requestPasswordResetEmailOTP: createAuthEndpoint(
        '/email-otp/request-password-reset',
        { method: 'POST', body: emailBody },
        async (ctx) => {
          await requireEmailAuthEnabled();
          await deliverEmailOtp({
            email: ctx.body.email,
            type: 'forget-password',
          });
          return ctx.json({ success: true });
        },
      ),
      resetPasswordEmailOTP: createAuthEndpoint(
        '/email-otp/reset-password',
        {
          method: 'POST',
          body: emailBody.extend({
            otp: z.string().max(6),
            password: z.string().max(128),
          }),
        },
        async (ctx) => {
          await consumeEmailOtp(ctx.body);
          await completeCredentialSignup(ctx.body.email);
          return ctx.json({ success: true });
        },
      ),
    },
  } satisfies BetterAuthPlugin;
}

/** Keep all authenticated password writes inside reset's session boundary. */
async function withPasswordSessionLock<T>(
  ctx: Parameters<typeof getSessionFromCtx>[0],
  callback: () => Promise<T>,
): Promise<T> {
  const session = await getSessionFromCtx(ctx, { disableCookieCache: true });
  if (!session)
    throw new APIError('UNAUTHORIZED', {
      code: 'INVALID_SESSION',
      message: 'Invalid session',
    });
  const adapter: DBAdapter = {
    ...ctx.context.adapter,
    transaction: (run) =>
      prisma.$transaction(
        async (tx) => {
          await lockAuthEmail(tx, session.user.email);
          // Middleware may have admitted this request before reset revoked it.
          const current = await tx.session.findFirst({
            where: {
              token: session.session.token,
              userId: Number(session.user.id),
              expiresAt: { gt: new Date() },
            },
          });
          if (!current)
            throw new APIError('UNAUTHORIZED', {
              code: 'INVALID_SESSION',
              message: 'Invalid session',
            });
          return run(
            prismaAdapter(tx, { provider: 'postgresql' })(ctx.context.options),
          );
        },
        { timeout: 15_000 },
      ),
  };
  // Nested Better Auth transactions join the lock; hooks wait for commit.
  return runWithTransaction(adapter, callback);
}

/** Register after twoFactor/anonymous hooks, before the session mirror. */
export function emailAuthPolicyPlugin() {
  return {
    id: 'canopy-email-auth-policy',
    endpoints: {
      changePassword: createAuthEndpoint(
        changePassword.path,
        changePassword.options,
        async (ctx) => {
          const result = await withPasswordSessionLock(ctx, () =>
            changePassword({
              ...ctx,
              context: ctx.context,
              asResponse: false,
              returnHeaders: true,
              returnStatus: false,
            }),
          );
          const state = await emailAuthRequestState.get();
          state.passwordChangeResponseCookies = result.headers.getSetCookie();
          return result.response;
        },
      ),
      setPassword: createAuthEndpoint.serverOnly(
        setPassword.options,
        async (ctx) =>
          withPasswordSessionLock(ctx, () =>
            setPassword({ ...ctx, context: ctx.context, asResponse: false }),
          ),
      ),
    },
    hooks: {
      before: [
        {
          matcher: () => true,
          handler: createAuthMiddleware(async (ctx) => {
            const path = ctx.path ?? '';
            if (deniedEmailAuthPath(path))
              throw new APIError('NOT_FOUND', { message: 'Not found' });
            let rewrite:
              | { context: { body: Record<string, unknown> } }
              | undefined;
            if (EMAIL_AUTH_PATHS.has(path)) {
              await requireEmailAuthEnabled();
              const ip =
                normalizeIpLiteral(ctx.headers?.get(CLIENT_IP_HEADER) ?? '') ??
                'unresolved';
              await requireRequestBudget(`request:${path}:${ip}`, 60, 60_000);
              // Closed sign-up decides before any lookup by address, and takes
              // `inviteCode` off the body in every mode; see sign-up-gate.ts.
              if (path === '/sign-up/email') await admitEmailSignUp(ctx.body);
              // Aliases of one mailbox resolve to its stored address and share
              // one canonical throttle key; see email-identity.ts.
              const resolved = await resolveAuthEmail(prisma, ctx.body?.email, {
                mode: path === '/sign-up/email' ? 'sign-up' : 'sign-in',
              });
              if (!resolved)
                throw new APIError('BAD_REQUEST', {
                  code: 'INVALID_EMAIL',
                  message: 'Invalid email',
                });
              const { email, canonical } = resolved;
              // Better Auth and the OTP endpoints read the resolved address.
              rewrite = { context: { body: { ...ctx.body, email } } };
              if (path === '/sign-in/email') {
                const admissions = await prisma.$transaction(async (tx) => {
                  const entries: { key: string; reservation: Date }[] = [];
                  for (const rule of [
                    {
                      key: `signin:${canonical}`,
                      max: 20,
                      windowMs: 3_600_000,
                    },
                    {
                      key: `signin:${canonical}:${ip}`,
                      max: 5,
                      windowMs: 900_000,
                    },
                  ]) {
                    const result = await reserveWindow(tx, rule);
                    if (!result.admitted)
                      throw rateLimited(result.retryAfterSeconds);
                    entries.push({
                      key: rule.key,
                      reservation: result.reservation,
                    });
                  }
                  return entries;
                });
                const user = await prisma.user.findUnique({
                  where: { email },
                  include: {
                    accounts: { where: { providerId: 'credential' } },
                  },
                });
                if (
                  isServiceAccountEmail(email) ||
                  user?.isServiceAccount ||
                  user?.isAnonymous
                )
                  throw new APIError('UNAUTHORIZED', {
                    code: 'INVALID_EMAIL_OR_PASSWORD',
                    message: 'Invalid email or password',
                  });
                const session = await getSessionFromCtx(ctx, {
                  disableCookieCache: true,
                });
                await emailAuthRequestState.set({
                  admissions,
                  email,
                  userId: user?.id,
                  passwordHash: user?.accounts[0]?.password ?? undefined,
                  guestId: session?.user.isAnonymous
                    ? Number(session.user.id)
                    : undefined,
                });
              } else {
                await requireRequestBudget(
                  `request-email:${path}:${canonical}`,
                  30,
                  3_600_000,
                );
                if (isServiceAccountEmail(email) && path === '/sign-up/email')
                  throw new APIError('BAD_REQUEST', {
                    code: 'INVALID_EMAIL',
                    message: 'Invalid email',
                  });
              }
            }
            if (twoFactorVerificationPaths.has(path)) {
              const cookie = ctx.context.createAuthCookie('two_factor');
              const challenge = await ctx.getSignedCookie(
                cookie.name,
                ctx.context.secret,
              );
              if (challenge) {
                await requireRequestBudget(`2fa:${challenge}`, 5, 600_000);
                await emailAuthRequestState.set({ challenge });
              }
            }
            return rewrite;
          }),
        },
      ],
      after: [
        {
          matcher: (ctx) => ctx.path === '/sign-up/email',
          handler: createAuthMiddleware(async (ctx) => {
            const returned: unknown = ctx.context.returned;
            if (
              returned !== null &&
              typeof returned === 'object' &&
              !(returned instanceof APIError)
            ) {
              // The send ran after commit, before this hook. The user row
              // exists either way; a retried sign-up takes the
              // existing-account path, so the client goes to verify instead.
              const state = await emailAuthRequestState.get();
              if (state.verificationDeliveryFailed)
                throw emailDeliveryUnavailable();
              // Serial database IDs and synthetic duplicate-user IDs must
              // never reveal whether this address already has an account.
              return ctx.json({ token: null });
            }
          }),
        },
        {
          matcher: (ctx) =>
            ctx.path === '/sign-in/email' ||
            ctx.path === '/change-password' ||
            twoFactorVerificationPaths.has(ctx.path ?? ''),
          handler: createAuthMiddleware(async (ctx) => {
            let deliveryFailed = false;
            try {
              const state = await emailAuthRequestState.get();
              for (const cookie of state.passwordChangeResponseCookies ?? [])
                ctx.context.responseHeaders?.append('set-cookie', cookie);
              const returned: unknown = ctx.context.returned;
              const verificationRequired =
                returned instanceof APIError &&
                returned.body?.code === 'EMAIL_NOT_VERIFIED';
              deliveryFailed =
                ctx.path === '/sign-in/email' &&
                verificationRequired &&
                state.verificationDeliveryFailed === true;
              const success =
                returned !== null &&
                typeof returned === 'object' &&
                !(returned instanceof APIError);
              if (
                ctx.path === '/change-password' &&
                success &&
                ctx.context.session
              )
                await notifyPasswordChanged(
                  Number(ctx.context.session.user.id),
                );
              if (
                ctx.path === '/sign-in/email' &&
                (success || verificationRequired)
              ) {
                for (const admission of state.admissions ?? []) {
                  await prisma.$transaction((tx) =>
                    releaseWindow(tx, admission.key, admission.reservation),
                  );
                }
                if (state.email) await completeCredentialSignup(state.email);
                if (
                  state.passwordHash &&
                  state.userId &&
                  typeof ctx.body?.password === 'string' &&
                  needsPasswordRehash(state.passwordHash)
                ) {
                  try {
                    const password = await hashPassword(ctx.body.password);
                    await prisma.account.updateMany({
                      where: {
                        userId: state.userId,
                        providerId: 'credential',
                        password: state.passwordHash,
                      },
                      data: { password },
                    });
                  } catch (error) {
                    log.warn('password_rehash_unavailable', {
                      userId: state.userId,
                      ...safeErrorMeta(error),
                    });
                  }
                }
                if (
                  success &&
                  'twoFactorRedirect' in returned &&
                  returned.twoFactorRedirect === true &&
                  state.guestId &&
                  state.userId
                ) {
                  const cookie = ctx.context.createAuthCookie('two_factor');
                  const emitted = ctx.context.responseHeaders
                    ?.getSetCookie()
                    .find((value) => value.startsWith(`${cookie.name}=`));
                  if (emitted) {
                    const value = decodeURIComponent(
                      emitted.slice(cookie.name.length + 1).split(';')[0],
                    );
                    const challenge = value.slice(0, value.lastIndexOf('.'));
                    const record = await prisma.credentialGuestMerge.create({
                      data: {
                        guestId: state.guestId,
                        userId: state.userId,
                        challenge,
                        expiresAt: new Date(Date.now() + 600_000),
                      },
                    });
                    const pendingCookie = ctx.context.createAuthCookie(
                      'credential_guest_merge',
                      { maxAge: 600 },
                    );
                    await ctx.setSignedCookie(
                      pendingCookie.name,
                      record.id,
                      ctx.context.secret,
                      pendingCookie.attributes,
                    );
                  }
                }
              }
              if (
                twoFactorVerificationPaths.has(ctx.path ?? '') &&
                success &&
                state.challenge &&
                ctx.context.newSession
              ) {
                const cookie = ctx.context.createAuthCookie(
                  'credential_guest_merge',
                );
                const id = await ctx.getSignedCookie(
                  cookie.name,
                  ctx.context.secret,
                );
                if (id) {
                  const userId = Number(ctx.context.newSession.user.id);
                  const record = await prisma.credentialGuestMerge.findFirst({
                    where: {
                      id,
                      userId,
                      challenge: state.challenge,
                      completedAt: null,
                      expiresAt: { gt: new Date() },
                    },
                  });
                  if (record) {
                    try {
                      await prisma.credentialGuestMerge.updateMany({
                        where: { id, completedAt: null },
                        data: { authorizedAt: new Date() },
                      });
                      await retryCredentialGuestMerges();
                    } catch (error) {
                      log.warn('credential_guest_merge_retry_required', {
                        mergeId: id,
                        userId,
                        ...safeErrorMeta(error),
                      });
                    }
                  }
                }
              }
              await flushAuthEmailDeliveriesOnRequestPath();
            } catch (error) {
              log.warn('credential_authentication_followup_unavailable', {
                path: ctx.path,
                ...safeErrorMeta(error),
              });
            }
            // Answered here, after the refunds and follow-ups above, so the
            // catch doesn't swallow it. Resend is a password sign-in, so it
            // answers the same.
            if (deliveryFailed) return emailDeliveryUnavailableResponse();
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin;
}

/** Last producer wins: remove every cache-cookie scope/chunk after mirroring. */
export function emailVerificationCookieGuardPlugin() {
  return {
    id: 'canopy-email-verification-cookie-guard',
    hooks: {
      after: [
        {
          matcher: (ctx) => ctx.path === '/email-otp/verify-email',
          handler: createAuthMiddleware(async (ctx) => {
            const headers = ctx.context.responseHeaders;
            if (!headers) return;
            const name = ctx.context.authCookies.sessionData.name;
            const cookies = headers.getSetCookie().filter((cookie) => {
              const cookieName = cookie
                .slice(0, cookie.indexOf('='))
                .replace(/^__(?:Secure|Host)-/, '');
              const baseName = name.replace(/^__(?:Secure|Host)-/, '');
              return (
                cookieName !== baseName &&
                !cookieName.startsWith(`${baseName}.`)
              );
            });
            headers.delete('set-cookie');
            for (const cookie of cookies) headers.append('set-cookie', cookie);
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin;
}
