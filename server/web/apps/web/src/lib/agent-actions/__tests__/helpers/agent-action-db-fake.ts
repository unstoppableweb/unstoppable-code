/**
 * An in-memory stand-in for the Prisma models the agent action limits port
 * and receipt store use. Transactions run one at a time, as the per-user
 * advisory lock makes them in PostgreSQL. Tests reach it through
 * `jest.mock('@/lib/prisma', () => require('./helpers/agent-action-db-fake').prismaModule)`.
 */

type Scalar = string | number | boolean | Date | null;
type Row = Record<string, unknown> & { id: number };
type Condition =
  | Scalar
  | { gt?: Date; lt?: Date; lte?: Date; gte?: Date }
  | { in: readonly Scalar[] }
  | { startsWith: string }
  | undefined;
type Where = Record<string, Condition>;

function isMembership(
  condition: Condition,
): condition is { in: readonly Scalar[] } {
  return (
    typeof condition === 'object' &&
    condition !== null &&
    !(condition instanceof Date) &&
    'in' in condition
  );
}

function isPrefix(condition: Condition): condition is { startsWith: string } {
  return (
    typeof condition === 'object' &&
    condition !== null &&
    !(condition instanceof Date) &&
    'startsWith' in condition
  );
}

function isRange(
  condition: Condition,
): condition is { gt?: Date; lt?: Date; lte?: Date; gte?: Date } {
  return (
    typeof condition === 'object' &&
    condition !== null &&
    !(condition instanceof Date) &&
    !('in' in condition) &&
    !('startsWith' in condition)
  );
}

function timeOf(value: unknown): number | null {
  return value instanceof Date ? value.getTime() : null;
}

function matches(row: Row, where: Where): boolean {
  return Object.entries(where).every(([field, condition]) => {
    if (condition === undefined) return true;
    const value = row[field];
    if (isMembership(condition)) {
      return condition.in.some((entry) => entry === (value ?? null));
    }
    if (isPrefix(condition)) {
      return (
        typeof value === 'string' && value.startsWith(condition.startsWith)
      );
    }
    if (isRange(condition)) {
      const at = timeOf(value);
      if (at === null) return false;
      return (
        (condition.gt === undefined || at > condition.gt.getTime()) &&
        (condition.gte === undefined || at >= condition.gte.getTime()) &&
        (condition.lt === undefined || at < condition.lt.getTime()) &&
        (condition.lte === undefined || at <= condition.lte.getTime())
      );
    }
    if (condition instanceof Date) return timeOf(value) === condition.getTime();
    return (value ?? null) === condition;
  });
}

function pick(row: Row, select: Record<string, boolean> | undefined): Row {
  if (!select) return { ...row };
  const picked: Row = { id: row.id };
  for (const [field, wanted] of Object.entries(select)) {
    if (wanted) picked[field] = row[field] ?? null;
  }
  return picked;
}

function uniqueViolation(): Error {
  return Object.assign(new Error('Unique constraint failed'), {
    code: 'P2002',
  });
}

function table(uniqueOn: readonly string[], defaults: () => Row) {
  const rows: Row[] = [];
  const faults: { updateMany: Error[] } = { updateMany: [] };
  let ids = 0;
  const conflicts = (candidate: Row, except?: Row): boolean =>
    rows.some(
      (row) =>
        row !== except &&
        uniqueOn.every(
          (field) =>
            candidate[field] !== null &&
            candidate[field] !== undefined &&
            row[field] === candidate[field],
        ),
    );
  return {
    rows,
    faults,
    model: {
      findFirst: ({
        where,
        select,
      }: {
        where: Where;
        select?: Record<string, boolean>;
      }): Promise<Row | null> => {
        const row = rows.find((entry) => matches(entry, where));
        return Promise.resolve(row ? pick(row, select) : null);
      },
      findMany: ({ where }: { where: Where }): Promise<Row[]> =>
        Promise.resolve(
          rows.filter((row) => matches(row, where)).map((row) => ({ ...row })),
        ),
      count: ({ where }: { where: Where }): Promise<number> =>
        Promise.resolve(rows.filter((row) => matches(row, where)).length),
      create: ({
        data,
        select,
      }: {
        data: Record<string, unknown>;
        select?: Record<string, boolean>;
      }): Promise<Row> => {
        ids += 1;
        const row: Row = { ...defaults(), ...data, id: ids };
        if (conflicts(row)) return Promise.reject(uniqueViolation());
        rows.push(row);
        return Promise.resolve(pick(row, select));
      },
      updateMany: ({
        where,
        data,
      }: {
        where: Where;
        data: Record<string, unknown>;
      }): Promise<{ count: number }> => {
        const fault = faults.updateMany.shift();
        if (fault) return Promise.reject(fault);
        const hits = rows.filter((row) => matches(row, where));
        for (const row of hits) Object.assign(row, data);
        return Promise.resolve({ count: hits.length });
      },
      deleteMany: ({ where }: { where: Where }): Promise<{ count: number }> => {
        let count = 0;
        for (let index = rows.length - 1; index >= 0; index -= 1) {
          const row = rows[index];
          if (row && matches(row, where)) {
            rows.splice(index, 1);
            count += 1;
          }
        }
        return Promise.resolve({ count });
      },
    },
  };
}

export interface AgentActionDbFake {
  readonly reservations: Row[];
  readonly receipts: Row[];
  /** The time rows are stamped with when the code under test omits one. */
  clock: { now: number };
  /** Rejects the next reservation `updateMany` with `error`. */
  failNextReservationUpdate(error: Error): void;
  reset(): void;
  readonly prisma: unknown;
}

function createAgentActionDbFake(): AgentActionDbFake {
  const clock = { now: Date.parse('2026-01-01T00:00:00.000Z') };
  const stamp = (): Row => ({
    id: 0,
    createdAt: new Date(clock.now),
    updatedAt: new Date(clock.now),
  });
  // Column defaults as the schema declares them.
  const reservations = table(['userId', 'actorKey', 'idempotencyKey'], () => ({
    ...stamp(),
    uncertain: false,
  }));
  const receipts = table(['userId', 'idempotencyKey'], stamp);
  let queue: Promise<unknown> = Promise.resolve();
  const prisma = {
    $executeRaw: (): Promise<number> => Promise.resolve(0),
    $transaction: <T>(work: (tx: unknown) => Promise<T>): Promise<T> => {
      const run = queue.then(() => work(prisma));
      queue = run.catch(() => undefined);
      return run;
    },
    cloudAgentActionReservation: reservations.model,
    cloudAgentActionReceipt: receipts.model,
  };
  return {
    reservations: reservations.rows,
    receipts: receipts.rows,
    clock,
    failNextReservationUpdate: (error): void => {
      reservations.faults.updateMany.push(error);
    },
    reset: (): void => {
      reservations.faults.updateMany.length = 0;
      receipts.faults.updateMany.length = 0;
      reservations.rows.length = 0;
      receipts.rows.length = 0;
      clock.now = Date.parse('2026-01-01T00:00:00.000Z');
    },
    prisma,
  };
}

/** The one fake each test file shares with its `@/lib/prisma` mock. */
export const agentActionDb: AgentActionDbFake = createAgentActionDbFake();

export const prismaModule = { prisma: agentActionDb.prisma };
