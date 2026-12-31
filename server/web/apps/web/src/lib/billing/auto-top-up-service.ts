import { safeErrorMeta } from '@canopy/backend-logging';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';

import { Prisma } from '../../../generated/client';

import { findOrCreateBillingAccount } from './account-service';
import {
  makeSafeEnqueueBillingEmail,
  resolveBillingEmailOwnerContext,
} from './billing-email-recipients';
import { BillingServiceError } from './billing-errors';
import {
  captureAutoTopUpAttempt,
  claimAutoTopUpDisableTransition,
  type AutoTopUpAttemptSnapshot,
  type AutoTopUpDisableReason,
} from './auto-top-up-transition';
import {
  AI_CREDIT_AUTO_TOP_UP_DEFAULT_AMOUNT_USD,
  AI_CREDIT_AUTO_TOP_UP_DEFAULT_THRESHOLD_CREDITS,
} from '@canopy/protocol/settings/auto-top-up-defaults';
import { getBalance } from './ledger-service';
import { isUserOwner, ownerWhere, type LedgerOwner } from './ledger-types';
import {
  assertValidTopUpAmountUsd,
  chargeTopUp,
  NO_SAVED_CARD_MESSAGE,
} from './top-up-service';

const log = loggerFor('billing/auto-top-up-service');

const safeEnqueueBillingEmail = makeSafeEnqueueBillingEmail(log);

const ZERO = new Prisma.Decimal(0);

const AUTO_TOP_UP_DEBOUNCE_MS = 2 * 60 * 1000;
const recentAutoTopUpAtByOwner = new Map<string, number>();

function ownerKey(owner: LedgerOwner): string {
  return isUserOwner(owner)
    ? `user:${owner.userId}`
    : `org:${owner.organizationId}`;
}

export interface AutoTopUpSettingsInput {
  enabled: boolean;
  amountUsd?: number;
  thresholdCredits?: number;
  maxMonthlyUsd?: number | null;
}

export interface AutoTopUpSettings {
  enabled: boolean;
  amountUsd: number | null;
  thresholdCredits: number | null;
  maxMonthlyUsd: number | null;
  disabledReason: string | null;
}

function assertNonNegative2Decimal(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new BillingServiceError(400, `${field} must be a finite number`);
  }
  if (value < 0) {
    throw new BillingServiceError(400, `${field} must not be negative`);
  }
  if (new Prisma.Decimal(value).decimalPlaces() > 2) {
    throw new BillingServiceError(
      400,
      `${field} must have at most 2 decimal places`,
    );
  }
  return value;
}

export async function updateAutoTopUpSettings(
  owner: LedgerOwner,
  input: AutoTopUpSettingsInput,
): Promise<AutoTopUpSettings> {
  const account = await findOrCreateBillingAccount(owner);

  if (!input.enabled) {
    const updated = await prisma.billingAccount.update({
      where: { id: account.id },
      data: { autoTopUpEnabled: false },
    });
    return toSettings(updated);
  }

  const amountUsd = assertValidTopUpAmountUsd(
    input.amountUsd ??
      account.autoTopUpAmountUsd?.toNumber() ??
      AI_CREDIT_AUTO_TOP_UP_DEFAULT_AMOUNT_USD,
  );
  const thresholdCredits = assertNonNegative2Decimal(
    input.thresholdCredits ??
      account.autoTopUpThresholdCredits?.toNumber() ??
      AI_CREDIT_AUTO_TOP_UP_DEFAULT_THRESHOLD_CREDITS,
    'thresholdCredits',
  );

  let maxMonthlyUsd: number | null;
  if (input.maxMonthlyUsd === null) {
    maxMonthlyUsd = null;
  } else if (input.maxMonthlyUsd !== undefined) {
    maxMonthlyUsd = assertNonNegative2Decimal(
      input.maxMonthlyUsd,
      'maxMonthlyUsd',
    );
  } else {
    maxMonthlyUsd = account.autoTopUpMaxMonthlyUsd?.toNumber() ?? null;
  }
  if (maxMonthlyUsd !== null && maxMonthlyUsd < amountUsd) {
    throw new BillingServiceError(
      400,
      'maxMonthlyUsd must be at least the top-up amount',
    );
  }

  const updated = await prisma.billingAccount.update({
    where: { id: account.id },
    data: {
      autoTopUpEnabled: true,
      autoTopUpAmountUsd: new Prisma.Decimal(amountUsd),
      autoTopUpThresholdCredits: new Prisma.Decimal(thresholdCredits),
      autoTopUpMaxMonthlyUsd:
        maxMonthlyUsd === null ? null : new Prisma.Decimal(maxMonthlyUsd),
      autoTopUpDisabledReason: null,
    },
  });
  return toSettings(updated);
}

export async function getAutoTopUpSettings(
  owner: LedgerOwner,
): Promise<AutoTopUpSettings> {
  const account = await findOrCreateBillingAccount(owner);
  return toSettings(account);
}

export function toSettings(account: {
  autoTopUpEnabled: boolean;
  autoTopUpAmountUsd: Prisma.Decimal | null;
  autoTopUpThresholdCredits: Prisma.Decimal | null;
  autoTopUpMaxMonthlyUsd: Prisma.Decimal | null;
  autoTopUpDisabledReason: string | null;
}): AutoTopUpSettings {
  return {
    enabled: account.autoTopUpEnabled,
    amountUsd: account.autoTopUpAmountUsd?.toNumber() ?? null,
    thresholdCredits: account.autoTopUpThresholdCredits?.toNumber() ?? null,
    maxMonthlyUsd: account.autoTopUpMaxMonthlyUsd?.toNumber() ?? null,
    disabledReason: account.autoTopUpDisabledReason,
  };
}

function startOfMonthUtc(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

function usdAmountFromMetadata(
  metadata: Prisma.JsonValue | null,
): Prisma.Decimal {
  if (
    typeof metadata === 'object' &&
    metadata !== null &&
    !Array.isArray(metadata) &&
    'usdAmount' in metadata
  ) {
    const raw = metadata.usdAmount;
    if (typeof raw === 'string' || typeof raw === 'number') {
      try {
        const parsed = new Prisma.Decimal(raw);
        return parsed.isFinite() ? parsed : ZERO;
      } catch {
        return ZERO;
      }
    }
  }
  return ZERO;
}

async function monthToDateAutoSpendUsd(
  owner: LedgerOwner,
  since: Date,
): Promise<Prisma.Decimal> {
  const rows = await prisma.aiCreditLedgerEntry.findMany({
    where: {
      ...ownerWhere(owner),
      transactionType: 'AUTO_TOP_UP',
      createdAt: { gte: since },
    },
    select: { metadata: true },
  });
  return rows.reduce(
    (acc, row) => acc.plus(usdAmountFromMetadata(row.metadata)),
    ZERO,
  );
}

export async function getMonthlyAutoTopUpSpendUsd(
  owner: LedgerOwner,
  opts?: { now?: Date },
): Promise<number> {
  const now = opts?.now ?? new Date();
  const spend = await monthToDateAutoSpendUsd(owner, startOfMonthUtc(now));
  return spend.toNumber();
}

export async function maybeAutoTopUp(
  owner: LedgerOwner,
  opts?: { now?: Date },
): Promise<void> {
  const now = opts?.now ?? new Date();
  try {
    const account = await findOrCreateBillingAccount(owner);

    if (
      !account.autoTopUpEnabled ||
      account.defaultPaymentMethodId == null ||
      account.autoTopUpAmountUsd == null ||
      account.autoTopUpThresholdCredits == null
    ) {
      return;
    }
    const amountUsd = account.autoTopUpAmountUsd;
    const thresholdCredits = account.autoTopUpThresholdCredits;
    const maxMonthlyUsd = account.autoTopUpMaxMonthlyUsd;

    const balance = await getBalance(owner);
    if (new Prisma.Decimal(balance.balanceCredits).gte(thresholdCredits)) {
      return;
    }

    if (maxMonthlyUsd != null) {
      const monthToDate = await monthToDateAutoSpendUsd(
        owner,
        startOfMonthUtc(now),
      );
      if (monthToDate.plus(amountUsd).gt(maxMonthlyUsd)) {
        log.info('Skipping auto-top-up: monthly cap reached', {
          owner: ownerKey(owner),
        });
        return;
      }
    }

    const key = ownerKey(owner);
    const nowMs = now.getTime();
    const last = recentAutoTopUpAtByOwner.get(key);
    if (last !== undefined && nowMs - last < AUTO_TOP_UP_DEBOUNCE_MS) {
      return;
    }
    for (const [entryKey, entryAt] of recentAutoTopUpAtByOwner) {
      if (nowMs - entryAt >= AUTO_TOP_UP_DEBOUNCE_MS) {
        recentAutoTopUpAtByOwner.delete(entryKey);
      }
    }
    recentAutoTopUpAtByOwner.set(key, nowMs);

    let attemptSnapshot: AutoTopUpAttemptSnapshot | null = null;
    let failedPaymentIntentId: string | null = null;

    try {
      await chargeTopUp({
        owner,
        amountUsd: amountUsd.toNumber(),
        transactionType: 'AUTO_TOP_UP',
        autoTopUpAttemptObserver: {
          async onAttemptBoundary(boundary) {
            attemptSnapshot = null;
            try {
              if (!new Prisma.Decimal(boundary.amountUsd).equals(amountUsd)) {
                return;
              }
              attemptSnapshot = await captureAutoTopUpAttempt({
                kind: boundary.kind,
                accountId: boundary.accountId,
                owner: boundary.owner,
                amountUsd,
                thresholdCredits,
                maxMonthlyUsd,
                paymentMethodId: boundary.paymentMethodId,
                customerId: boundary.customerId,
              });
            } catch (error) {
              log.warn('Failed to capture auto-top-up attempt state', {
                owner: key,
                billingAccountId: boundary.accountId,
                captureStatus: 'failed',
                ...safeErrorMeta(error),
              });
            }
          },
          onProviderFailure(failure) {
            failedPaymentIntentId = failure.paymentIntentId;
          },
        },
      });
    } catch (error) {
      const reason = autoDisableReason(error);
      if (reason && attemptSnapshot !== null) {
        const transition = await claimAutoTopUpDisableTransition(
          attemptSnapshot,
          reason,
          failedPaymentIntentId,
        ).catch((disableError: unknown) => {
          log.error('Failed to auto-disable auto-top-up after charge failure', {
            owner: key,
            billingAccountId: account.id,
            transitionStatus: 'write_failed',
            ...safeErrorMeta(disableError),
          });
          return null;
        });
        if (transition !== null) {
          const ownerContext = await resolveBillingEmailOwnerContext(
            owner,
            log,
          );
          await safeEnqueueBillingEmail(owner, 'auto-top-up-disabled', {
            reason: transition.reason,
            paymentIntentId: transition.paymentIntentId,
            transitionId: transition.transitionId,
            ownerContext,
          });
        }
      }
      throw error;
    }
  } catch (error) {
    log.error('Auto-top-up attempt failed', {
      owner: ownerKey(owner),
      error,
    });
  }
}

function autoDisableReason(error: unknown): AutoTopUpDisableReason | null {
  if (error instanceof BillingServiceError) {
    if (error.status === 402) {
      return 'card_declined';
    }
    if (error.status === 409 && error.message === NO_SAVED_CARD_MESSAGE) {
      return NO_SAVED_CARD_MESSAGE;
    }
    return null;
  }
  return null;
}
