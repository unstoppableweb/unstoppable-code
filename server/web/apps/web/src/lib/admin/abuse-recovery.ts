import { Prisma } from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import {
  SERIALIZABLE,
  withSerializationRetry,
  isWriteConflict,
} from '@/lib/prisma-serializable';
import {
  bucketBalancesWithin,
  decreaseDripUnderLock,
} from '@/lib/billing/ledger-service';
import {
  auditJson,
  readAuditPayload,
  type AbuseAuditPayload,
} from './abuse-audit';

async function lockAudit(
  tx: Prisma.TransactionClient,
  auditId: number,
): Promise<AbuseAuditPayload> {
  const rows = await tx.$queryRaw<
    Array<{ payload: Prisma.JsonValue }>
  >`SELECT payload FROM admin_audit_events WHERE id = ${auditId} FOR UPDATE`;
  return readAuditPayload(rows[0]?.payload);
}
function unfinished(state: string | undefined): boolean {
  return state === 'pending' || state === 'retryable';
}

/** Each target locks user then audit. The latest payload is rewritten while the
 * audit lock is held, so concurrent targets cannot lose one another's results.
 */
async function recoverTarget(auditId: number, userId: number): Promise<void> {
  let payload: AbuseAuditPayload | undefined;
  await decreaseDripUnderLock({
    userId,
    resolve: async ({ tx, owner, balance, frontier }) => {
      payload = await lockAudit(tx, auditId);
      const target = payload.outcomes.find(
        (outcome) =>
          outcome.userId === userId && outcome.outcome === 'disabled',
      );
      if (!target || !unfinished(target.recovery?.state)) return null;
      const audit = await tx.adminAuditEvent.findUniqueOrThrow({
        where: { id: auditId },
        select: { externalId: true, reason: true, action: true },
      });
      if (
        audit.action !== 'abuse.users.disable' ||
        !payload.options.clawBackUnspentDrip
      )
        throw new Error('Invalid recovery action');
      const split = await bucketBalancesWithin(tx, owner, {
        balance,
        frontier,
      });
      return {
        magnitude: Prisma.Decimal.max(
          0,
          Prisma.Decimal.min(new Prisma.Decimal(split.dripCredits), balance),
        ),
        reason: audit.reason,
        grantedByAdminId: payload.actor.id,
        idempotencyKey: `abuse:${audit.externalId}:${userId}`,
        metadata: {
          kind: 'abuse_drip_clawback',
          auditId: audit.externalId,
          auditSchemaVersion: payload.version,
        },
      };
    },
    persist: async (tx, result) => {
      if (!payload) throw new Error('Missing recovery payload');
      const target = payload.outcomes.find(
        (outcome) =>
          outcome.userId === userId && outcome.outcome === 'disabled',
      );
      if (!target || !unfinished(target.recovery?.state))
        throw new Error('Missing recovery target');
      target.recovery = result.ledgerId
        ? {
            state: 'applied',
            credits: result.credits,
            ledgerId: result.ledgerId,
          }
        : { state: 'nothing_to_claw_back', credits: '0' };
      await tx.adminAuditEvent.update({
        where: { id: auditId },
        data: { payload: auditJson(payload) },
      });
    },
  });
}
async function recordRetryable(
  auditId: number,
  userId: number,
  error: unknown,
): Promise<void> {
  await withSerializationRetry(() =>
    prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
        const payload = await lockAudit(tx, auditId);
        const target = payload.outcomes.find(
          (outcome) =>
            outcome.userId === userId && outcome.outcome === 'disabled',
        );
        if (!target || !unfinished(target.recovery?.state)) return;
        target.recovery = {
          state: 'retryable',
          code: isWriteConflict(error) ? 'write_conflict' : 'recovery_failed',
        };
        await tx.adminAuditEvent.update({
          where: { id: auditId },
          data: { payload: auditJson(payload) },
        });
      },
      { ...SERIALIZABLE, timeout: 15_000, maxWait: 5_000 },
    ),
  );
}
export async function recoverAbuseAudit(auditId: number): Promise<void> {
  const event = await prisma.adminAuditEvent.findUniqueOrThrow({
    where: { id: auditId },
  });
  const payload = readAuditPayload(event.payload);
  const targets = payload.outcomes.filter(
    (outcome) =>
      outcome.outcome === 'disabled' && unfinished(outcome.recovery?.state),
  );
  // Sequential execution is bounded concurrency (one) and avoids a hot audit row.
  for (const target of targets) {
    if (target.userId === undefined) continue;
    try {
      await recoverTarget(auditId, target.userId);
    } catch (error) {
      try {
        await recordRetryable(auditId, target.userId, error);
      } catch {
        /* A persistence outage leaves durable pending/retryable state for replay. */
      }
    }
  }
}
