import { requireNonPersonalOrganization } from '@/lib/teams/personal-organization';
// ---------------------------------------------------------------------------
// AI credit ledger service (CAN-1025 / T10).
//
// The concurrency-safe read/write core over the append-only
// `ai_credit_ledger_entries` table. `credit()` grants/purchases/refunds,
// `debit()` records USAGE, `getBalance()` reads the current spendable balance
// and its origin split. Route handlers, top-up jobs, and the proxy land in
// downstream tickets; T10 is service-only.
//
// Concurrency: every write locks the owner row (`SELECT id ... FOR UPDATE`)
// inside a Serializable `$transaction`, mirroring `team-service.ts`. This is
// the atomic check-and-debit that closes the Canopy-path equivalent of the
// CAN-771 cross-instance concurrency gap. Serialization failures are retried
// from scratch with a small jittered bound; an exhausted conflict still reaches
// the caller unchanged for boundary-specific mapping.
//
// FIFO FRONTIER CURSOR: the authoritative balance is always a single SQL
// `SUM(amount_credits)`, but the per-origin consumption split needs a FIFO walk
// over the owner's positive rows. Re-walking ALL positive rows on every USAGE
// debit is unbounded — the historical daily drip wrote a positive row per user
// per day, so that walk grows without bound on the hottest path (every proxied LLM
// request). So each write persists a `frontierEntryId` / `frontierConsumedCredits`
// cursor pointing at the oldest positive row still carrying unspent balance, and
// the next debit scans only the live tail from there. The cursor is a HINT that
// is always cross-checked against the authoritative balance: a non-null cursor
// is trusted only when its unspent tail reconciles with the SUM, and a null
// ("fully consumed") cursor only when the balance is ≤ 0. Any mismatch — missing
// cursor, stale/corrupt cursor, or a future writer that skips maintaining it —
// falls back to the exact full-history walk, so correctness never depends on the
// cursor and it self-heals on the next write. Even an undetected wrong cursor
// could only skew the reported split/overdraft metadata, never the balance (the
// SUM stays authoritative). Credits only extend the tail (they never move the
// frontier unless they revive a drained/overdrafted wallet), so they carry the
// cursor forward without a walk.
//
// DELIBERATE DECIMAL DEVIATION (decision 8): balance math here is EXACT and must
// never use the repo's lossy `.toNumber()` + JS `+=` accumulation pattern
// (run-service.ts, telemetry), which drifts at 6 dp. The authoritative balance
// is a single SQL `SUM(amount_credits)` hydrated straight into a
// `Prisma.Decimal`; the one add/subtract is done with `Prisma.Decimal`
// (`.plus/.minus/.lt`), and conversion to `Number` happens only at the API
// boundary. `balance_after_credits` is a per-row snapshot; the SUM stays the
// source of truth.
// ---------------------------------------------------------------------------

import { prisma } from '@/lib/prisma';
import {
  isUniqueConstraintError,
  SERIALIZABLE,
  withSerializationRetry,
} from '@/lib/prisma-serializable';
import { Prisma } from '../../../generated/client';
import type { AiCreditTransactionType } from '../../../generated/client';
import { AI_CREDIT_USD_PER_CREDIT, AI_CREDIT_VALIDITY_DAYS } from './catalog';
import { LedgerServiceError } from './ledger-errors';
import {
  computeConsumptionSplit,
  isUserOwner,
  ownerLock,
  ownerWhere,
  totalPositiveCredits,
  type ConsumptionResult,
  type ConsumptionSplit,
  type FifoLedgerRow,
  type FrontierPosition,
  type LedgerBalance,
  type LedgerEntryResult,
  type LedgerOwner,
} from './ledger-types';
import { LEDGER_CREDIT_SCALE } from './credit-sale-math';

/** Metadata schema version stamped on every service-written row. */
const LEDGER_METADATA_SCHEMA_VERSION = 1;

/** Milliseconds in one day — used to derive the default credit expiry window. */
const DAY_MS = 24 * 60 * 60 * 1000;

const ZERO = new Prisma.Decimal(0);

/**
 * Parse a caller amount into an exact `Prisma.Decimal`, converting decimal.js
 * parse failures and non-finite inputs into a typed `LedgerServiceError(400)`
 * (the module's error contract) instead of a raw thrown decimal.js error.
 * Quantizes to the 6-dp column scale so the stored `amount_credits` and the
 * JS-computed `balance_after_credits` cannot diverge from DB rounding.
 */
function parseCreditAmount(
  amountCredits: Prisma.Decimal | number | string,
): Prisma.Decimal {
  let parsed: Prisma.Decimal;
  try {
    parsed = new Prisma.Decimal(amountCredits);
  } catch {
    throw new LedgerServiceError(400, 'amountCredits must be a numeric value');
  }
  if (!parsed.isFinite()) {
    throw new LedgerServiceError(400, 'amountCredits must be a finite number');
  }
  return parsed.toDecimalPlaces(LEDGER_CREDIT_SCALE);
}

const LEDGER_RESULT_SELECT = {
  externalId: true,
  transactionType: true,
  amountCredits: true,
  balanceAfterCredits: true,
  reason: true,
  createdAt: true,
} satisfies Prisma.AiCreditLedgerEntrySelect;

/** Result select plus `id`, needed to self-reference the frontier cursor. */
const LEDGER_CREATE_SELECT = {
  ...LEDGER_RESULT_SELECT,
  id: true,
} satisfies Prisma.AiCreditLedgerEntrySelect;

/**
 * Result select plus the owner columns, used only by the idempotency lookup so a
 * matched row's owner can be validated against the requesting owner before it is
 * returned as an idempotent replay (CAN-1540). The `idempotency_key` unique index
 * is global (not owner-scoped), so an arbitrary caller-supplied key that collides
 * across two different accounts must be rejected rather than silently returning
 * the other account's row.
 */
const LEDGER_IDEMPOTENCY_SELECT = {
  ...LEDGER_RESULT_SELECT,
  userId: true,
  organizationId: true,
} satisfies Prisma.AiCreditLedgerEntrySelect;

interface LedgerRow {
  externalId: string;
  transactionType: AiCreditTransactionType;
  amountCredits: Prisma.Decimal;
  balanceAfterCredits: Prisma.Decimal;
  reason: string;
  createdAt: Date;
}

interface SumRow {
  sum: Prisma.Decimal | string | null;
}

type IdempotencyColumn =
  | 'stripePaymentIntentId'
  | 'usageRequestId'
  | 'idempotencyKey';

interface IdempotencyKey {
  column: IdempotencyColumn;
  value: string;
}

/** A ledger row matched by idempotency key, plus its owner for validation. */
interface IdempotencyMatch {
  row: LedgerRow;
  userId: number | null;
  organizationId: number | null;
}

/** JSON-safe deep copy into a Prisma-accepted input value (no `as`). */
function toPrismaJsonValue(value: unknown): Prisma.InputJsonValue {
  const parsed: Prisma.InputJsonValue = JSON.parse(JSON.stringify(value));
  return parsed;
}

function toEntryResult(row: LedgerRow, idempotent: boolean): LedgerEntryResult {
  return {
    externalId: row.externalId,
    transactionType: row.transactionType,
    amountCredits: row.amountCredits.toNumber(),
    balanceAfterCredits: row.balanceAfterCredits.toNumber(),
    reason: row.reason,
    createdAt: row.createdAt,
    idempotent,
  };
}

/** Exact `SUM(amount_credits)` for an owner; empty ledger → `Decimal(0)`. */
async function sumBalance(
  client: Prisma.TransactionClient,
  owner: LedgerOwner,
): Promise<Prisma.Decimal> {
  const rows = isUserOwner(owner)
    ? await client.$queryRaw<SumRow[]>`
        SELECT SUM(amount_credits) AS sum
        FROM ai_credit_ledger_entries
        WHERE user_id = ${owner.userId}`
    : await client.$queryRaw<SumRow[]>`
        SELECT SUM(amount_credits) AS sum
        FROM ai_credit_ledger_entries
        WHERE organization_id = ${owner.organizationId}`;
  return new Prisma.Decimal(rows[0]?.sum ?? 0);
}

/**
 * Positive (spendable) rows ordered FIFO for consumption bucketing. When
 * `fromEntryId` is given, only the live tail from the frontier row onward is
 * loaded (`id >= fromEntryId`); id order matches createdAt order for all
 * `now()`-stamped rows, which is every row the service writes.
 */
async function loadPositiveRows(
  client: Prisma.TransactionClient,
  owner: LedgerOwner,
  fromEntryId?: number,
): Promise<FifoLedgerRow[]> {
  const rows = await client.aiCreditLedgerEntry.findMany({
    where: {
      ...ownerWhere(owner),
      amountCredits: { gt: 0 },
      ...(fromEntryId !== undefined ? { id: { gte: fromEntryId } } : {}),
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, amountCredits: true, transactionType: true },
  });
  // Targeted reclamations remove only previously unspent drip lots. Deduct
  // their allocations before FIFO replay so ordinary spending never shifts a
  // clawback into purchased/allotment credits. Accounting rows remain immutable.
  if (!isUserOwner(owner) || !rows.length) return rows;
  const reclaimed = await client.$queryRaw<
    Array<{ entryId: number; reclaimed: Prisma.Decimal }>
  >`
    SELECT (allocation->>'entryId')::integer AS "entryId",
      SUM((allocation->>'credits')::numeric) AS reclaimed
    FROM ai_credit_ledger_entries,
      LATERAL jsonb_array_elements(metadata->'dripReclaims') AS allocation
    WHERE user_id = ${owner.userId} AND transaction_type = 'GRANT'
      AND amount_credits < 0 AND idempotency_key LIKE 'abuse:%'
    GROUP BY (allocation->>'entryId')::integer`;
  const allocations = new Map(
    reclaimed.map((row) => [row.entryId, row.reclaimed]),
  );
  return rows.map((row) => {
    const amount = row.amountCredits.minus(allocations.get(row.id) ?? ZERO);
    if (
      amount.lt(0) ||
      (allocations.has(row.id) && row.transactionType !== 'DAILY_DRIP')
    ) {
      throw new LedgerServiceError(500, 'Invalid drip reclamation allocation');
    }
    return { ...row, amountCredits: amount };
  });
}

/**
 * The FIFO frontier cursor stamped on the owner's most recent row, or `null`
 * when the owner has no rows at all. A non-null result with `entryId === null`
 * means every positive row is already consumed / overdrafted.
 */
async function readFrontier(
  client: Prisma.TransactionClient,
  owner: LedgerOwner,
): Promise<FrontierPosition | null> {
  const latest = await client.aiCreditLedgerEntry.findFirst({
    where: ownerWhere(owner),
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { frontierEntryId: true, frontierConsumedCredits: true },
  });
  if (!latest) {
    return null;
  }
  return {
    entryId: latest.frontierEntryId,
    consumed: latest.frontierConsumedCredits ?? ZERO,
  };
}

interface FifoWindow {
  windowRows: FifoLedgerRow[];
  startConsumed: Prisma.Decimal; // spent prefix to skip before attributing
}

/**
 * Resolve the positive-row window and consumed prefix a FIFO walk should start
 * from. Uses the maintained frontier cursor when present (bounded live-tail
 * scan); falls back to the exact full-history walk whenever the cursor is absent
 * or inconsistent with the authoritative balance, which also re-establishes a
 * correct cursor on the resulting write.
 *
 * The balance cross-check covers BOTH cursor states, so a wrong cursor always
 * self-heals: a non-null cursor is trusted only when the unspent tail it points
 * at (`Σ tail positives − spent prefix`) exactly equals the SUM-based balance;
 * a null cursor ("fully consumed") is trusted only when the balance agrees it is
 * ≤ 0. Any mismatch — a stale/corrupt cursor, or a future write path that
 * touches the table without maintaining it — drops through to the full walk.
 * Balance accounting never depends on this (the SUM is always authoritative);
 * the cross-check protects the per-origin consumption split + frontier metadata
 * that CAN-1224's age-based (30-day) purchased-credit expiry sweeper
 * (`credit-expiry-service.ts`) relies on.
 */
async function resolveFifoWindow(
  client: Prisma.TransactionClient,
  owner: LedgerOwner,
  balance: Prisma.Decimal,
  frontier: FrontierPosition | null,
): Promise<FifoWindow> {
  if (frontier?.entryId != null) {
    const windowRows = await loadPositiveRows(client, owner, frontier.entryId);
    // Trust the bounded scan only if its unspent tail reconciles with the
    // authoritative balance; otherwise the cursor is stale — fall through.
    const tailUnspent = totalPositiveCredits(windowRows).minus(
      frontier.consumed,
    );
    if (tailUnspent.equals(balance)) {
      return { windowRows, startConsumed: frontier.consumed };
    }
  } else if (frontier != null && !balance.gt(0)) {
    // Cursor says fully consumed and the balance agrees: no unspent positives.
    return { windowRows: [], startConsumed: ZERO };
  }
  // No cursor, a null cursor that disagrees (balance > 0), or a stale non-null
  // cursor: exact full-history walk. `consumedPrefix` (= total positives −
  // balance) is the amount prior debits drew down, re-establishing the cursor.
  const windowRows = await loadPositiveRows(client, owner);
  const consumedPrefix = totalPositiveCredits(windowRows).minus(balance);
  return {
    windowRows,
    startConsumed: consumedPrefix.gt(0) ? consumedPrefix : ZERO,
  };
}

function toIdempotencyMatch(
  row:
    | (LedgerRow & { userId: number | null; organizationId: number | null })
    | null,
): IdempotencyMatch | null {
  if (!row) {
    return null;
  }
  const { userId, organizationId, ...result } = row;
  return { row: result, userId, organizationId };
}

async function findByIdempotencyKey(
  client: Prisma.TransactionClient,
  key: IdempotencyKey,
): Promise<IdempotencyMatch | null> {
  if (key.column === 'stripePaymentIntentId') {
    return toIdempotencyMatch(
      await client.aiCreditLedgerEntry.findUnique({
        where: { stripePaymentIntentId: key.value },
        select: LEDGER_IDEMPOTENCY_SELECT,
      }),
    );
  }
  if (key.column === 'idempotencyKey') {
    return toIdempotencyMatch(
      await client.aiCreditLedgerEntry.findUnique({
        where: { idempotencyKey: key.value },
        select: LEDGER_IDEMPOTENCY_SELECT,
      }),
    );
  }
  return toIdempotencyMatch(
    await client.aiCreditLedgerEntry.findUnique({
      where: { usageRequestId: key.value },
      select: LEDGER_IDEMPOTENCY_SELECT,
    }),
  );
}

/**
 * The generic caller-supplied `idempotencyKey` is unique GLOBALLY at the DB level
 * but owner-scoped BY POLICY: a match is only a valid replay when it belongs to the
 * requesting owner. The semantic `stripePaymentIntentId` / `usageRequestId` columns
 * are genuinely globally-unique external identifiers and are not owner-checked here.
 */
function resolveIdempotentRow(
  owner: LedgerOwner,
  key: IdempotencyKey,
  match: IdempotencyMatch,
): LedgerRow {
  if (key.column === 'idempotencyKey') {
    const ownerMatches = isUserOwner(owner)
      ? match.userId === owner.userId
      : match.organizationId === owner.organizationId;
    if (!ownerMatches) {
      throw new LedgerServiceError(
        409,
        'Idempotency-Key already used for a different account',
      );
    }
  }
  return match.row;
}

interface WriteComputation {
  frontierEntryId: number | null;
  frontierConsumed: Prisma.Decimal;
  frontierSelf: boolean; // point the cursor at the new row's own id post-insert
  serviceMetadata: Record<string, unknown>;
}

interface WriteComputeContext {
  tx: Prisma.TransactionClient;
  owner: LedgerOwner;
  balance: Prisma.Decimal; // pre-write balance
  newBalance: Prisma.Decimal; // post-write balance snapshot
  frontier: FrontierPosition | null;
}

/**
 * Context for a lock-time magnitude resolver. Unlike `WriteComputeContext` this
 * omits `newBalance` — the resolver runs BEFORE the magnitude (and therefore the
 * post-write balance) is known, with only the locked pre-write balance/frontier.
 */
interface ResolveMagnitudeContext {
  tx: Prisma.TransactionClient;
  owner: LedgerOwner;
  balance: Prisma.Decimal; // pre-write balance
  frontier: FrontierPosition | null;
}

interface ExecuteWriteOptions {
  owner: LedgerOwner;
  actorUserId?: number;
  // Exactly one of `magnitude` (fixed, credit/debit) or `resolveMagnitude`
  // (lock-time, expiry and clawback) is supplied. A fixed magnitude is validated
  // up-front; a resolved magnitude is validated under the lock.
  magnitude?: Prisma.Decimal; // positive; validated here
  resolveMagnitude?: (ctx: ResolveMagnitudeContext) => Promise<Prisma.Decimal>;
  sign: 1 | -1; // +1 credit, -1 debit
  transactionType: AiCreditTransactionType;
  reason: string;
  callerMetadata?: Record<string, unknown>;
  idempotency?: IdempotencyKey;
  // Explicit credit-expiry timestamp (G15 / CAN-1545) stamped on the inserted
  // row's `expires_at`. Undefined leaves it null (the row never age-expires).
  // `credit()` resolves the default for PURCHASE / AUTO_TOP_UP before calling.
  expiresAt?: Date;
  compute: (ctx: WriteComputeContext) => Promise<WriteComputation>;
}

function withLedgerWriteRetry<T>(operation: () => Promise<T>): Promise<T> {
  return withSerializationRetry(operation);
}

/**
 * Shared write skeleton for `credit`, `debit`, and `expireCredits`: idempotency
 * short-circuit → owner lock → exact balance + frontier read → (optional)
 * lock-time magnitude resolution with a `≤ 0` no-op path → op-specific `compute`
 * (overdraft guard / FIFO split + next frontier) → insert with a P2002
 * concurrent-insert recovery → self-reference the frontier cursor when the new
 * row is itself the oldest unspent row.
 *
 * Returns `null` only when a `resolveMagnitude` resolver yields `≤ 0` — the
 * nothing-left-to-expire guard. The fixed-magnitude callers
 * (`credit`/`debit`) never see `null`.
 */
async function executeWrite(
  options: ExecuteWriteOptions,
): Promise<LedgerEntryResult | null> {
  const {
    owner,
    actorUserId,
    magnitude,
    resolveMagnitude,
    sign,
    transactionType,
    reason,
    callerMetadata,
    idempotency,
    expiresAt,
    compute,
  } = options;

  if (!isUserOwner(owner))
    await requireNonPersonalOrganization(owner.organizationId);
  if (magnitude !== undefined && magnitude.lte(0)) {
    throw new LedgerServiceError(
      400,
      'amountCredits must be a positive magnitude',
    );
  }

  const where = ownerWhere(owner);

  try {
    return await withLedgerWriteRetry(() =>
      prisma.$transaction(
        async (tx) => {
          // 1. Idempotency short-circuit — the key is the contract; a reused key
          //    returns the existing row unchanged, ignoring the new amount.
          if (idempotency) {
            const existing = await findByIdempotencyKey(tx, idempotency);
            if (existing) {
              return toEntryResult(
                resolveIdempotentRow(owner, idempotency, existing),
                true,
              );
            }
          }

          // 2. Lock the owner row.
          const lock = ownerLock(owner);
          const lockRows =
            lock.table === 'users'
              ? await tx.$queryRaw<{ id: number }[]>`
            SELECT id FROM users WHERE id = ${lock.id} FOR UPDATE`
              : await tx.$queryRaw<{ id: number }[]>`
            SELECT id FROM organizations WHERE id = ${lock.id} FOR UPDATE`;
          if (lockRows.length === 0) {
            throw new LedgerServiceError(404, 'Owner not found');
          }

          // 3. Exact current balance + FIFO frontier cursor.
          const balance = await sumBalance(tx, owner);
          const frontier = await readFrontier(tx, owner);

          // 3b. Resolve the effective magnitude under the lock (expiry and
          //     clawback), or use the fixed magnitude. A resolver returning `≤ 0`
          //     is the no-op: return without inserting a row.
          let effectiveMagnitude: Prisma.Decimal;
          if (resolveMagnitude) {
            effectiveMagnitude = await resolveMagnitude({
              tx,
              owner,
              balance,
              frontier,
            });
            if (effectiveMagnitude.lte(0)) {
              return null;
            }
          } else if (magnitude !== undefined) {
            effectiveMagnitude = magnitude;
          } else {
            throw new LedgerServiceError(
              400,
              'executeWrite requires a magnitude or resolveMagnitude',
            );
          }

          // 4. Apply the signed magnitude.
          const signed =
            sign === 1 ? effectiveMagnitude : effectiveMagnitude.negated();
          const newBalance = balance.plus(signed);

          // 5. Op-specific work: overdraft guard (credit), FIFO split (debit), and
          //    the next frontier cursor + service metadata.
          const computed = await compute({
            tx,
            owner,
            balance,
            newBalance,
            frontier,
          });

          // 6. Service-owned metadata merged OVER caller metadata.
          const mergedMetadata: Record<string, unknown> = {
            ...(callerMetadata ?? {}),
            ...computed.serviceMetadata,
          };

          // Targeted drip allocations are reserved to the locked recovery writer.
          // Ordinary caller metadata must never fabricate accounting allocations.
          delete mergedMetadata.dripReclaims;

          // 7. Insert. A concurrent insert on the same idempotency key surfaces P2002,
          //    which aborts this transaction — recovery happens OUTSIDE it (below).
          const created = await tx.aiCreditLedgerEntry.create({
            data: {
              userId: where.userId,
              organizationId: where.organizationId,
              actorUserId,
              amountCredits: signed,
              balanceAfterCredits: newBalance,
              transactionType,
              reason,
              stripePaymentIntentId:
                idempotency?.column === 'stripePaymentIntentId'
                  ? idempotency.value
                  : undefined,
              usageRequestId:
                idempotency?.column === 'usageRequestId'
                  ? idempotency.value
                  : undefined,
              idempotencyKey:
                idempotency?.column === 'idempotencyKey'
                  ? idempotency.value
                  : undefined,
              metadata: toPrismaJsonValue(mergedMetadata),
              expiresAt,
              frontierEntryId: computed.frontierSelf
                ? null
                : computed.frontierEntryId,
              frontierConsumedCredits: computed.frontierConsumed,
            },
            select: LEDGER_CREATE_SELECT,
          });

          // 8. A credit that revives a drained/overdrafted wallet is itself the new
          //    oldest unspent row; its id is only known post-insert, so point the
          //    cursor at itself now. Same txn + owner lock — no one else observes
          //    the momentary null. (Only these frontier columns are ever updated;
          //    the accounting fields stay immutable.)
          if (computed.frontierSelf) {
            await tx.aiCreditLedgerEntry.update({
              where: { id: created.id },
              data: { frontierEntryId: created.id },
            });
          }
          return toEntryResult(created, false);
        },
        {
          ...SERIALIZABLE,
          timeout: 5_000,
        },
      ),
    );
  } catch (error) {
    // A concurrent insert on the same idempotency key raised P2002, which puts
    // the transaction into an aborted state — any query on `tx` would now fail
    // with `25P02`. Re-read on a FRESH connection (`prisma`, not the poisoned
    // `tx`) to return the committed winner. This is the idempotent-success path
    // for duplicate requests (e.g. simultaneous Stripe webhooks).
    if (idempotency && isUniqueConstraintError(error)) {
      const existing = await findByIdempotencyKey(prisma, idempotency);
      if (existing) {
        return toEntryResult(
          resolveIdempotentRow(owner, idempotency, existing),
          true,
        );
      }
    }
    throw error;
  }
}

export interface CreditOptions {
  owner: LedgerOwner;
  amountCredits: Prisma.Decimal | number | string; // positive magnitude
  transactionType: 'GRANT' | 'PURCHASE' | 'AUTO_TOP_UP' | 'REFUND';
  reason: string;
  stripePaymentIntentId?: string; // idempotency key (PURCHASE / AUTO_TOP_UP)
  /**
   * Optional request-level idempotency key mapped to the generic
   * `idempotencyKey` `@unique` column (CAN-1540 / CAN-1541). Used by the external
   * `/refund` path, which is a non-Stripe `REFUND` credit and therefore has no
   * `stripePaymentIntentId` to dedupe on — the `Idempotency-Key` header flows
   * here instead so a replayed refund returns the original row (`idempotent:
   * true`). Normalized like `adminAdjust`'s key: trimmed, empty/whitespace →
   * absent, `> 64` chars → a clean 400. Ignored when `stripePaymentIntentId` is
   * set (that semantic key wins).
   */
  idempotencyKey?: string;
  metadata?: Record<string, unknown>;
  /**
   * Explicit credit-expiry timestamp (G15 / CAN-1545). When set, the age-based
   * expiry sweep retires this row's surviving credits once `expiresAt <= now`.
   *   - `undefined` (default): PURCHASE / AUTO_TOP_UP rows default to
   *     `now + AI_CREDIT_VALIDITY_DAYS` (preserving today's age-based semantics);
   *     GRANT / REFUND stay null (never age-expire).
   *   - an explicit `Date`: used verbatim regardless of type (the removed ECW
   *     importer passed `now + 30d` on the GRANT rows it seeded so migrated
   *     purchased credits still expire).
   *   - explicit `null`: force "no age-expiry" even on a PURCHASE / AUTO_TOP_UP.
   */
  expiresAt?: Date | null;
  /**
   * The real base USD charged for a PURCHASE / AUTO_TOP_UP conversion (pre-fee).
   * Stamped verbatim as the row's `usdAmount` metadata. REQUIRED for accurate
   * accounting once the grant/sale rate diverges from the burn rate: the
   * auto-top-up monthly cap sums `usdAmount` off `AUTO_TOP_UP` rows, so deriving
   * it from `credits × burnRate` would badly under-count. When omitted, falls
   * back to `usdFromCredits(magnitude)` (only correct when the two rates match).
   */
  usdAmount?: Prisma.Decimal | number | string;
}

export interface DebitOptions {
  owner: LedgerOwner;
  /** Acting user for an organization-owned usage debit. */
  actorUserId?: number;
  amountCredits: Prisma.Decimal | number | string; // positive magnitude
  reason: string;
  usageRequestId: string; // required idempotency key
  metadata?: Record<string, unknown>;
}

function buildConversionMetadata(
  options: CreditOptions,
  magnitude: Prisma.Decimal,
): Record<string, unknown> {
  const metadata: Record<string, unknown> = {
    schemaVersion: LEDGER_METADATA_SCHEMA_VERSION,
    // `usdPerCredit` is ALWAYS the burn valuation (observed gateway cost), even
    // on PURCHASE / AUTO_TOP_UP rows that were actually converted at the
    // per-tier SALE price. It is NOT the rate the buyer paid — to recover the
    // USD charged for a grant row, use the explicit `usdAmount` stamped below,
    // never `amountCredits × usdPerCredit`.
    usdPerCredit: String(AI_CREDIT_USD_PER_CREDIT),
  };
  // PURCHASE / AUTO_TOP_UP rows are conversions from a USD charge; record the
  // originating USD amount for reconciliation (exact, not float). Prefer the
  // real charged base USD the caller passes (`options.usdAmount`) — the
  // auto-top-up monthly cap sums this — and only fall back to deriving it from
  // the burn rate when absent (correct just for legacy 1:1-rate callers).
  if (
    options.transactionType === 'PURCHASE' ||
    options.transactionType === 'AUTO_TOP_UP'
  ) {
    metadata.usdAmount =
      options.usdAmount !== undefined
        ? new Prisma.Decimal(options.usdAmount).toString()
        : usdFromCredits(magnitude).toString();
  }
  return metadata;
}

function buildUsageMetadata(walk: ConsumptionResult): Record<string, unknown> {
  return {
    schemaVersion: LEDGER_METADATA_SCHEMA_VERSION,
    consumption: {
      dripCredits: walk.consumed.dripCredits,
      allotmentCredits: walk.consumed.allotmentCredits,
      purchasedCredits: walk.consumed.purchasedCredits,
    },
    overdraftCredits: walk.overdraftCredits,
    usdPerCredit: String(AI_CREDIT_USD_PER_CREDIT),
  };
}

/**
 * Next frontier cursor for a credit. A credit only extends the tail: if unspent
 * positives already exist the frontier is unchanged (carry the hint forward). If
 * the wallet was drained (balance 0) or overdrafted (balance < 0), this credit
 * repays the overdraft first and any remainder makes it the new oldest unspent
 * row — a self-referential cursor resolved after insert.
 */
function computeCreditFrontier(
  balanceBefore: Prisma.Decimal,
  magnitude: Prisma.Decimal,
  frontier: FrontierPosition | null,
): { entryId: number | null; consumed: Prisma.Decimal; self: boolean } {
  if (balanceBefore.gt(0)) {
    return {
      entryId: frontier?.entryId ?? null,
      consumed: frontier?.consumed ?? ZERO,
      self: false,
    };
  }
  const overdraft = balanceBefore.lt(0) ? balanceBefore.negated() : ZERO;
  if (magnitude.gt(overdraft)) {
    return { entryId: null, consumed: overdraft, self: true };
  }
  return { entryId: null, consumed: ZERO, self: false };
}

/**
 * Resolve the effective `expires_at` a credit row should carry (G15 / CAN-1545).
 * An explicitly-supplied value wins (including `null` → "no age-expiry"). Absent,
 * PURCHASE / AUTO_TOP_UP default to `now + AI_CREDIT_VALIDITY_DAYS`; every other
 * type stays null so grants / refunds never age-expire unless a caller sets an
 * explicit date.
 */
function resolveCreditExpiresAt(
  transactionType: CreditOptions['transactionType'],
  explicit: Date | null | undefined,
): Date | undefined {
  if (explicit !== undefined) {
    return explicit ?? undefined;
  }
  if (transactionType === 'PURCHASE' || transactionType === 'AUTO_TOP_UP') {
    return new Date(Date.now() + AI_CREDIT_VALIDITY_DAYS * DAY_MS);
  }
  return undefined;
}

/**
 * Add credits to an owner's ledger. Fixed-op: rejects with 409 if the resulting
 * balance would be negative. Idempotent when `stripePaymentIntentId` is set and
 * already recorded (returns the existing row, ignoring the new amount).
 */
export async function credit(
  options: CreditOptions,
): Promise<LedgerEntryResult> {
  // PURCHASE / AUTO_TOP_UP rows convert a real USD charge; without the Stripe
  // payment-intent idempotency key a retry/replay would double-credit. Require
  // it for those types and fail fast rather than accept an unguarded credit.
  if (
    (options.transactionType === 'PURCHASE' ||
      options.transactionType === 'AUTO_TOP_UP') &&
    !options.stripePaymentIntentId
  ) {
    throw new LedgerServiceError(
      400,
      'stripePaymentIntentId is required for PURCHASE and AUTO_TOP_UP credits',
    );
  }
  const magnitude = parseCreditAmount(options.amountCredits);
  // Normalize an optional generic idempotency key the same way `adminAdjust`
  // does: trim, treat empty/whitespace-only as absent, and reject an over-length
  // value up front with a clean 400 instead of an opaque Postgres value-too-long
  // 500. The semantic `stripePaymentIntentId` key always takes precedence.
  const normalizedKey = options.idempotencyKey?.trim();
  if (normalizedKey !== undefined && normalizedKey.length > 64) {
    throw new LedgerServiceError(
      400,
      'idempotencyKey must be at most 64 characters',
    );
  }
  const idempotency: IdempotencyKey | undefined = options.stripePaymentIntentId
    ? { column: 'stripePaymentIntentId', value: options.stripePaymentIntentId }
    : normalizedKey
      ? { column: 'idempotencyKey', value: normalizedKey }
      : undefined;
  // G15 explicit expiry (CAN-1545). An explicitly-supplied value (including
  // `null` to force no-expiry) always wins; otherwise PURCHASE / AUTO_TOP_UP
  // default to `now + AI_CREDIT_VALIDITY_DAYS` to preserve today's age-based
  // semantics, and every other type stays null (never age-expires).
  const expiresAt = resolveCreditExpiresAt(
    options.transactionType,
    options.expiresAt,
  );
  const result = await executeWrite({
    owner: options.owner,
    magnitude,
    sign: 1,
    transactionType: options.transactionType,
    reason: options.reason,
    callerMetadata: options.metadata,
    idempotency,
    expiresAt,
    compute: async ({ balance, newBalance, frontier }) => {
      if (newBalance.lt(0)) {
        throw new LedgerServiceError(409, 'insufficient balance');
      }
      const next = computeCreditFrontier(balance, magnitude, frontier);
      return {
        frontierEntryId: next.entryId,
        frontierConsumed: next.consumed,
        frontierSelf: next.self,
        serviceMetadata: buildConversionMetadata(options, magnitude),
      };
    },
  });
  // A fixed-magnitude credit always inserts (never the resolver no-op path).
  if (result === null) {
    throw new LedgerServiceError(500, 'credit produced no ledger row');
  }
  return result;
}

/**
 * Record a USAGE debit. Overdraft is allowed (usage debits freely go negative);
 * the FIFO consumption split and any overdraft are recorded on the row's
 * metadata. `usageRequestId` is a required idempotency key — a replay returns
 * the existing row unchanged. The walk scans only the live tail from the
 * persisted frontier cursor, then records the advanced cursor for the next debit.
 *
 * For user-facing spend, call `debitAndMaybeAutoTopUp` from
 * `./debit-with-auto-top-up` instead — it is this function plus the owner's
 * auto-refill trigger. Calling `debit` directly silently opts that owner out of
 * auto-top-up, which is the defect CAN-1838 fixed. The trigger cannot live here
 * because `auto-top-up-service` imports `getBalance` from this module.
 */
export async function debit(options: DebitOptions): Promise<LedgerEntryResult> {
  if (options.actorUserId !== undefined && 'userId' in options.owner) {
    throw new LedgerServiceError(
      400,
      'actorUserId is only valid for organization-owned debits',
    );
  }
  const magnitude = parseCreditAmount(options.amountCredits);
  const idempotency: IdempotencyKey = {
    column: 'usageRequestId',
    value: options.usageRequestId,
  };
  const result = await executeWrite({
    owner: options.owner,
    actorUserId: options.actorUserId,
    magnitude,
    sign: -1,
    transactionType: 'USAGE',
    reason: options.reason,
    callerMetadata: options.metadata,
    idempotency,
    compute: async ({ tx, owner, balance, frontier }) => {
      const { windowRows, startConsumed } = await resolveFifoWindow(
        tx,
        owner,
        balance,
        frontier,
      );
      const walk = computeConsumptionSplit(
        windowRows,
        magnitude,
        startConsumed,
      );
      return {
        frontierEntryId: walk.frontier.entryId,
        frontierConsumed: walk.frontier.consumed,
        frontierSelf: false,
        serviceMetadata: buildUsageMetadata(walk),
      };
    },
  });
  // A fixed-magnitude debit always inserts (never the resolver no-op path).
  if (result === null) {
    throw new LedgerServiceError(500, 'debit produced no ledger row');
  }
  return result;
}

export interface AdminAdjustOptions {
  owner: LedgerOwner;
  /**
   * SIGNED adjustment magnitude. Positive appends a GRANT (extends the tail);
   * negative FIFO-consumes the live tail. Zero is rejected.
   */
  amountCredits: Prisma.Decimal | number | string;
  reason: string;
  /** Numeric DB id of the admin performing the adjustment (audit metadata). */
  grantedByAdminId: number;
  metadata?: Record<string, unknown>;
  /**
   * Optional request-level idempotency key (CAN-1540). When present a replayed
   * adjustment returns the existing row unchanged (`idempotent: true`) instead of
   * applying twice; when absent the deliberate human-admin path is unchanged.
   */
  idempotencyKey?: string;
}

interface DripReclaimAllocation {
  entryId: number;
  credits: string;
}

async function computeLockedDecrease(
  context: WriteComputeContext,
  magnitude: Prisma.Decimal,
  baseMetadata: Record<string, unknown>,
  dripOnly: boolean,
): Promise<WriteComputation> {
  const { tx, owner, balance, newBalance, frontier } = context;
  if (newBalance.lt(0))
    throw new LedgerServiceError(409, 'insufficient balance for adjustment');
  const { windowRows, startConsumed } = await resolveFifoWindow(
    tx,
    owner,
    balance,
    frontier,
  );
  if (!dripOnly) {
    const walk = computeConsumptionSplit(windowRows, magnitude, startConsumed);
    return {
      frontierEntryId: walk.frontier.entryId,
      frontierConsumed: walk.frontier.consumed,
      frontierSelf: false,
      serviceMetadata: { ...baseMetadata, consumption: walk.consumed },
    };
  }
  let prefix = startConsumed;
  let remaining = magnitude;
  const allocations: DripReclaimAllocation[] = [];
  const adjusted = windowRows.map((row) => {
    const consumed = Prisma.Decimal.min(prefix, row.amountCredits);
    prefix = prefix.minus(consumed);
    if (row.transactionType !== 'DAILY_DRIP' || remaining.lte(0)) return row;
    const take = Prisma.Decimal.min(
      row.amountCredits.minus(consumed),
      remaining,
    );
    if (take.gt(0))
      allocations.push({ entryId: row.id, credits: take.toString() });
    remaining = remaining.minus(take);
    return { ...row, amountCredits: row.amountCredits.minus(take) };
  });
  if (remaining.gt(0))
    throw new LedgerServiceError(
      409,
      'insufficient drip balance for adjustment',
    );
  const walk = computeConsumptionSplit(adjusted, ZERO, startConsumed);
  return {
    frontierEntryId: walk.frontier.entryId,
    frontierConsumed: walk.frontier.consumed,
    frontierSelf: false,
    serviceMetadata: {
      ...baseMetadata,
      dripReclaims: allocations,
      consumption: {
        dripCredits: magnitude.toString(),
        allotmentCredits: '0',
        purchasedCredits: '0',
      },
    },
  };
}

export interface LockedDecreaseResult {
  credits: string;
  ledgerId: string | null;
}
export interface LockedDecreaseDecision {
  magnitude: Prisma.Decimal;
  reason: string;
  grantedByAdminId: number;
  idempotencyKey: string;
  metadata: Record<string, unknown>;
}
/** Transaction-local extension for durable administrative recovery. Resolve and
 * persist run under the user lock in the SAME serializable ledger transaction.
 * A zero decision is persisted too. A null decision is an immutable replay.
 */
export async function decreaseDripUnderLock(options: {
  userId: number;
  resolve: (
    context: ResolveMagnitudeContext,
  ) => Promise<LockedDecreaseDecision | null>;
  persist: (
    tx: Prisma.TransactionClient,
    result: LockedDecreaseResult,
  ) => Promise<void>;
}): Promise<void> {
  await withLedgerWriteRetry(() =>
    prisma.$transaction(
      async (tx) => {
        const owner = { userId: options.userId };
        const locks = await tx.$queryRaw<
          Array<{ id: number }>
        >`SELECT id FROM users WHERE id = ${options.userId} FOR UPDATE`;
        if (!locks.length) throw new LedgerServiceError(404, 'Owner not found');
        const balance = await sumBalance(tx, owner);
        const frontier = await readFrontier(tx, owner);
        const decision = await options.resolve({
          tx,
          owner,
          balance,
          frontier,
        });
        if (!decision) return;
        const magnitude = parseCreditAmount(decision.magnitude);
        if (magnitude.lt(0))
          throw new LedgerServiceError(400, 'Invalid decrease magnitude');
        if (
          !decision.idempotencyKey.startsWith('abuse:') ||
          decision.idempotencyKey.length > 64
        )
          throw new LedgerServiceError(400, 'Invalid decrease idempotency key');
        if (magnitude.isZero()) {
          await options.persist(tx, { credits: '0', ledgerId: null });
          return;
        }
        const newBalance = balance.minus(magnitude);
        const computed = await computeLockedDecrease(
          { tx, owner, balance, newBalance, frontier },
          magnitude,
          {
            ...decision.metadata,
            schemaVersion: LEDGER_METADATA_SCHEMA_VERSION,
            grantedByAdminId: decision.grantedByAdminId,
            adjustmentDirection: 'decrease',
            usdPerCredit: String(AI_CREDIT_USD_PER_CREDIT),
          },
          true,
        );
        const row = await tx.aiCreditLedgerEntry.create({
          data: {
            userId: options.userId,
            amountCredits: magnitude.negated(),
            balanceAfterCredits: newBalance,
            transactionType: 'GRANT',
            reason: decision.reason,
            idempotencyKey: decision.idempotencyKey,
            metadata: toPrismaJsonValue(computed.serviceMetadata),
            frontierEntryId: computed.frontierEntryId,
            frontierConsumedCredits: computed.frontierConsumed,
          },
          select: { externalId: true },
        });
        await options.persist(tx, {
          credits: magnitude.toString(),
          ledgerId: row.externalId,
        });
      },
      { ...SERIALIZABLE, timeout: 15_000, maxWait: 5_000 },
    ),
  );
}

/**
 * Signed admin credit adjustment (CAN-1029 / T14). The admin-only "setBalance
 * analog" the billing-admin credit-grant service sits on (behind the REST
 * `POST /api/admin/billing/accounts/[externalId]/credits` route): unlike
 * `credit()` (positive-only) it accepts a SIGNED amount so an admin can both
 * grant and claw back credits, always writing a typed `GRANT` row.
 *
 *   - Positive → append like `credit()` (reuse `computeCreditFrontier`, sign +1).
 *   - Negative → FIFO-consume the live tail like `debit()` (reuse
 *     `resolveFifoWindow` + `computeConsumptionSplit`, sign -1), but FIXED-OP:
 *     an adjustment that would drive the balance below zero is rejected (409);
 *     admins do not overdraft a wallet.
 *
 * The acting admin id and the adjustment direction are stamped on the row's
 * metadata for the audit trail. Idempotency is OPTIONAL (CAN-1540): the deliberate
 * human-admin path passes no key and is unchanged, but an automated/agentic caller
 * (e.g. the M2M billing callers in CAN-1530/CAN-1541, or an outer MCP microservice
 * fronting the REST API) can supply `options.idempotencyKey` so a double-delivered
 * grant/clawback returns the existing row (`idempotent: true`) instead of applying
 * twice. `executeWrite` handles both the pre-insert short-circuit and the
 * concurrent-duplicate P2002 recovery over the generic `idempotencyKey` column.
 */
export async function adminAdjust(
  options: AdminAdjustOptions,
): Promise<LedgerEntryResult> {
  const parsed = parseCreditAmount(options.amountCredits);
  if (parsed.isZero()) {
    throw new LedgerServiceError(
      400,
      'amountCredits must be a non-zero magnitude',
    );
  }
  const sign: 1 | -1 = parsed.gt(0) ? 1 : -1;
  const magnitude = parsed.abs();
  const direction: 'increase' | 'decrease' =
    sign === 1 ? 'increase' : 'decrease';
  // Normalize the caller-supplied key: trim, treat empty/whitespace-only as
  // absent (matches the header's "empty == no idempotency" contract), and reject
  // anything longer than the `idempotency_key` VARCHAR(64) column up front with a
  // clean 400 — otherwise an over-length value surfaces as an opaque Postgres
  // value-too-long 500 instead of a caller-actionable error (CAN-1540).
  const normalizedKey = options.idempotencyKey?.trim();
  if (normalizedKey !== undefined && normalizedKey.length > 64) {
    throw new LedgerServiceError(
      400,
      'idempotencyKey must be at most 64 characters',
    );
  }
  const idempotency: IdempotencyKey | undefined = normalizedKey
    ? { column: 'idempotencyKey', value: normalizedKey }
    : undefined;

  const result = await executeWrite({
    owner: options.owner,
    magnitude,
    sign,
    transactionType: 'GRANT',
    reason: options.reason,
    callerMetadata: options.metadata,
    idempotency,
    compute: async ({ tx, owner, balance, newBalance, frontier }) => {
      const baseMetadata: Record<string, unknown> = {
        schemaVersion: LEDGER_METADATA_SCHEMA_VERSION,
        grantedByAdminId: options.grantedByAdminId,
        adjustmentDirection: direction,
        usdPerCredit: String(AI_CREDIT_USD_PER_CREDIT),
      };

      if (sign === 1) {
        const next = computeCreditFrontier(balance, magnitude, frontier);
        return {
          frontierEntryId: next.entryId,
          frontierConsumed: next.consumed,
          frontierSelf: next.self,
          serviceMetadata: baseMetadata,
        };
      }

      return computeLockedDecrease(
        { tx, owner, balance, newBalance, frontier },
        magnitude,
        baseMetadata,
        false,
      );
    },
  });
  // A fixed-magnitude adjustment always inserts (never the resolver no-op path).
  if (result === null) {
    throw new LedgerServiceError(500, 'adminAdjust produced no ledger row');
  }
  return result;
}

export interface ExpireCreditsOptions {
  owner: LedgerOwner;
  reason: string;
  metadata?: Record<string, unknown>;
  // Which negative-expiry transaction type this row carries. Defaults to
  // `GRANT_EXPIRATION` (the retired cycle-boundary allotment expiry wrote it).
  // The age-based 30-day purchased/auto-top-up sweeper (CAN-1224) passes
  // `EXPIRATION`; the Stripe refund/dispute reconciler (`refund-service.ts`)
  // passes `REFUND_CLAWBACK`. All three share the identical lock / FIFO /
  // overdraft / frontier / metadata-merge machinery below — only the recorded
  // type differs.
  transactionType?: 'GRANT_EXPIRATION' | 'EXPIRATION' | 'REFUND_CLAWBACK';
  /**
   * Optional request-level idempotency key mapped to the generic
   * `idempotencyKey` `@unique` column. The cycle-boundary and age-based sweeps
   * dedupe structurally (an under-lock re-check of their cycle marker) and pass
   * nothing here; the refund reconciler passes `refund:<stripeReversalId>` so a
   * redelivered `refund.updated` cannot claw the same reversal back twice.
   * Normalized like `adminAdjust`'s key: trimmed, empty/whitespace → absent,
   * `> 64` chars → a clean 400. `executeWrite` handles both the pre-insert
   * short-circuit and the concurrent-duplicate P2002 recovery.
   */
  idempotencyKey?: string;
  // Resolves the magnitude to expire UNDER the owner lock. Returning `≤ 0` is the
  // no-op: no row is inserted and `expireCredits` resolves to `null` (nothing
  // left to expire).
  resolveMagnitude: (ctx: ResolveMagnitudeContext) => Promise<Prisma.Decimal>;
}

/**
 * Write a negative expiry row (`GRANT_EXPIRATION` by default, or `EXPIRATION`
 * when `options.transactionType` selects it) whose magnitude is resolved under
 * the owner lock (CAN-1224 age-based purchased-credit sweeper; refund and
 * dispute clawbacks). Structurally a
 * `debit` (FIFO-consumes the live tail so the frontier cursor advances) but
 * FIXED against overdraft: the resolver only ever yields surviving positive
 * credits, so the post-write balance can never go negative — guarded anyway.
 * A `≤ 0` resolver is the no-op (`null`), so a repeated sweep is race-safe.
 */
export async function expireCredits(
  options: ExpireCreditsOptions,
): Promise<LedgerEntryResult | null> {
  // Normalize the optional caller-supplied key exactly as `credit` /
  // `adminAdjust` do: trim, treat empty/whitespace-only as absent, and reject an
  // over-length value up front with a clean 400 rather than an opaque Postgres
  // value-too-long 500 from the VARCHAR(64) column.
  const normalizedKey = options.idempotencyKey?.trim();
  if (normalizedKey !== undefined && normalizedKey.length > 64) {
    throw new LedgerServiceError(
      400,
      'idempotencyKey must be at most 64 characters',
    );
  }
  const idempotency: IdempotencyKey | undefined = normalizedKey
    ? { column: 'idempotencyKey', value: normalizedKey }
    : undefined;

  return executeWrite({
    owner: options.owner,
    resolveMagnitude: options.resolveMagnitude,
    sign: -1,
    transactionType: options.transactionType ?? 'GRANT_EXPIRATION',
    reason: options.reason,
    callerMetadata: options.metadata,
    idempotency,
    compute: async ({ tx, owner, balance, newBalance, frontier }) => {
      if (newBalance.lt(0)) {
        throw new LedgerServiceError(
          409,
          'insufficient balance for expiration',
        );
      }
      const magnitude = balance.minus(newBalance);
      const { windowRows, startConsumed } = await resolveFifoWindow(
        tx,
        owner,
        balance,
        frontier,
      );
      const walk = computeConsumptionSplit(
        windowRows,
        magnitude,
        startConsumed,
      );
      return {
        frontierEntryId: walk.frontier.entryId,
        frontierConsumed: walk.frontier.consumed,
        frontierSelf: false,
        serviceMetadata: {
          schemaVersion: LEDGER_METADATA_SCHEMA_VERSION,
          usdPerCredit: String(AI_CREDIT_USD_PER_CREDIT),
        },
      };
    },
  });
}

/**
 * The surviving (unconsumed) credits attributable to a specific set of positive
 * ledger rows, computed FIFO on a SUPPLIED `tx` (the caller owns the lock). Used
 * by the purchased-credit expiry sweep and the refund reconciler to measure how
 * much of specific grant rows survived FIFO consumption, so exactly that much is
 * expired or clawed back. The append-only ledger keeps every row's original amount, so the
 * consumed prefix (= total positives − balance) is FIFO-depleted oldest-first and
 * each target row's surviving remainder is what is left after that prefix reaches
 * it. `balance` may be prefetched by a resolver that already read it under the
 * lock; omitted → read here.
 */
export async function survivingCreditsForEntryIds(
  tx: Prisma.TransactionClient,
  owner: LedgerOwner,
  entryIds: ReadonlySet<number>,
  balance?: Prisma.Decimal,
): Promise<Prisma.Decimal> {
  if (entryIds.size === 0) {
    return ZERO;
  }
  const resolvedBalance = balance ?? (await sumBalance(tx, owner));
  const positives = await loadPositiveRows(tx, owner);
  const total = totalPositiveCredits(positives);
  let remainingConsumed = total.minus(resolvedBalance);
  if (remainingConsumed.lt(0)) {
    remainingConsumed = ZERO;
  }
  let surviving = ZERO;
  for (const row of positives) {
    const amount = row.amountCredits;
    let consumedPortion = ZERO;
    if (remainingConsumed.gt(0)) {
      consumedPortion = remainingConsumed.gte(amount)
        ? amount
        : remainingConsumed;
      remainingConsumed = remainingConsumed.minus(consumedPortion);
    }
    if (entryIds.has(row.id)) {
      surviving = surviving.plus(amount.minus(consumedPortion));
    }
  }
  return surviving;
}

/**
 * Remaining per-origin spendable split for an owner computed on a SUPPLIED `tx`
 * (the caller owns the transaction / lock). Reuses the exact frontier-cursor +
 * FIFO-window logic `getBalance` uses, so a locked writer (abuse recovery) can
 * measure the surviving drip bucket under the same lock it writes under.
 */
export async function bucketBalancesWithin(
  tx: Prisma.TransactionClient,
  owner: LedgerOwner,
  // On the balance-read hot path the caller is a `resolveMagnitude` resolver that
  // already read the owner's pre-write `balance`/`frontier` under the same lock
  // (`ResolveMagnitudeContext`). Passing them here skips the two redundant round
  // trips (`sumBalance` + `readFrontier`) on the query-count-sensitive path.
  // Omitted → read them here (targeted callers / tests).
  prefetched?: { balance: Prisma.Decimal; frontier: FrontierPosition | null },
): Promise<ConsumptionSplit> {
  const balance = prefetched?.balance ?? (await sumBalance(tx, owner));
  const frontier =
    prefetched !== undefined
      ? prefetched.frontier
      : await readFrontier(tx, owner);
  const { windowRows, startConsumed } = await resolveFifoWindow(
    tx,
    owner,
    balance,
    frontier,
  );
  return computeConsumptionSplit(windowRows, ZERO, startConsumed).remaining;
}

/**
 * Current spendable balance for an owner. A pure read: no allotment is granted
 * or expired here any more (subscription tiers were removed), and an owner with
 * no rows reads as `0`. `split` is the remaining spendable amount bucketed by
 * origin, computed by replaying consumption FIFO over the live tail from the
 * frontier cursor (or the full history when the hint is absent).
 */
export async function getBalance(owner: LedgerOwner): Promise<LedgerBalance> {
  // Read the SUM and the positive rows in a single RepeatableRead snapshot so a
  // concurrent write between the queries cannot make the frontier/window and the
  // balance mutually inconsistent (which would skew the reported split).
  const { balance, split } = await prisma.$transaction(
    async (tx) => {
      const balance = await sumBalance(tx, owner);
      const frontier = await readFrontier(tx, owner);
      const { windowRows, startConsumed } = await resolveFifoWindow(
        tx,
        owner,
        balance,
        frontier,
      );
      const split = computeConsumptionSplit(
        windowRows,
        ZERO,
        startConsumed,
      ).remaining;
      return { balance, split };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
  return {
    balanceCredits: balance.toNumber(),
    balanceUsd: usdFromCredits(balance).toNumber(),
    split,
    // compat: kept on the wire for shipped clients; no allotment is ever due.
    nextAllotmentAt: null,
  };
}

/**
 * Amount for execution admission. A send only needs the current amount, not
 * FIFO attribution, so this is the authoritative SUM.
 */
export async function getSpendableBalance(owner: LedgerOwner): Promise<number> {
  return getRawBalance(owner);
}

/**
 * Side-effect-free spendable balance for an owner (G13 / CAN-1545). Unlike
 * {@link getBalance} it skips the FIFO split — it is the pure `SUM(amount_credits)` snapshot, read in a RepeatableRead
 * transaction for a consistent read, so it measures the current Canopy balance
 * without minting on-demand grants. An owner with no rows reads as `0`.
 */
export async function getRawBalance(owner: LedgerOwner): Promise<number> {
  const balance = await prisma.$transaction((tx) => sumBalance(tx, owner), {
    isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
  });
  return balance.toNumber();
}

/** Exact USD → credits conversion at the catalog rate (no float drift). */
export function creditsFromUsd(
  usd: Prisma.Decimal | number | string,
): Prisma.Decimal {
  // Pass the catalog rate as a string so the Decimal division stays independent
  // of JS binary-float representation if the rate ever changes from 1.
  return new Prisma.Decimal(usd).div(String(AI_CREDIT_USD_PER_CREDIT));
}

/** Exact credits → USD conversion at the catalog rate (no float drift). */
export function usdFromCredits(
  credits: Prisma.Decimal | number | string,
): Prisma.Decimal {
  // String rate keeps the multiplication independent of JS float representation.
  return new Prisma.Decimal(credits).mul(String(AI_CREDIT_USD_PER_CREDIT));
}

/**
 * Exact USD → credits conversion at a supplied per-credit SALE price (the
 * grant/sale path: dollars paid → credits granted for allotments + top-ups).
 * DISTINCT from {@link creditsFromUsd}, which uses the global BURN valuation
 * (observed gateway cost → credits debited). The caller resolves the owner's
 * per-tier `creditPriceUsd` and passes it here so a $20 base at $0.40/credit
 * grants 50 credits, not `20 / 0.15`. A non-positive price is rejected — a zero
 * or negative sale price would divide-by-zero / invert the grant.
 */
export { creditsFromUsdAtPrice } from './credit-sale-math';
