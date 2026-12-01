// ---------------------------------------------------------------------------
// Auto-top-up trigger + settings (CAN-1038 / T12).
//
// Two concerns for the `BillingAccount` auto-top-up columns:
//   - `updateAutoTopUpSettings` — validate + persist the settings (shared by the
//     personal and org OWNER routes), clearing the disabled reason on re-enable.
//   - `maybeAutoTopUp` — the fire-and-forget trigger the proxy calls AFTER a
//     Canopy-wallet/org-pool debit. Modeled on `on-demand-grants.ts` (unlocked
//     pre-check → decision) but the actual grant goes through Stripe + the
//     webhook, not a synchronous ledger write. NEVER THROWS.
//
// The single charge path is `top-up-service.chargeTopUp` — the webhook remains
// the only credit-grant path, so this module never writes a credit row.
//
// SERVER-ONLY: reads Prisma + drives Stripe (via `chargeTopUp`).
// ---------------------------------------------------------------------------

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

// Best-effort billing-email enqueue shared across every billing service; a
// notification failure never changes `maybeAutoTopUp`'s never-throw contract.
// See `makeSafeEnqueueBillingEmail`.
const safeEnqueueBillingEmail = makeSafeEnqueueBillingEmail(log);

const ZERO = new Prisma.Decimal(0);

/**
 * Per-instance debounce so a burst of near-simultaneous below-threshold debits
 * (deliver-then-debit is fire-and-forget) does not fire multiple auto-top-ups
 * before the first charge's webhook lands and updates the ledger. This is a
 * same-instance guard only; the deterministic Stripe idempotency key in
 * `chargeTopUp` (60s bucket) collapses cross-instance duplicates of the same
 * amount. Accepts eventual consistency rather than a hard lock across a Stripe
 * round-trip (see the plan's Idempotency notes).
 */
const AUTO_TOP_UP_DEBOUNCE_MS = 2 * 60 * 1000;
const recentAutoTopUpAtByOwner = new Map<string, number>();

function ownerKey(owner: LedgerOwner): string {
  return isUserOwner(owner)
    ? `user:${owner.userId}`
    : `org:${owner.organizationId}`;
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export interface AutoTopUpSettingsInput {
  enabled: boolean;
  amountUsd?: number;
  thresholdCredits?: number;
  /**
   * Monthly auto-spend cap in USD. Tri-state:
   *   - a number → set/replace the cap (validated `>= amountUsd`);
   *   - `null` → clear the cap ("Set to unlimited" — uncapped auto-refill);
   *   - omitted (`undefined`) → leave the persisted value unchanged.
   */
  maxMonthlyUsd?: number | null;
}

export interface AutoTopUpSettings {
  enabled: boolean;
  amountUsd: number | null;
  thresholdCredits: number | null;
  maxMonthlyUsd: number | null;
  disabledReason: string | null;
}

/** Validate a non-negative finite 2-decimal USD/credit value. */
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

/**
 * Validate + persist the account's auto-top-up settings. Shared by the personal
 * and org OWNER routes. When enabling, the amount / threshold / max-monthly are
 * all required and validated (the amount must be a valid top-up amount and the
 * monthly cap must be at least one top-up); the disabled reason is cleared.
 * When disabling, the tuning fields are left as-is (so a later re-enable can
 * reuse them) and only `autoTopUpEnabled` flips off.
 */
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

  // The per-refill increment and low-balance trigger are hidden tuning fields in
  // the auto-top-up UX (CAN-1040 / T17): when the caller omits them, fall back to
  // the persisted value, then to the catalog default, so a bare `enabled: true`
  // toggle arms the trigger without asking the user for them.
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

  // Monthly cap is tri-state: explicit null clears it (unlimited), a number
  // replaces it (validated below), and omitted preserves the persisted value.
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
      // Clear a prior auto-disable so re-enabling actually re-arms the trigger.
      autoTopUpDisabledReason: null,
    },
  });
  return toSettings(updated);
}

/**
 * Read the owner's current auto-top-up settings (creating the billing account on
 * first use). The read-side companion to {@link updateAutoTopUpSettings}, shared
 * by the credits-summary DTO and any settings display. Reuses the same field
 * mapping the writer returns.
 */
export async function getAutoTopUpSettings(
  owner: LedgerOwner,
): Promise<AutoTopUpSettings> {
  const account = await findOrCreateBillingAccount(owner);
  return toSettings(account);
}

function toSettings(account: {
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

// ---------------------------------------------------------------------------
// Trigger
// ---------------------------------------------------------------------------

/** UTC start-of-month for the month-to-date auto-spend cap window. */
function startOfMonthUtc(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

/** Read a numeric `usdAmount` off a ledger row's JSON metadata; `0` if absent. */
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

/**
 * Month-to-date auto-top-up spend for an owner: Σ `usdAmount` metadata on this
 * owner's `AUTO_TOP_UP` ledger rows since start-of-month. Manual `PURCHASE` rows
 * are intentionally excluded — only the auto path counts against the auto cap.
 * The rows are written by the webhook, so this reconciles once each charge lands
 * (eventual consistency, per the plan's Idempotency notes).
 */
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

/**
 * Month-to-date auto-top-up spend for an owner as a plain USD number, computed
 * from the same start-of-month window the auto-top-up cap enforces. Exported so
 * the credits-summary DTO's Claude-style auto-spend meter shows exactly what the
 * cap measures. Reuses {@link monthToDateAutoSpendUsd}.
 */
export async function getMonthlyAutoTopUpSpendUsd(
  owner: LedgerOwner,
  opts?: { now?: Date },
): Promise<number> {
  const now = opts?.now ?? new Date();
  const spend = await monthToDateAutoSpendUsd(owner, startOfMonthUtc(now));
  return spend.toNumber();
}

/**
 * Consider firing an auto-top-up for `owner` after a debit drew the balance
 * down. NEVER THROWS: every failure path is caught + logged and degrades to a
 * no-op, so a billing hiccup never breaks the fire-and-forget proxy call it runs
 * from. Owner-generic (`LedgerOwner`), so the same trigger serves the user wallet
 * and the org pool.
 */
export async function maybeAutoTopUp(
  owner: LedgerOwner,
  opts?: { now?: Date },
): Promise<void> {
  const now = opts?.now ?? new Date();
  try {
    const account = await findOrCreateBillingAccount(owner);

    // Required settings gate. A null `autoTopUpMaxMonthlyUsd` is UNLIMITED
    // (uncapped auto-refill), not "disabled" — only the amount / threshold /
    // saved card are hard prerequisites for a charge.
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
    const maxMonthlyUsd = account.autoTopUpMaxMonthlyUsd; // null = unlimited

    // Above threshold: nothing to do.
    const balance = await getBalance(owner);
    if (new Prisma.Decimal(balance.balanceCredits).gte(thresholdCredits)) {
      return;
    }

    // Monthly cap (when set): a top-up that would push month-to-date auto spend
    // over the configured ceiling is skipped. A null cap means unlimited, so this
    // check is bypassed entirely.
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

    // Debounce: skip if we fired for this owner very recently (same instance).
    const key = ownerKey(owner);
    const nowMs = now.getTime();
    const last = recentAutoTopUpAtByOwner.get(key);
    if (last !== undefined && nowMs - last < AUTO_TOP_UP_DEBOUNCE_MS) {
      return;
    }
    // Bound the map: evict entries older than the debounce window so it cannot
    // grow without limit over the lifetime of a long-lived instance (one entry
    // per owner that ever hit the below-threshold path).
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
            // A failed or non-matching read invalidates the closure; never
            // retain an older token or refresh it after the provider fails.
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
      // A real charge failure (card decline, or no saved card) auto-disables the
      // feature so we do not retry a dead card on every subsequent debit.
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
        // Only the invocation that owns the persisted enabled -> disabled
        // transition may notify. Stale attempts and concurrent losers stop here.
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

/**
 * The disabled reason to stamp when a charge attempt fails, or `null` when the
 * failure is transient (e.g. Stripe unconfigured / server error) and should not
 * disarm the feature. A card decline or a missing saved card disarms it.
 */
function autoDisableReason(error: unknown): AutoTopUpDisableReason | null {
  if (error instanceof BillingServiceError) {
    if (error.status === 402) {
      return 'card_declined';
    }
    if (error.status === 409 && error.message === NO_SAVED_CARD_MESSAGE) {
      return NO_SAVED_CARD_MESSAGE;
    }
    // 503 (Stripe unconfigured) / other → transient, keep enabled.
    return null;
  }
  return null;
}
