import type { Prisma } from '../../../generated/client';
import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { claimPendingLiveShareInvitesBestEffort } from '@/lib/live-share/live-share-service';
import { resolveBrandForCurrentHeaders } from '@/lib/brand';
import { signup } from '@/hosted/registry';
import { ensurePersonalOrganization } from '@/lib/teams/personal-organization';
import { loggerFor } from '@/lib/logger';
import { safeErrorMeta } from '@canopy/backend-logging';
import { lockAuthEmail } from './security-state';

const log = loggerFor('credential-signup');
const contextSchema = z.object({
  brandId: z.string(),
  visitExternalId: z.string().nullable(),
  pendingVisit: z.unknown().optional(),
});

/** Save only validated attribution facts; never persist the request or cookies. */
export async function deferCredentialSignup(
  userId: number,
  headers?: Headers,
  tx?: Prisma.TransactionClient,
): Promise<void> {
  try {
    const client = tx ?? prisma;
    const user = await client.user.findUnique({ where: { id: userId } });
    if (
      !user ||
      user.emailVerified ||
      user.isAnonymous ||
      user.isServiceAccount
    )
      return;
    const brand = headers ? resolveBrandForCurrentHeaders(headers) : null;
    const contextJson =
      brand && headers
        ? JSON.stringify({
            brandId: brand.id,
            ...(await signup.captureCredentialContext(headers, brand.id)),
          })
        : null;
    await client.credentialSignupCompletion.upsert({
      where: { userId },
      create: { userId, contextJson },
      update: {},
    });
  } catch (error) {
    log.warn('credential_signup_deferral_unavailable', {
      userId,
      ...safeErrorMeta(error),
    });
    if (tx) {
      throw new Error('Credential signup deferral unavailable', {
        cause: error,
      });
    }
  }
}

/** Durable ownership proof is checked again after the OTP transaction commits. */
export async function completeCredentialSignup(email: string): Promise<void> {
  let userId: number | undefined;
  try {
    const user = await prisma.user.findUnique({
      where: { email: email.toLowerCase() },
      include: { invitedByUser: { select: { email: true } } },
    });
    if (!user?.emailVerified || user.isAnonymous || user.isServiceAccount)
      return;
    userId = user.id;
    // A verified address claims its live share invites; the shared-with-me
    // list claims lazily too, so a failure here loses nothing.
    await claimPendingLiveShareInvitesBestEffort(user.id);
    // Idempotent: failure retains the pending row, and retries do not depend
    // on request-local headers or cookies.
    await ensurePersonalOrganization(user);
    // Loaded before the transaction opens, so a first-call module load never
    // runs inside it (CAN-7961). A failed load retains the pending row.
    const recordCredentialSignup = await signup.loadCredentialSignupRecorder();
    const completed = await prisma.$transaction(
      async (tx) => {
        await lockAuthEmail(tx, user.email);
        const current = await tx.user.findUnique({ where: { id: user.id } });
        if (!current?.emailVerified) return null;
        const completion = await tx.credentialSignupCompletion.findUnique({
          where: { userId: user.id },
        });
        if (!completion || completion.completedAt) return null;
        const context = completion.contextJson
          ? contextSchema.parse(JSON.parse(completion.contextJson))
          : null;
        if (context)
          await recordCredentialSignup({
            brandId: context.brandId,
            userId: user.id,
            context: {
              visitExternalId: context.visitExternalId,
              pendingVisit: context.pendingVisit,
            },
          });
        await tx.credentialSignupCompletion.update({
          where: { userId: user.id },
          data: { completedAt: new Date(), contextJson: null },
        });
        return context;
      },
      { timeout: 15_000 },
    );
    // The completion claim commits BEFORE the existing best-effort feed call,
    // so replayed callbacks never announce a second signup.
    if (completed)
      void signup.announceCredentialSignup({
        brandId: completed.brandId,
        user: {
          id: user.id,
          externalId: user.externalId,
          name: user.name,
          email: user.email,
          isAnonymous: false,
          invitedByEmail: user.invitedByUser?.email,
        },
      });
  } catch (error) {
    log.warn('credential_signup_completion_retry_required', {
      userId,
      ...safeErrorMeta(error),
    });
  }
}

export async function retryCredentialSignupCompletions(): Promise<void> {
  const rows = await prisma.credentialSignupCompletion.findMany({
    where: { completedAt: null, user: { emailVerified: true } },
    include: { user: { select: { email: true } } },
    take: 20,
  });
  for (const row of rows) await completeCredentialSignup(row.user.email);
}
