import { randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { symmetricDecrypt, symmetricEncrypt } from 'better-auth/crypto';
import { APIError } from 'better-auth/api';
import { after } from 'next/server';
import { z } from 'zod';
import { safeErrorMeta } from '@canopy/backend-logging';
import type { Prisma } from '../../../generated/client';
import { currentEmailDeliveryMode } from '@/lib/email/email-transport-composition';
import { makeTransactionalEmailSender } from '@/lib/email/transactional-email';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { isEmailPasswordAuthEnabledForAnonymous } from '@/lib/feature-flags/email-password-auth';
import { hashPassword } from '@/lib/password-hashing';
import { assertPasswordNotBreached } from './breached-password';
import { requireEmailAuthEnabled } from './email-auth-policy';
import { emailAuthRequestState } from './email-auth-request-state';
import {
  authEmailIdentityKey,
  lockAuthEmail,
  releaseWindow,
  reserveWindow,
} from './security-state';

const log = loggerFor('email-auth');
export type EmailOtpPurpose = 'email-verification' | 'forget-password';
/**
 * `sent`: under a synchronous transport the receiving server accepted it (or,
 * for password reset, it is handed to `after()`); under a queued transport it
 * is in the outbox. `skipped`: nothing was due (flag off, cooldown, no
 * eligible account). `failed`: a synchronous transport refused it.
 */
export type AuthEmailOutcome = 'sent' | 'skipped' | 'failed';
type AuthEmailRowOutcome = 'sent' | 'failed';
/** A row this request queued, with the send-window admission it consumed. */
interface QueuedAuthEmail {
  id: string;
  windowKey: string;
  reservation: Date;
}
const TTL_MS = 600_000;
const deliverySchema = z.strictObject({
  email: z.email(),
  templateKey: z.enum([
    'email-verification-code',
    'password-reset-code',
    'sign-up-existing-account',
    'password-changed',
  ]),
  data: z.record(z.string(), z.union([z.string(), z.number()])),
});

function secret(): string {
  const key = process.env.BETTER_AUTH_SECRET;
  if (!key) throw new Error('Authentication secret unavailable');
  return key;
}

export function otpIdentifier(email: string, purpose: EmailOtpPurpose): string {
  return `${purpose}-otp-${email.toLowerCase()}`;
}

export async function queueAuthEmail(
  tx: Prisma.TransactionClient,
  email: string,
  templateKey: z.infer<typeof deliverySchema>['templateKey'],
  data: z.infer<typeof deliverySchema>['data'],
  expiresAt = new Date(Date.now() + 86_400_000),
): Promise<string> {
  // Callers check the email-auth flag before opening the transaction, so no
  // LaunchDarkly evaluation runs while the email lock is held.
  const id = randomUUID();
  await tx.authEmailDelivery.create({
    data: {
      id,
      // On the app's clock, like every claim, so only a concurrent sender's
      // claim can beat this request's own.
      nextAttemptAt: new Date(),
      expiresAt,
      ciphertext: await symmetricEncrypt({
        key: secret(),
        data: JSON.stringify({ email, templateKey, data }),
      }),
    },
  });
  return id;
}

/** Sends a row this process holds the claim on, then marks it sent. Throws on failure. */
async function sendClaimedAuthEmail(
  id: string,
  ciphertext: string,
): Promise<void> {
  const message = deliverySchema.parse(
    JSON.parse(await symmetricDecrypt({ key: secret(), data: ciphertext })),
  );
  await makeTransactionalEmailSender({ log, requireDelivery: true })(
    'generic-template',
    [{ email: message.email }],
    {
      templateKey: message.templateKey,
      templateDataJson: JSON.stringify(message.data),
      businessKey: id,
    },
  );
  await prisma.authEmailDelivery.updateMany({
    where: { id, sentAt: null },
    data: { sentAt: new Date(), ciphertext: '' },
  });
}

/**
 * Claims, decrypts and sends one row with the outbox's guards. A row a
 * concurrent sender (the maintenance flush) claimed first is sent by that
 * sender only, and it keeps the row for its own retries; this call answers
 * `sent` for it unless the row is gone or expired.
 */
export async function sendAuthEmailRow(
  id: string,
): Promise<AuthEmailRowOutcome> {
  try {
    const claimed = await prisma.authEmailDelivery.updateMany({
      where: {
        id,
        sentAt: null,
        expiresAt: { gt: new Date() },
        nextAttemptAt: { lte: new Date() },
      },
      data: { nextAttemptAt: new Date(Date.now() + 60_000) },
    });
    if (claimed.count !== 1) {
      const row = await prisma.authEmailDelivery.findUnique({
        where: { id },
        select: { sentAt: true, expiresAt: true },
      });
      if (row?.sentAt) return 'sent';
      return row && row.expiresAt > new Date() ? 'sent' : 'failed';
    }
    const row = await prisma.authEmailDelivery.findUnique({ where: { id } });
    if (!row) return 'failed';
    await sendClaimedAuthEmail(id, row.ciphertext);
    return 'sent';
  } catch (error) {
    log.warn('auth_email_delivery_unavailable', {
      deliveryId: id,
      ...safeErrorMeta(error),
    });
    return 'failed';
  }
}

/**
 * The request path's outbox step. A queued transport (Pub/Sub) keeps the
 * bounded flush; under a synchronous one (SMTP, console) each request sends
 * only its own row, so one stalled server can't hold a request for up to 20
 * sends, and retries are left to the maintenance job.
 */
export async function flushAuthEmailDeliveriesOnRequestPath(): Promise<void> {
  if (currentEmailDeliveryMode() === 'queued')
    return flushAuthEmailDeliveries();
  await prisma.authEmailDelivery.deleteMany({
    where: { expiresAt: { lte: new Date() } },
  });
}

/**
 * Verification and existing-account mail a synchronous transport refused:
 * drop the row (the client is told to resend), give back the address's send
 * cooldown and daily count this attempt took, and flag the request so the
 * sign-up and sign-in after-hooks answer `EMAIL_DELIVERY_UNAVAILABLE`. The
 * per-IP request budget is never refunded, so an outage can't buy unlimited
 * attempts.
 */
async function abandonFailedAuthEmail(
  email: string,
  queued: QueuedAuthEmail,
): Promise<void> {
  try {
    await prisma.$transaction(async (tx) => {
      await lockAuthEmail(tx, email);
      await tx.authEmailDelivery.deleteMany({
        where: { id: queued.id, sentAt: null },
      });
      await releaseWindow(tx, queued.windowKey, queued.reservation);
    });
  } catch (error) {
    log.warn('auth_email_failed_send_release_unavailable', {
      deliveryId: queued.id,
      ...safeErrorMeta(error),
    });
  }
  try {
    const state = await emailAuthRequestState.get();
    state.verificationDeliveryFailed = true;
  } catch {
    // No request state: a caller outside a Better Auth endpoint.
  }
}

async function sendOwnAuthEmail(
  email: string,
  queued: QueuedAuthEmail,
): Promise<AuthEmailRowOutcome> {
  const outcome = await sendAuthEmailRow(queued.id);
  if (outcome === 'failed') await abandonFailedAuthEmail(email, queued);
  return outcome;
}

/** Next's `after()`, or the task awaited now when there is no request scope. */
async function afterResponse(task: () => Promise<unknown>): Promise<void> {
  try {
    after(task);
    return;
  } catch {
    // `after` throws outside a request scope (scripts, direct callers).
  }
  await task();
}

/** Retry the same opaque business key until publication succeeds or expires. */
export async function flushAuthEmailDeliveries(): Promise<void> {
  if (!(await isEmailPasswordAuthEnabledForAnonymous())) return;
  const rows = await prisma.authEmailDelivery.findMany({
    where: {
      sentAt: null,
      expiresAt: { gt: new Date() },
      nextAttemptAt: { lte: new Date() },
    },
    orderBy: { createdAt: 'asc' },
    take: 20,
  });
  for (const row of rows) {
    try {
      const claimed = await prisma.authEmailDelivery.updateMany({
        where: { id: row.id, sentAt: null, nextAttemptAt: { lte: new Date() } },
        data: { nextAttemptAt: new Date(Date.now() + 60_000) },
      });
      if (claimed.count !== 1) continue;
      await sendClaimedAuthEmail(row.id, row.ciphertext);
    } catch (error) {
      log.warn('auth_email_delivery_unavailable', {
        deliveryId: row.id,
        ...safeErrorMeta(error),
      });
    }
  }
  await prisma.authEmailDelivery.deleteMany({
    where: { expiresAt: { lte: new Date() } },
  });
}

/** Called only by signup's post-transaction bridge or password-validated signin. */
export async function deliverEmailOtp(input: {
  email: string;
  type: string;
}): Promise<AuthEmailOutcome> {
  if (input.type !== 'email-verification' && input.type !== 'forget-password')
    return 'skipped';
  const purpose = input.type;
  const email = input.email.toLowerCase();
  if (!(await isEmailPasswordAuthEnabledForAnonymous())) return 'skipped';
  const windowKey = `send:${purpose}:${authEmailIdentityKey(email)}`;
  let outcome: AuthEmailOutcome = 'skipped';
  try {
    const queued = await prisma.$transaction(async (tx) => {
      await lockAuthEmail(tx, email);
      const budget = await reserveWindow(tx, {
        key: windowKey,
        max: 10,
        windowMs: 86_400_000,
        cooldownMs: 60_000,
      });
      if (!budget.admitted) return null;
      const user = await tx.user.findUnique({
        where: { email },
        include: { accounts: true },
      });
      if (!user || user.isAnonymous || user.isServiceAccount) return null;
      if (
        purpose === 'email-verification' &&
        (user.emailVerified ||
          !user.accounts.some((account) => account.providerId === 'credential'))
      )
        return null;
      const identifier = otpIdentifier(email, purpose);
      const existing = await tx.verification.findFirst({
        where: { identifier },
        orderBy: { id: 'desc' },
      });
      const split = existing?.value.lastIndexOf(':') ?? -1;
      const attempts = existing ? Number(existing.value.slice(split + 1)) : 0;
      let code: string;
      let expiresAt: Date;
      if (
        existing &&
        split > 0 &&
        existing.expiresAt > new Date() &&
        attempts < 5
      ) {
        code = await symmetricDecrypt({
          key: secret(),
          data: existing.value.slice(0, split),
        });
        expiresAt = existing.expiresAt;
      } else {
        const previousCodes: string[] = [];
        const oldRows = await tx.verification.findMany({
          where: {
            identifier: {
              in: [
                otpIdentifier(email, 'email-verification'),
                otpIdentifier(email, 'forget-password'),
              ],
            },
          },
        });
        for (const old of oldRows) {
          const boundary = old.value.lastIndexOf(':');
          if (boundary > 0)
            previousCodes.push(
              await symmetricDecrypt({
                key: secret(),
                data: old.value.slice(0, boundary),
              }),
            );
        }
        do {
          code = String(randomInt(1_000_000)).padStart(6, '0');
        } while (previousCodes.includes(code));
        expiresAt = new Date(Date.now() + TTL_MS);
        await tx.verification.deleteMany({ where: { identifier } });
        const encrypted = await symmetricEncrypt({ key: secret(), data: code });
        await tx.verification.create({
          data: { identifier, value: `${encrypted}:0`, expiresAt },
        });
      }
      const id = await queueAuthEmail(
        tx,
        email,
        purpose === 'email-verification'
          ? 'email-verification-code'
          : 'password-reset-code',
        {
          code,
          expiresInMinutes: Math.max(
            1,
            Math.ceil((expiresAt.getTime() - Date.now()) / 60_000),
          ),
        },
        expiresAt,
      );
      return { id, windowKey, reservation: budget.reservation };
    });
    if (queued && currentEmailDeliveryMode() === 'synchronous') {
      if (purpose === 'forget-password') {
        // Reset stays neutral: sending after the response keeps its timing
        // from depending on whether the address has an account. A failed
        // reset row stays for the maintenance job until it expires.
        await afterResponse(() => sendAuthEmailRow(queued.id));
        outcome = 'sent';
      } else outcome = await sendOwnAuthEmail(email, queued);
    } else if (queued) outcome = 'sent';
    await flushAuthEmailDeliveriesOnRequestPath();
  } catch (error) {
    // No delivery on reservation/storage failure; no account-dependent public errors.
    log.warn('auth_email_reservation_unavailable', {
      purpose,
      ...safeErrorMeta(error),
    });
  }
  return outcome;
}

/** Sign-up for an address that has an account; fails like verification mail. */
export async function notifyExistingAccount(
  email: string,
): Promise<AuthEmailOutcome> {
  let outcome: AuthEmailOutcome = 'skipped';
  try {
    if (!(await isEmailPasswordAuthEnabledForAnonymous())) return outcome;
    const windowKey = `existing:${authEmailIdentityKey(email)}`;
    const queued = await prisma.$transaction(async (tx) => {
      await lockAuthEmail(tx, email);
      const budget = await reserveWindow(tx, {
        key: windowKey,
        max: 10,
        windowMs: 86_400_000,
        cooldownMs: 60_000,
      });
      const user = await tx.user.findUnique({
        where: { email: email.toLowerCase() },
      });
      if (
        budget.admitted &&
        user &&
        !user.isAnonymous &&
        !user.isServiceAccount
      )
        return {
          id: await queueAuthEmail(tx, email, 'sign-up-existing-account', {}),
          windowKey,
          reservation: budget.reservation,
        };
      return null;
    });
    if (queued)
      outcome =
        currentEmailDeliveryMode() === 'synchronous'
          ? await sendOwnAuthEmail(email, queued)
          : 'sent';
    await flushAuthEmailDeliveriesOnRequestPath();
  } catch (error) {
    log.warn('auth_existing_account_notice_unavailable', safeErrorMeta(error));
  }
  return outcome;
}

export async function notifyPasswordChanged(userId: number): Promise<void> {
  try {
    // Existing password-management paths run with the flag off; they stay
    // silent until the flag is on and the worker templates are deployed.
    if (!(await isEmailPasswordAuthEnabledForAnonymous())) return;
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user || user.isAnonymous || user.isServiceAccount) return;
    const id = await prisma.$transaction((tx) =>
      queueAuthEmail(tx, user.email, 'password-changed', {}),
    );
    // A failed notice stays for the maintenance job to retry.
    if (currentEmailDeliveryMode() === 'synchronous')
      await sendAuthEmailRow(id);
    await flushAuthEmailDeliveriesOnRequestPath();
  } catch (error) {
    log.warn('password_change_notice_unavailable', {
      userId,
      ...safeErrorMeta(error),
    });
  }
}

export async function invalidateCredentialChallenges(
  tx: Prisma.TransactionClient,
  userId: number,
  email: string,
): Promise<void> {
  await tx.session.deleteMany({ where: { userId } });
  await tx.verification.deleteMany({
    where: {
      OR: [
        {
          identifier: {
            in: [
              otpIdentifier(email, 'email-verification'),
              otpIdentifier(email, 'forget-password'),
            ],
          },
        },
        { identifier: { startsWith: '2fa-' }, value: String(userId) },
        { identifier: { startsWith: 'trust-device-' }, value: String(userId) },
      ],
    },
  });
  await tx.mobileOAuthCode.deleteMany({ where: { userId, consumedAt: null } });
  await tx.credentialGuestMerge.deleteMany({
    where: { userId, completedAt: null },
  });
}

/** Errors are returned out of the transaction so failed-attempt writes commit. */
export async function consumeEmailOtp(input: {
  email: string;
  otp: string;
  password?: string;
}): Promise<void> {
  await requireEmailAuthEnabled();
  const email = input.email.toLowerCase();
  if (!/^[0-9]{6}$/.test(input.otp))
    throw new APIError('BAD_REQUEST', {
      code: 'INVALID_OTP',
      message: 'Invalid code',
    });
  const reset = input.password !== undefined;
  if (input.password !== undefined) {
    if (input.password.length < 12 || input.password.length > 128)
      throw new APIError('BAD_REQUEST', {
        code:
          input.password.length < 12
            ? 'PASSWORD_TOO_SHORT'
            : 'PASSWORD_TOO_LONG',
        message: 'Invalid password length',
      });
    await assertPasswordNotBreached(input.password);
  }
  const passwordHash =
    input.password === undefined
      ? undefined
      : await hashPassword(input.password);
  let passwordChangedRowId: string | undefined;
  const failure = await prisma.$transaction(async (tx) => {
    await lockAuthEmail(tx, email);
    const identifier = otpIdentifier(
      email,
      reset ? 'forget-password' : 'email-verification',
    );
    const row = await tx.verification.findFirst({
      where: { identifier },
      orderBy: { id: 'desc' },
    });
    if (!row) return 'INVALID_OTP';
    if (row.expiresAt <= new Date()) {
      await tx.verification.deleteMany({ where: { identifier } });
      return 'OTP_EXPIRED';
    }
    const split = row.value.lastIndexOf(':');
    const attempts = Number(row.value.slice(split + 1));
    if (!Number.isInteger(attempts) || attempts >= 5)
      return 'TOO_MANY_ATTEMPTS';
    const code = await symmetricDecrypt({
      key: secret(),
      data: row.value.slice(0, split),
    });
    if (!timingSafeEqual(Buffer.from(input.otp), Buffer.from(code))) {
      await tx.verification.update({
        where: { id: row.id },
        data: { value: `${row.value.slice(0, split)}:${attempts + 1}` },
      });
      return attempts + 1 >= 5 ? 'TOO_MANY_ATTEMPTS' : 'INVALID_OTP';
    }
    const user = await tx.user.findUnique({
      where: { email },
      include: { accounts: true },
    });
    if (
      !user ||
      user.isAnonymous ||
      user.isServiceAccount ||
      (!reset &&
        !user.accounts.some((account) => account.providerId === 'credential'))
    )
      return 'INVALID_OTP';
    await tx.verification.deleteMany({ where: { identifier } });
    if (passwordHash !== undefined) {
      const accounts = user.accounts.filter(
        (account) => account.providerId === 'credential',
      );
      if (accounts.length)
        await tx.account.updateMany({
          where: { userId: user.id, providerId: 'credential' },
          data: { password: passwordHash },
        });
      else
        await tx.account.create({
          data: {
            userId: user.id,
            accountId: String(user.id),
            providerId: 'credential',
            password: passwordHash,
          },
        });
      await invalidateCredentialChallenges(tx, user.id, email);
      passwordChangedRowId = await queueAuthEmail(
        tx,
        email,
        'password-changed',
        {},
      );
    }
    await tx.user.update({
      where: { id: user.id },
      data: { emailVerified: true },
    });
    if (
      !user.emailVerified &&
      user.accounts.some((account) => account.providerId === 'credential')
    ) {
      await tx.credentialSignupCompletion.upsert({
        where: { userId: user.id },
        create: { userId: user.id },
        update: {},
      });
    }
    return null;
  });
  if (failure)
    throw new APIError('BAD_REQUEST', {
      code: failure,
      message: 'Code could not be verified',
    });
  if (passwordChangedRowId && currentEmailDeliveryMode() === 'synchronous')
    await sendAuthEmailRow(passwordChangedRowId);
  await flushAuthEmailDeliveriesOnRequestPath();
}
