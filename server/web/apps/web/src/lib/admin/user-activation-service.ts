// ---------------------------------------------------------------------------
// Activating a pending account from Admin (CAN-8123).
//
// Under closed sign-up (`CANOPY_SIGN_UP=closed`) an account stays PENDING
// until `redeemInvite` accepts its invite. This is the deployment admin's other
// way in: one account, by `externalId`, PENDING to ACTIVE, audited. Status
// only: the role, email verification, organization membership and any invite
// are left as they are. The routes serve it only under closed sign-up.
// ---------------------------------------------------------------------------

import { z } from 'zod';
import { Prisma, type UserRole } from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import {
  SERIALIZABLE,
  withSerializationRetry,
} from '@/lib/prisma-serializable';
import type { AdminPrincipal } from './require-admin';

/** `AdminAuditEvent.action` of an activation. */
export const USER_ACTIVATE_AUDIT_ACTION = 'users.activate';

/** The audit reason stored when the admin gives none. */
export const DEFAULT_ACTIVATION_REASON = 'Activated from Admin';

const MAX_REASON_LENGTH = 500;

export const PENDING_ACCOUNTS_DEFAULT_LIMIT = 50;
export const PENDING_ACCOUNTS_MAX_LIMIT = 200;

export type ActivatePendingAccountOutcome =
  | 'activated'
  | 'already_active'
  | 'not_found'
  | 'not_pending'
  | 'refused_service_account'
  | 'refused_anonymous';

export interface ActivatePendingAccountResult {
  outcome: ActivatePendingAccountOutcome;
  /** Present unless `not_found`. */
  externalId?: string;
}

/** The request body of `POST /api/admin/users/activate`. */
export const activatePendingAccountSchema = z.strictObject({
  externalId: z.uuid(),
  reason: z
    .string()
    .trim()
    .min(1, 'Reason must not be blank')
    .max(MAX_REASON_LENGTH)
    .optional(),
});

export type ActivatePendingAccountInput = z.infer<
  typeof activatePendingAccountSchema
>;

/**
 * The audit payload of an activation. Its own shape: the abuse audit schema
 * is strict and allows abuse outcomes only. Holds no email address.
 */
export interface UserActivationAuditPayload {
  version: 1;
  actor: {
    id: number;
    externalId: string;
    via: AdminPrincipal['via'];
    isServiceAccount: boolean;
  };
  target: { userId: number; externalId: string };
  previousStatus: 'PENDING';
}

interface LockedUser {
  id: number;
  externalId: string;
  status: 'PENDING' | 'ACTIVE' | 'INACTIVE';
  isServiceAccount: boolean;
  isAnonymous: boolean;
}

function outcomeForStatus(
  status: LockedUser['status'],
): ActivatePendingAccountOutcome {
  return status === 'ACTIVE' ? 'already_active' : 'not_pending';
}

/**
 * Moves one PENDING account to ACTIVE and writes its audit row in the same
 * transaction: both or neither. A repeat answers `already_active` with no
 * write and no audit row, so a double click is harmless.
 */
export async function activatePendingAccount(
  input: ActivatePendingAccountInput,
  actor: AdminPrincipal,
): Promise<ActivatePendingAccountResult> {
  const reason = input.reason ?? DEFAULT_ACTIVATION_REASON;
  return withSerializationRetry(() =>
    prisma.$transaction(async (tx) => {
      const [user] = await tx.$queryRaw<LockedUser[]>(
        Prisma.sql`SELECT id, external_id AS "externalId", status, is_service_account AS "isServiceAccount", is_anonymous AS "isAnonymous" FROM users WHERE external_id = ${input.externalId}::uuid FOR UPDATE`,
      );
      if (user === undefined) return { outcome: 'not_found' };
      const externalId = user.externalId;
      if (user.isServiceAccount)
        return { outcome: 'refused_service_account', externalId };
      if (user.isAnonymous) return { outcome: 'refused_anonymous', externalId };
      if (user.status !== 'PENDING')
        return { outcome: outcomeForStatus(user.status), externalId };

      const updated = await tx.user.updateMany({
        where: { id: user.id, status: 'PENDING' },
        data: { status: 'ACTIVE' },
      });
      if (updated.count !== 1) {
        // Not expected under the row lock; answer from the current status and
        // never audit a no-op.
        const current = await tx.user.findUnique({
          where: { id: user.id },
          select: { status: true },
        });
        if (current === null) return { outcome: 'not_found' };
        return { outcome: outcomeForStatus(current.status), externalId };
      }

      const payload: UserActivationAuditPayload = {
        version: 1,
        actor: {
          id: actor.id,
          externalId: actor.externalId,
          via: actor.via,
          isServiceAccount: actor.isServiceAccount,
        },
        target: { userId: user.id, externalId },
        previousStatus: 'PENDING',
      };
      await tx.adminAuditEvent.create({
        data: {
          action: USER_ACTIVATE_AUDIT_ACTION,
          actorUserId: actor.id,
          actorVia: actor.via,
          reason,
          targetUserIds: [user.id],
          payload: { ...payload },
        },
      });
      return { outcome: 'activated', externalId };
    }, SERIALIZABLE),
  );
}

export interface PendingAccount {
  externalId: string;
  email: string;
  name: string;
  emailVerified: boolean;
  /** Activation leaves the role alone, so an admin sees it before acting. */
  role: UserRole;
  createdAt: string;
}

export interface PendingAccountsPage {
  accounts: PendingAccount[];
  nextCursor: string | null;
}

export class PendingAccountsQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PendingAccountsQueryError';
  }
}

const CURSOR_PREFIX = 'pa1.';

/**
 * The cursor is opaque: a versioned, encoded position no other API accepts
 * as a user id.
 */
function encodeCursor(id: number): string {
  return Buffer.from(`${CURSOR_PREFIX}${id}`, 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): number {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(cursor))
    throw new PendingAccountsQueryError('Invalid cursor');
  const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
  const match = /^pa1\.([1-9][0-9]{0,15})$/.exec(decoded);
  const id = match?.[1] === undefined ? Number.NaN : Number(match[1]);
  if (!Number.isSafeInteger(id))
    throw new PendingAccountsQueryError('Invalid cursor');
  return id;
}

export interface PendingAccountsQuery {
  cursor: number | null;
  limit: number;
}

/**
 * Reads `cursor` and `limit` from a query string. A malformed cursor or a
 * limit outside 1 to 200 throws `PendingAccountsQueryError`.
 */
export function parsePendingAccountsQuery(
  params: URLSearchParams,
): PendingAccountsQuery {
  const rawCursor = params.get('cursor');
  const rawLimit = params.get('limit');
  let limit = PENDING_ACCOUNTS_DEFAULT_LIMIT;
  if (rawLimit !== null) {
    if (!/^[0-9]{1,4}$/.test(rawLimit))
      throw new PendingAccountsQueryError('Invalid limit');
    limit = Number(rawLimit);
    if (limit < 1 || limit > PENDING_ACCOUNTS_MAX_LIMIT)
      throw new PendingAccountsQueryError('Invalid limit');
  }
  return {
    cursor: rawCursor === null ? null : decodeCursor(rawCursor),
    limit,
  };
}

/**
 * PENDING accounts that a person could use, newest first, keyset paged. No
 * age window: an account pending for months still shows.
 */
export async function listPendingAccounts(
  query: PendingAccountsQuery,
): Promise<PendingAccountsPage> {
  const rows = await prisma.user.findMany({
    where: {
      status: 'PENDING',
      isServiceAccount: false,
      isAnonymous: false,
      ...(query.cursor === null ? {} : { id: { lt: query.cursor } }),
    },
    orderBy: { id: 'desc' },
    take: query.limit + 1,
    select: {
      id: true,
      externalId: true,
      email: true,
      name: true,
      emailVerified: true,
      role: true,
      createdAt: true,
    },
  });
  const page = rows.slice(0, query.limit);
  const last = page.at(-1);
  return {
    accounts: page.map((row) => ({
      externalId: row.externalId,
      email: row.email,
      name: row.name,
      emailVerified: row.emailVerified,
      role: row.role,
      createdAt: row.createdAt.toISOString(),
    })),
    nextCursor:
      rows.length > query.limit && last !== undefined
        ? encodeCursor(last.id)
        : null,
  };
}
