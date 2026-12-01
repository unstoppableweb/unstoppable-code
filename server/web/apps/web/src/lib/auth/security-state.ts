import { createHash } from 'node:crypto';
import { APIError } from 'better-auth/api';
import type { Prisma } from '../../../generated/client';
import { canonicalizeEmail } from '@/lib/email-canonical';
import { prisma } from '@/lib/prisma';

export function securityKey(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Throttle and lock key shared by every alias of one mailbox. */
export function authEmailIdentityKey(email: string): string {
  return canonicalizeEmail(email) ?? email.toLowerCase();
}

/** Serializes typed and resolved callers alike: aliases share one identity key. */
export async function lockAuthEmail(
  tx: Prisma.TransactionClient,
  email: string,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`email-auth:${authEmailIdentityKey(email)}`}, 0))`;
}

/** Timestamp accounting implements a rolling window, including first insertion. */
export async function reserveWindow(
  tx: Prisma.TransactionClient,
  input: { key: string; max: number; windowMs: number; cooldownMs?: number },
): Promise<{
  admitted: boolean;
  retryAfterSeconds: number;
  reservation: Date;
}> {
  const key = securityKey(input.key);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
  const now = new Date();
  const existing = await tx.authSecurityWindow.findUnique({ where: { key } });
  const events = (existing?.events ?? []).filter(
    (at) => at.getTime() > now.getTime() - input.windowMs,
  );
  const last = events.at(-1);
  const next = Math.max(
    events.length >= input.max ? events[0].getTime() + input.windowMs : 0,
    last && input.cooldownMs ? last.getTime() + input.cooldownMs : 0,
  );
  if (next > now.getTime()) {
    return {
      admitted: false,
      retryAfterSeconds: Math.ceil((next - now.getTime()) / 1000),
      reservation: now,
    };
  }
  await tx.authSecurityWindow.upsert({
    where: { key },
    create: {
      key,
      events: [...events, now],
      expiresAt: new Date(now.getTime() + input.windowMs),
    },
    update: {
      events: [...events, now],
      expiresAt: new Date(now.getTime() + input.windowMs),
    },
  });
  return { admitted: true, retryAfterSeconds: 0, reservation: now };
}

/**
 * Gives back one admission `reserveWindow` granted for `key`, identified by its
 * `reservation` timestamp, so neither its window count nor its cooldown stays
 * spent. A reservation already gone (expired or released) is a no-op.
 */
export async function releaseWindow(
  tx: Prisma.TransactionClient,
  key: string,
  reservation: Date,
): Promise<void> {
  const hashed = securityKey(key);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${hashed}, 0))`;
  const row = await tx.authSecurityWindow.findUnique({
    where: { key: hashed },
  });
  const events = [...(row?.events ?? [])];
  const index = events.findIndex(
    (at) => at.getTime() === reservation.getTime(),
  );
  if (index >= 0) events.splice(index, 1);
  if (row)
    await tx.authSecurityWindow.update({
      where: { key: hashed },
      data: { events },
    });
}

export async function requireRequestBudget(
  key: string,
  max = 20,
  windowMs = 60 * 60 * 1000,
): Promise<void> {
  const result = await prisma.$transaction((tx) =>
    reserveWindow(tx, { key, max, windowMs }),
  );
  if (!result.admitted) throw rateLimited(result.retryAfterSeconds);
}

export function rateLimited(retryAfterSeconds: number): APIError {
  return new APIError(
    'TOO_MANY_REQUESTS',
    { code: 'RATE_LIMITED', message: 'Too many attempts' },
    {
      'Retry-After': String(retryAfterSeconds),
    },
  );
}
