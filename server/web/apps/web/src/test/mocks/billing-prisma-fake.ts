// ---------------------------------------------------------------------------
// Shared in-memory Prisma fake for the External Billing full-stack tests
// (CAN-1543, Layer A).
//
// This amortizes the fragile raw-SQL stubbing the ledger service relies on into
// one reusable seam so the full-stack route suites can exercise the REAL service
// + ledger layer with only Prisma (and Stripe) mocked. It backs
// `jest.mock('@/lib/prisma', () => ({ prisma: getBillingPrismaFake().prisma }))`
// via the `require`-inside-factory + stable-singleton pattern, so a `beforeEach`
// `reset()` mutates the SAME store the factory already captured.
//
// It stores rows for `user`, `billingAccount`, `billingSubscription`,
// `billingPlan`, `billingCharge` (keyed on its unique `stripePaymentIntentId`,
// for the Stripe webhook path), and the append-only `aiCreditLedgerEntry`,
// enforces the unique
// constraints the ledger dedupe relies on (`usageRequestId` /
// `stripePaymentIntentId` / `idempotencyKey`, plus `User.email` /
// `BillingAccount.userId`) by throwing a structural `{ code: 'P2002' }`, and
// models `$transaction((cb) => cb(fake))` single-connection semantics plus
// `$queryRaw` branching on the `FOR UPDATE` owner-lock and the `SUM(balance)`
// aggregate. So `getBalance` computes a real signed balance (overdraft goes
// negative), idempotency dedupe is emergent, and provisioning is idempotent —
// none of it hand-simulated. A `failNextLedgerCreate({ code: 'P2034' })` hook
// injects a serialization failure to exercise the `503 billing_unavailable` map.
// ---------------------------------------------------------------------------

import { Prisma } from '../../../generated/client';

type Decimal = Prisma.Decimal;

function dec(value: Decimal | number | string): Decimal {
  return new Prisma.Decimal(value);
}

const ZERO: Decimal = new Prisma.Decimal(0);

// --- Row shapes -------------------------------------------------------------

interface UserRow {
  id: number;
  externalId: string;
  name: string;
  email: string;
  emailVerified: boolean;
  status: string;
  isAnonymous: boolean;
  createdAt: Date;
}

interface AccountRow {
  id: number;
  externalId: string;
  userId: number | null;
  organizationId: number | null;
  stripeCustomerId: string | null;
  defaultPaymentMethodId: string | null;
  cardBrand: string | null;
  cardLast4: string | null;
  cardExpMonth: number | null;
  cardExpYear: number | null;
  creditPriceOverrideUsd: Decimal | null;
  unitPriceOverrideUsd: Decimal | null;
  creditAllotmentOverrideCredits: Decimal | null;
  createdAt: Date;
}

interface SubscriptionRow {
  id: number;
  externalId: string;
  billingAccountId: number;
  productKey: string;
  status: string;
  unitPriceUsd: Decimal | null;
  billingStoppedAt: Date | null;
  currentPeriodStart: Date | null;
  currentPeriodEnd: Date | null;
  createdAt: Date;
}

interface PlanRow {
  id: number;
  key: string;
  displayName: string;
  billingModel: 'FLAT' | 'PER_SEAT';
  monthlyPriceUsd: Decimal;
  creditAllotmentCredits: Decimal;
  creditPriceUsd: Decimal;
  capabilities: unknown;
  visibility: 'PUBLIC' | 'HIDDEN';
  sortOrder: number;
  active: boolean;
  createdAt: Date;
}

interface LedgerRow {
  id: number;
  externalId: string;
  userId: number | null;
  organizationId: number | null;
  amountCredits: Decimal;
  balanceAfterCredits: Decimal;
  transactionType: string;
  reason: string;
  stripePaymentIntentId: string | null;
  usageRequestId: string | null;
  idempotencyKey: string | null;
  metadata: unknown;
  frontierEntryId: number | null;
  frontierConsumedCredits: Decimal | null;
  createdAt: Date;
}

// --- Query argument shapes (only what the exercised services pass) ----------

interface OrderByField {
  [field: string]: 'asc' | 'desc';
}

interface MetadataFilter {
  path: string[];
  equals: unknown;
}

interface LedgerWhere {
  userId?: number | null;
  organizationId?: number | null;
  amountCredits?: { gt?: number };
  id?: { gte?: number };
  transactionType?: string;
  createdAt?: { gte?: Date; lt?: Date };
  metadata?: MetadataFilter;
  AND?: LedgerWhere[];
}

interface LedgerCreateData {
  userId?: number | null;
  organizationId?: number | null;
  amountCredits: Decimal;
  balanceAfterCredits: Decimal;
  transactionType: string;
  reason: string;
  stripePaymentIntentId?: string;
  usageRequestId?: string;
  idempotencyKey?: string;
  metadata?: unknown;
  frontierEntryId?: number | null;
  frontierConsumedCredits?: Decimal | null;
}

/** A `BillingCharge` row: the fields the webhook charge writer reads back. */
interface ChargeRow {
  id: number;
  billingAccountId: number;
  kind: string;
  stripePaymentIntentId: string;
  amountUsd: Decimal;
  status: string;
  failureMessage: string | null;
  metadata: unknown;
}

interface StructuralPrismaError {
  code: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// --- Seed helper inputs -----------------------------------------------------

export interface SeedAccountInput {
  stripeCustomerId?: string | null;
  defaultPaymentMethodId?: string | null;
  cardBrand?: string | null;
  cardLast4?: string | null;
  cardExpMonth?: number | null;
  cardExpYear?: number | null;
}

export interface SeedUserInput {
  email: string;
  account?: SeedAccountInput | false;
}

export interface SeededUser {
  userId: number;
  userExternalId: string;
  email: string;
  accountExternalId: string | null;
}

export interface SeedPlanInput {
  key: string;
  displayName?: string;
  billingModel?: 'FLAT' | 'PER_SEAT';
  monthlyPriceUsd?: number;
  creditAllotmentCredits?: number;
  creditPriceUsd?: number;
  capabilities?: unknown;
  visibility?: 'PUBLIC' | 'HIDDEN';
  sortOrder?: number;
  active?: boolean;
}

export interface SeedLedgerInput {
  userId?: number;
  organizationId?: number;
  amountCredits: number | string;
  transactionType?: string;
  reason?: string;
  metadata?: unknown;
}

// --- The fake ---------------------------------------------------------------

export interface BillingPrismaFake {
  // Intentionally typed as unknown-surfaced Prisma stand-in: the real services
  // consume a narrow slice of the Prisma client; this exposes exactly that
  // slice. Cast to the app's `prisma` import happens at the jest.mock boundary.
  prisma: unknown;
  reset(): void;
  seedUser(input: SeedUserInput): SeededUser;
  seedPlan(input: SeedPlanInput): void;
  seedLedgerRow(input: SeedLedgerInput): void;
  failNextLedgerCreate(error: StructuralPrismaError | Error): void;
  getLedgerRows(): LedgerRow[];
  countUsers(): number;
  countAccounts(): number;
  getCharges(): ChargeRow[];
}

function createFake(): BillingPrismaFake {
  let users: UserRow[] = [];
  let accounts: AccountRow[] = [];
  let subscriptions: SubscriptionRow[] = [];
  let plans: PlanRow[] = [];
  let ledger: LedgerRow[] = [];
  let charges: ChargeRow[] = [];
  let userSeq = 0;
  let acctSeq = 0;
  let subSeq = 0;
  let planSeq = 0;
  let ledgerSeq = 0;
  let chargeSeq = 0;
  let timeSeq = 0;
  let pendingCreateError: StructuralPrismaError | Error | null = null;

  const BASE_TIME = new Date('2026-07-01T00:00:00.000Z').getTime();
  function nextTime(): Date {
    timeSeq += 1;
    return new Date(BASE_TIME + timeSeq * 1000);
  }

  function reset(): void {
    users = [];
    accounts = [];
    subscriptions = [];
    plans = [];
    ledger = [];
    charges = [];
    userSeq = 0;
    acctSeq = 0;
    subSeq = 0;
    planSeq = 0;
    ledgerSeq = 0;
    chargeSeq = 0;
    timeSeq = 0;
    pendingCreateError = null;
  }

  function accountForUser(userId: number): AccountRow | null {
    return accounts.find((a) => a.userId === userId) ?? null;
  }

  function subscriptionsForAccount(accountId: number): SubscriptionRow[] {
    return subscriptions
      .filter((s) => s.billingAccountId === accountId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }

  function seedUser(input: SeedUserInput): SeededUser {
    const email = input.email.trim().toLowerCase();
    userSeq += 1;
    const user: UserRow = {
      id: userSeq,
      externalId: `user-ext-${userSeq}`,
      name: email.split('@')[0] ?? email,
      email,
      emailVerified: true,
      status: 'ACTIVE',
      isAnonymous: false,
      createdAt: nextTime(),
    };
    users.push(user);

    let accountExternalId: string | null = null;
    if (input.account !== false) {
      const seed: SeedAccountInput = input.account ?? {};
      acctSeq += 1;
      const account: AccountRow = {
        id: acctSeq,
        externalId: `acct-ext-${acctSeq}`,
        userId: user.id,
        organizationId: null,
        stripeCustomerId: seed.stripeCustomerId ?? null,
        defaultPaymentMethodId: seed.defaultPaymentMethodId ?? null,
        cardBrand: seed.cardBrand ?? null,
        cardLast4: seed.cardLast4 ?? null,
        cardExpMonth: seed.cardExpMonth ?? null,
        cardExpYear: seed.cardExpYear ?? null,
        creditPriceOverrideUsd: null,
        unitPriceOverrideUsd: null,
        creditAllotmentOverrideCredits: null,
        createdAt: nextTime(),
      };
      accounts.push(account);
      accountExternalId = account.externalId;
    }

    return {
      userId: user.id,
      userExternalId: user.externalId,
      email,
      accountExternalId,
    };
  }

  function seedPlan(input: SeedPlanInput): void {
    planSeq += 1;
    plans.push({
      id: planSeq,
      key: input.key,
      displayName: input.displayName ?? input.key,
      billingModel: input.billingModel ?? 'FLAT',
      monthlyPriceUsd: dec(input.monthlyPriceUsd ?? 0),
      creditAllotmentCredits: dec(input.creditAllotmentCredits ?? 0),
      creditPriceUsd: dec(input.creditPriceUsd ?? 0.6),
      capabilities: input.capabilities ?? [],
      visibility: input.visibility ?? 'PUBLIC',
      sortOrder: input.sortOrder ?? planSeq,
      active: input.active ?? true,
      createdAt: nextTime(),
    });
  }

  function seedLedgerRow(input: SeedLedgerInput): void {
    ledgerSeq += 1;
    const amount = dec(input.amountCredits);
    ledger.push({
      id: ledgerSeq,
      externalId: `ledger-ext-${ledgerSeq}`,
      userId: input.userId ?? null,
      organizationId: input.organizationId ?? null,
      amountCredits: amount,
      balanceAfterCredits: amount,
      transactionType: input.transactionType ?? 'GRANT',
      reason: input.reason ?? 'seed',
      stripePaymentIntentId: null,
      usageRequestId: null,
      idempotencyKey: null,
      metadata: input.metadata ?? null,
      frontierEntryId: null,
      frontierConsumedCredits: null,
      createdAt: nextTime(),
    });
  }

  // --- ledger where matching + sorting -------------------------------------

  function matchLedger(
    row: LedgerRow,
    where: LedgerWhere | undefined,
  ): boolean {
    if (!where) {
      return true;
    }
    if (where.userId !== undefined && row.userId !== where.userId) {
      return false;
    }
    if (
      where.organizationId !== undefined &&
      row.organizationId !== where.organizationId
    ) {
      return false;
    }
    if (where.amountCredits?.gt !== undefined) {
      if (!row.amountCredits.gt(where.amountCredits.gt)) {
        return false;
      }
    }
    if (where.id?.gte !== undefined && row.id < where.id.gte) {
      return false;
    }
    if (
      where.transactionType !== undefined &&
      row.transactionType !== where.transactionType
    ) {
      return false;
    }
    if (
      where.createdAt?.gte !== undefined &&
      row.createdAt < where.createdAt.gte
    ) {
      return false;
    }
    if (
      where.createdAt?.lt !== undefined &&
      row.createdAt >= where.createdAt.lt
    ) {
      return false;
    }
    if (
      where.metadata !== undefined &&
      !matchMetadata(row.metadata, where.metadata)
    ) {
      return false;
    }
    if (where.AND !== undefined) {
      return where.AND.every((clause) => matchLedger(row, clause));
    }
    return true;
  }

  function matchMetadata(metadata: unknown, filter: MetadataFilter): boolean {
    let cursor: unknown = metadata;
    for (const key of filter.path) {
      if (!isPlainObject(cursor)) {
        return false;
      }
      cursor = cursor[key];
    }
    return cursor === filter.equals;
  }

  function compareField(a: LedgerRow, b: LedgerRow, field: string): number {
    if (field === 'createdAt') {
      return a.createdAt.getTime() - b.createdAt.getTime();
    }
    if (field === 'id') {
      return a.id - b.id;
    }
    if (field === 'externalId') {
      return a.externalId < b.externalId
        ? -1
        : a.externalId > b.externalId
          ? 1
          : 0;
    }
    return 0;
  }

  function sortLedger(rows: LedgerRow[], orderBy: OrderByField[]): LedgerRow[] {
    return [...rows].sort((a, b) => {
      for (const clause of orderBy) {
        for (const [field, dir] of Object.entries(clause)) {
          const cmp = compareField(a, b, field);
          if (cmp !== 0) {
            return dir === 'desc' ? -cmp : cmp;
          }
        }
      }
      return 0;
    });
  }

  function toOrderByArray(
    orderBy: OrderByField | OrderByField[] | undefined,
  ): OrderByField[] {
    if (orderBy === undefined) {
      return [];
    }
    return Array.isArray(orderBy) ? orderBy : [orderBy];
  }

  // --- Prisma-like client --------------------------------------------------

  interface UserFindUniqueArgs {
    where: { id?: number; email?: string; externalId?: string };
  }
  interface UserUpdateArgs {
    where: { id: number };
    /** Accepted for shape parity; the fake models no updatable user field. */
    data: Record<string, unknown>;
  }
  interface UserCreateArgs {
    data: {
      name: string;
      email: string;
      emailVerified?: boolean;
      status?: string;
      isAnonymous?: boolean;
    };
  }

  function hydrateUser(
    user: UserRow,
  ): UserRow & { billingAccount: AccountRow | null } {
    return { ...user, billingAccount: accountForUser(user.id) };
  }

  const userClient = {
    findUnique(
      args: UserFindUniqueArgs,
    ): Promise<(UserRow & { billingAccount: AccountRow | null }) | null> {
      const { where } = args;
      const found = users.find((u) => {
        if (where.id !== undefined) {
          return u.id === where.id;
        }
        if (where.email !== undefined) {
          return u.email === where.email;
        }
        if (where.externalId !== undefined) {
          return u.externalId === where.externalId;
        }
        return false;
      });
      return Promise.resolve(found ? hydrateUser(found) : null);
    },
    create(args: UserCreateArgs): Promise<UserRow> {
      const email = args.data.email;
      if (users.some((u) => u.email === email)) {
        const error: StructuralPrismaError = { code: 'P2002' };
        return Promise.reject(error);
      }
      userSeq += 1;
      const user: UserRow = {
        id: userSeq,
        externalId: `user-ext-${userSeq}`,
        name: args.data.name,
        email,
        emailVerified: args.data.emailVerified ?? false,
        status: args.data.status ?? 'PENDING',
        isAnonymous: args.data.isAnonymous ?? false,
        createdAt: nextTime(),
      };
      users.push(user);
      return Promise.resolve(user);
    },
    update(args: UserUpdateArgs): Promise<UserRow> {
      const user = users.find((u) => u.id === args.where.id);
      if (!user) {
        const error: StructuralPrismaError = { code: 'P2025' };
        return Promise.reject(error);
      }
      return Promise.resolve({ ...user });
    },
  };

  const organizationClient = {
    findUnique(): Promise<null> {
      return Promise.resolve(null);
    },
  };

  // Historical Business-org bootstrap anchors: no suite seeds one, so a lookup
  // finds none.
  const billingBusinessBootstrapClient = {
    findUnique(): Promise<null> {
      return Promise.resolve(null);
    },
  };

  interface AccountFindUniqueArgs {
    where: {
      id?: number;
      userId?: number;
      organizationId?: number;
      stripeCustomerId?: string;
    };
    include?: { subscriptions?: unknown };
  }
  interface AccountUpsertArgs {
    where: { userId?: number; organizationId?: number };
    create: { userId?: number; organizationId?: number };
    update: Record<string, unknown>;
  }
  interface AccountUpdateArgs {
    where: { id: number };
    data: Partial<AccountRow>;
  }

  function hydrateAccount(
    account: AccountRow,
    include?: { subscriptions?: unknown },
  ): AccountRow & { subscriptions: SubscriptionRow[] } {
    return {
      ...account,
      subscriptions: include?.subscriptions
        ? subscriptionsForAccount(account.id)
        : [],
    };
  }

  const billingAccountClient = {
    findUnique(
      args: AccountFindUniqueArgs,
    ): Promise<(AccountRow & { subscriptions: SubscriptionRow[] }) | null> {
      const { where } = args;
      const found = accounts.find((a) => {
        if (where.id !== undefined) {
          return a.id === where.id;
        }
        if (where.userId !== undefined) {
          return a.userId === where.userId;
        }
        if (where.organizationId !== undefined) {
          return a.organizationId === where.organizationId;
        }
        if (where.stripeCustomerId !== undefined) {
          return a.stripeCustomerId === where.stripeCustomerId;
        }
        return false;
      });
      return Promise.resolve(
        found ? hydrateAccount(found, args.include) : null,
      );
    },
    upsert(args: AccountUpsertArgs): Promise<AccountRow> {
      const { where, create } = args;
      const existing = accounts.find((a) => {
        if (where.userId !== undefined) {
          return a.userId === where.userId;
        }
        if (where.organizationId !== undefined) {
          return a.organizationId === where.organizationId;
        }
        return false;
      });
      if (existing) {
        return Promise.resolve(existing);
      }
      acctSeq += 1;
      const account: AccountRow = {
        id: acctSeq,
        externalId: `acct-ext-${acctSeq}`,
        userId: create.userId ?? null,
        organizationId: create.organizationId ?? null,
        stripeCustomerId: null,
        defaultPaymentMethodId: null,
        cardBrand: null,
        cardLast4: null,
        cardExpMonth: null,
        cardExpYear: null,
        creditPriceOverrideUsd: null,
        unitPriceOverrideUsd: null,
        creditAllotmentOverrideCredits: null,
        createdAt: nextTime(),
      };
      accounts.push(account);
      return Promise.resolve(account);
    },
    update(args: AccountUpdateArgs): Promise<AccountRow> {
      const account = accounts.find((a) => a.id === args.where.id);
      if (!account) {
        const error: StructuralPrismaError = { code: 'P2025' };
        return Promise.reject(error);
      }
      Object.assign(account, args.data);
      return Promise.resolve(account);
    },
  };

  interface PlanFindUniqueArgs {
    where: { key: string };
  }
  interface PlanFindManyArgs {
    where?: { active?: boolean; visibility?: string };
    orderBy?: OrderByField;
  }

  const billingPlanClient = {
    findUnique(args: PlanFindUniqueArgs): Promise<PlanRow | null> {
      return Promise.resolve(
        plans.find((p) => p.key === args.where.key) ?? null,
      );
    },
    findMany(args: PlanFindManyArgs): Promise<PlanRow[]> {
      const where = args.where ?? {};
      let rows = plans.filter((p) => {
        if (where.active !== undefined && p.active !== where.active) {
          return false;
        }
        if (
          where.visibility !== undefined &&
          p.visibility !== where.visibility
        ) {
          return false;
        }
        return true;
      });
      const orderBy = args.orderBy;
      if (orderBy) {
        const [[field, dir]] = Object.entries(orderBy);
        rows = [...rows].sort((a, b) => {
          const cmp = field === 'sortOrder' ? a.sortOrder - b.sortOrder : 0;
          return dir === 'desc' ? -cmp : cmp;
        });
      }
      return Promise.resolve(rows);
    },
  };

  interface SubscriptionFindManyArgs {
    where: {
      billingAccountId: number;
      status?: { in: string[] };
      billingStoppedAt?: null;
      OR?: Array<{
        status?: { in: string[] };
        billingStoppedAt?: { not: null };
      }>;
    };
    select?: unknown;
  }
  interface SubscriptionCreateManyArgs {
    data: Array<{
      billingAccountId: number;
      productKey: string;
      status: string;
    }>;
    skipDuplicates?: boolean;
  }

  const billingSubscriptionClient = {
    findMany(args: SubscriptionFindManyArgs): Promise<SubscriptionRow[]> {
      const { where } = args;
      const statusFilter = where.status?.in;
      return Promise.resolve(
        subscriptions.filter((s) => {
          if (s.billingAccountId !== where.billingAccountId) {
            return false;
          }
          if (where.billingStoppedAt === null && s.billingStoppedAt != null)
            return false;
          if (
            where.OR &&
            !where.OR.some(
              (clause) =>
                (clause.status && clause.status.in.includes(s.status)) ||
                (clause.billingStoppedAt && s.billingStoppedAt != null),
            )
          )
            return false;
          if (statusFilter && !statusFilter.includes(s.status)) {
            return false;
          }
          return true;
        }),
      );
    },
    createMany(args: SubscriptionCreateManyArgs): Promise<{ count: number }> {
      let count = 0;
      for (const entry of args.data) {
        const duplicate =
          args.skipDuplicates &&
          subscriptions.some(
            (s) =>
              s.billingAccountId === entry.billingAccountId &&
              s.productKey === entry.productKey,
          );
        if (duplicate) {
          continue;
        }
        subSeq += 1;
        subscriptions.push({
          id: subSeq,
          externalId: `sub-ext-${subSeq}`,
          billingAccountId: entry.billingAccountId,
          productKey: entry.productKey,
          status: entry.status,
          unitPriceUsd: null,
          billingStoppedAt: null,
          currentPeriodStart: null,
          currentPeriodEnd: null,
          createdAt: nextTime(),
        });
        count += 1;
      }
      return Promise.resolve({ count });
    },
  };

  interface LedgerFindUniqueArgs {
    where: {
      usageRequestId?: string;
      idempotencyKey?: string;
      stripePaymentIntentId?: string;
    };
  }
  interface LedgerFindFirstArgs {
    where?: LedgerWhere;
    orderBy?: OrderByField | OrderByField[];
  }
  interface LedgerFindManyArgs {
    where?: LedgerWhere;
    orderBy?: OrderByField | OrderByField[];
    take?: number;
    skip?: number;
    cursor?: { externalId: string };
  }
  interface LedgerCreateArgs {
    data: LedgerCreateData;
  }
  interface LedgerUpdateArgs {
    where: { id: number };
    data: Partial<LedgerRow>;
  }

  const aiCreditLedgerEntryClient = {
    findUnique(args: LedgerFindUniqueArgs): Promise<LedgerRow | null> {
      const { where } = args;
      const found = ledger.find((r) => {
        if (where.usageRequestId !== undefined) {
          return r.usageRequestId === where.usageRequestId;
        }
        if (where.idempotencyKey !== undefined) {
          return r.idempotencyKey === where.idempotencyKey;
        }
        if (where.stripePaymentIntentId !== undefined) {
          return r.stripePaymentIntentId === where.stripePaymentIntentId;
        }
        return false;
      });
      return Promise.resolve(found ?? null);
    },
    findFirst(args: LedgerFindFirstArgs): Promise<LedgerRow | null> {
      const matched = ledger.filter((r) => matchLedger(r, args.where));
      const ordered = sortLedger(matched, toOrderByArray(args.orderBy));
      return Promise.resolve(ordered[0] ?? null);
    },
    findMany(args: LedgerFindManyArgs): Promise<LedgerRow[]> {
      let rows = sortLedger(
        ledger.filter((r) => matchLedger(r, args.where)),
        toOrderByArray(args.orderBy),
      );
      if (args.cursor?.externalId !== undefined) {
        const idx = rows.findIndex(
          (r) => r.externalId === args.cursor?.externalId,
        );
        const start = idx >= 0 ? idx + (args.skip ?? 0) : 0;
        rows = rows.slice(start);
      }
      if (args.take !== undefined) {
        rows = rows.slice(0, args.take);
      }
      return Promise.resolve(rows);
    },
    create(args: LedgerCreateArgs): Promise<LedgerRow> {
      if (pendingCreateError !== null) {
        const error = pendingCreateError;
        pendingCreateError = null;
        return Promise.reject(error);
      }
      const { data } = args;
      const uniqueColumns: Array<
        'usageRequestId' | 'stripePaymentIntentId' | 'idempotencyKey'
      > = ['usageRequestId', 'stripePaymentIntentId', 'idempotencyKey'];
      for (const column of uniqueColumns) {
        const value = data[column];
        if (
          value !== undefined &&
          value !== null &&
          ledger.some((r) => r[column] === value)
        ) {
          const error: StructuralPrismaError = { code: 'P2002' };
          return Promise.reject(error);
        }
      }
      ledgerSeq += 1;
      const row: LedgerRow = {
        id: ledgerSeq,
        externalId: `ledger-ext-${ledgerSeq}`,
        userId: data.userId ?? null,
        organizationId: data.organizationId ?? null,
        amountCredits: data.amountCredits,
        balanceAfterCredits: data.balanceAfterCredits,
        transactionType: data.transactionType,
        reason: data.reason,
        stripePaymentIntentId: data.stripePaymentIntentId ?? null,
        usageRequestId: data.usageRequestId ?? null,
        idempotencyKey: data.idempotencyKey ?? null,
        metadata: data.metadata ?? null,
        frontierEntryId: data.frontierEntryId ?? null,
        frontierConsumedCredits: data.frontierConsumedCredits ?? null,
        createdAt: nextTime(),
      };
      ledger.push(row);
      return Promise.resolve(row);
    },
    update(args: LedgerUpdateArgs): Promise<LedgerRow> {
      const row = ledger.find((r) => r.id === args.where.id);
      if (!row) {
        const error: StructuralPrismaError = { code: 'P2025' };
        return Promise.reject(error);
      }
      Object.assign(row, args.data);
      return Promise.resolve(row);
    },
  };

  interface ChargeFindUniqueArgs {
    where: { stripePaymentIntentId: string };
  }
  interface ChargeUpsertArgs {
    where: { stripePaymentIntentId: string };
    create: {
      billingAccountId: number;
      kind: string;
      stripePaymentIntentId: string;
      amountUsd: Decimal;
      status: string;
      failureMessage?: string | null;
      metadata?: unknown;
    };
    update: { metadata?: unknown };
  }
  interface ChargeUpdateManyArgs {
    where: {
      stripePaymentIntentId: string;
      status?: { not?: string; notIn?: string[] };
    };
    data: { status?: string; failureMessage?: string | null };
  }

  function chargeMatchesStatus(
    charge: ChargeRow,
    filter: { not?: string; notIn?: string[] } | undefined,
  ): boolean {
    if (filter?.not !== undefined && charge.status === filter.not) {
      return false;
    }
    if (filter?.notIn !== undefined && filter.notIn.includes(charge.status)) {
      return false;
    }
    return true;
  }

  // `select` is ignored: callers read only fields the full row carries.
  const billingChargeClient = {
    findUnique(args: ChargeFindUniqueArgs): Promise<ChargeRow | null> {
      return Promise.resolve(
        charges.find(
          (c) => c.stripePaymentIntentId === args.where.stripePaymentIntentId,
        ) ?? null,
      );
    },
    upsert(args: ChargeUpsertArgs): Promise<ChargeRow> {
      const existing = charges.find(
        (c) => c.stripePaymentIntentId === args.where.stripePaymentIntentId,
      );
      if (existing) {
        if (args.update.metadata !== undefined) {
          existing.metadata = args.update.metadata;
        }
        return Promise.resolve(existing);
      }
      chargeSeq += 1;
      const row: ChargeRow = {
        id: chargeSeq,
        billingAccountId: args.create.billingAccountId,
        kind: args.create.kind,
        stripePaymentIntentId: args.create.stripePaymentIntentId,
        amountUsd: args.create.amountUsd,
        status: args.create.status,
        failureMessage: args.create.failureMessage ?? null,
        metadata: args.create.metadata ?? null,
      };
      charges.push(row);
      return Promise.resolve(row);
    },
    updateMany(args: ChargeUpdateManyArgs): Promise<{ count: number }> {
      let count = 0;
      for (const charge of charges) {
        if (
          charge.stripePaymentIntentId !== args.where.stripePaymentIntentId ||
          !chargeMatchesStatus(charge, args.where.status)
        ) {
          continue;
        }
        if (args.data.status !== undefined) {
          charge.status = args.data.status;
        }
        if (args.data.failureMessage !== undefined) {
          charge.failureMessage = args.data.failureMessage;
        }
        count += 1;
      }
      return Promise.resolve({ count });
    },
  };

  // No suite seeds an invitation, so a seat-payment lookup by PaymentIntent
  // finds none.
  const userInviteClient = {
    findMany(): Promise<never[]> {
      return Promise.resolve([]);
    },
  };

  const organizationUserClient = {
    findMany(): Promise<never[]> {
      return Promise.resolve([]);
    },
  };

  function queryRaw(
    strings: TemplateStringsArray | string[],
    ...values: unknown[]
  ): Promise<unknown[]> {
    const sql = Array.isArray(strings) ? strings.join(' ') : String(strings);
    // Routing is intentionally loose substring matching against the real raw
    // SQL in ledger-service.ts (`FOR UPDATE` owner lock, `SUM(amount_credits)`
    // balance, `user_id` vs org discriminator). It mirrors the current queries
    // exactly; if that SQL is ever reworded so these substrings misroute, the
    // affected suite fails loudly rather than silently — tighten the match here
    // if that happens.
    if (sql.includes('FOR UPDATE')) {
      const id = typeof values[0] === 'number' ? values[0] : Number(values[0]);
      if (sql.includes('FROM users')) {
        return Promise.resolve(users.some((u) => u.id === id) ? [{ id }] : []);
      }
      // No organizations are seeded by these suites; an org owner lock misses.
      return Promise.resolve([]);
    }
    if (sql.includes('SUM')) {
      const id = typeof values[0] === 'number' ? values[0] : Number(values[0]);
      const isUser = sql.includes('user_id');
      const sum = ledger
        .filter((r) => (isUser ? r.userId === id : r.organizationId === id))
        .reduce<Decimal>((acc, r) => acc.plus(r.amountCredits), ZERO);
      return Promise.resolve([{ sum }]);
    }
    return Promise.resolve([]);
  }

  function transaction(
    arg: ((tx: unknown) => unknown) | Array<Promise<unknown>>,
  ): Promise<unknown> {
    if (typeof arg === 'function') {
      return Promise.resolve(arg(prisma));
    }
    return Promise.all(arg);
  }

  const prisma = {
    user: userClient,
    organization: organizationClient,
    billingBusinessBootstrap: billingBusinessBootstrapClient,
    billingAccount: billingAccountClient,
    billingPlan: billingPlanClient,
    billingSubscription: billingSubscriptionClient,
    aiCreditLedgerEntry: aiCreditLedgerEntryClient,
    organizationUser: organizationUserClient,
    billingCharge: billingChargeClient,
    userInvite: userInviteClient,
    $queryRaw: queryRaw,
    $transaction: transaction,
  };

  return {
    prisma,
    reset,
    seedUser,
    seedPlan,
    seedLedgerRow,
    failNextLedgerCreate(error: StructuralPrismaError | Error): void {
      pendingCreateError = error;
    },
    getLedgerRows(): LedgerRow[] {
      return [...ledger];
    },
    countUsers(): number {
      return users.length;
    },
    countAccounts(): number {
      return accounts.length;
    },
    getCharges(): ChargeRow[] {
      return [...charges];
    },
  };
}

let singleton: BillingPrismaFake | null = null;

/**
 * The process-wide singleton billing Prisma fake. The `jest.mock('@/lib/prisma')`
 * factory (via `require`) and the test body (via `import`) resolve the SAME
 * module instance, so both see this one fake; `beforeEach` calls `reset()` +
 * seed helpers to mutate its state in place while the captured `prisma` object
 * reference stays stable.
 */
export function getBillingPrismaFake(): BillingPrismaFake {
  if (!singleton) {
    singleton = createFake();
  }
  return singleton;
}
