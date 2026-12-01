import { randomUUID } from 'node:crypto';

import { prisma } from '@/lib/prisma';

import { Prisma } from '../../../generated/client';

import { isUserOwner, type LedgerOwner } from './ledger-types';

export type AutoTopUpDisableReason = 'card_declined' | 'no_saved_card';

export interface AutoTopUpTransitionQueryExecutor {
  query<T>(statement: Prisma.Sql): Promise<T[]>;
}

export interface AutoTopUpTransitionTransactionExecutor {
  transaction<T>(
    operation: (executor: AutoTopUpTransitionQueryExecutor) => Promise<T>,
  ): Promise<T>;
}

export interface AutoTopUpAttemptExpectation {
  kind: 'provider-call' | 'missing-card';
  accountId: number;
  owner: LedgerOwner;
  amountUsd: Prisma.Decimal;
  thresholdCredits: Prisma.Decimal;
  maxMonthlyUsd: Prisma.Decimal | null;
  paymentMethodId: string | null;
  customerId: string | null;
}

export interface AutoTopUpAttemptSnapshot {
  accountId: number;
  owner: LedgerOwner;
  /** PostgreSQL row-version fence. Valid only for this live attempt. */
  rowVersion: string;
}

export interface AutoTopUpDisableTransition {
  transitionId: string;
  accountId: number;
  accountExternalId: string;
  owner: LedgerOwner;
  reason: AutoTopUpDisableReason;
  paymentIntentId: string | null;
}

interface AttemptRow {
  rowVersion: string;
  autoTopUpEnabled: boolean;
  autoTopUpAmountUsd: Prisma.Decimal | null;
  autoTopUpThresholdCredits: Prisma.Decimal | null;
  autoTopUpMaxMonthlyUsd: Prisma.Decimal | null;
  defaultPaymentMethodId: string | null;
  stripeCustomerId: string | null;
}

interface TransitionRow {
  id: number;
  externalId: string;
}

const defaultExecutor: AutoTopUpTransitionQueryExecutor = {
  query: <T>(statement: Prisma.Sql) => prisma.$queryRaw<T[]>(statement),
};

const defaultTransactionExecutor: AutoTopUpTransitionTransactionExecutor = {
  transaction: (operation) =>
    prisma.$transaction((tx) =>
      operation({
        query: <T>(statement: Prisma.Sql) => tx.$queryRaw<T[]>(statement),
      }),
    ),
};

function decimalEquals(
  left: Prisma.Decimal | null,
  right: Prisma.Decimal | null,
): boolean {
  if (left === null || right === null) {
    return left === right;
  }
  return left.equals(right);
}

function ownerPredicate(owner: LedgerOwner): Prisma.Sql {
  return isUserOwner(owner)
    ? Prisma.sql`user_id = ${owner.userId} AND organization_id IS NULL`
    : Prisma.sql`organization_id = ${owner.organizationId} AND user_id IS NULL`;
}

/**
 * Capture the live PostgreSQL row version at the actual charge boundary.
 * Settings and provider identifiers are read in the same statement as `xmin`,
 * so the token is never paired with stale Prisma-model data.
 */
export async function captureAutoTopUpAttempt(
  expected: AutoTopUpAttemptExpectation,
  executor: AutoTopUpTransitionQueryExecutor = defaultExecutor,
): Promise<AutoTopUpAttemptSnapshot | null> {
  const rows = await executor.query<AttemptRow>(Prisma.sql`
    SELECT
      xmin::text AS "rowVersion",
      auto_top_up_enabled AS "autoTopUpEnabled",
      auto_top_up_amount_usd AS "autoTopUpAmountUsd",
      auto_top_up_threshold_credits AS "autoTopUpThresholdCredits",
      auto_top_up_max_monthly_usd AS "autoTopUpMaxMonthlyUsd",
      default_payment_method_id AS "defaultPaymentMethodId",
      stripe_customer_id AS "stripeCustomerId"
    FROM billing_accounts
    WHERE id = ${expected.accountId}
      AND ${ownerPredicate(expected.owner)}
    LIMIT 1
  `);
  const row = rows[0];
  if (
    row === undefined ||
    !row.autoTopUpEnabled ||
    row.autoTopUpAmountUsd === null ||
    !row.autoTopUpAmountUsd.equals(expected.amountUsd) ||
    row.autoTopUpThresholdCredits === null ||
    !row.autoTopUpThresholdCredits.equals(expected.thresholdCredits) ||
    !decimalEquals(row.autoTopUpMaxMonthlyUsd, expected.maxMonthlyUsd) ||
    row.defaultPaymentMethodId !== expected.paymentMethodId
  ) {
    return null;
  }

  if (
    expected.kind === 'provider-call' &&
    row.stripeCustomerId !== expected.customerId
  ) {
    return null;
  }

  return {
    accountId: expected.accountId,
    owner: expected.owner,
    rowVersion: row.rowVersion,
  };
}

/**
 * Own one enabled -> disabled transition only when the account still has the
 * row version captured at the provider boundary. The transaction result is
 * awaited before the occurrence identity is allocated or exposed. A zero-row
 * result is a normal stale/lost-race outcome and must never be retried with a
 * fresh token.
 */
export async function claimAutoTopUpDisableTransition(
  snapshot: AutoTopUpAttemptSnapshot,
  reason: AutoTopUpDisableReason,
  paymentIntentId: string | null,
  executor: AutoTopUpTransitionTransactionExecutor = defaultTransactionExecutor,
): Promise<AutoTopUpDisableTransition | null> {
  const row = await executor.transaction(async (queryExecutor) => {
    const rows = await queryExecutor.query<TransitionRow>(Prisma.sql`
      UPDATE billing_accounts
      SET auto_top_up_enabled = false,
          auto_top_up_disabled_reason = ${reason},
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ${snapshot.accountId}
        AND ${ownerPredicate(snapshot.owner)}
        AND auto_top_up_enabled = true
        AND xmin::text = ${snapshot.rowVersion}
      RETURNING id, external_id AS "externalId"
    `);
    return rows[0] ?? null;
  });
  if (row === null) {
    return null;
  }

  return {
    transitionId: randomUUID(),
    accountId: row.id,
    accountExternalId: row.externalId,
    owner: snapshot.owner,
    reason,
    paymentIntentId,
  };
}
