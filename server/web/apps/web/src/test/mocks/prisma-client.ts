import { Prisma as BrowserPrisma } from '../../../generated/browser';
import {
  empty,
  join,
  PrismaClientKnownRequestError,
  raw,
  Sql,
  sqltag,
} from '@prisma/client/runtime/client';

export * from '../../../generated/browser';

// The browser Prisma namespace omits the server-only `sql`/`raw`/`empty`/`join`
// tagged-template helpers. Rollup code composes raw SQL with them, so the test
// mock augments the namespace with the pure sql-template-tag helpers from the
// Prisma runtime (these need no database engine). It also omits the known
// request error class that services match unique violations with.
export const Prisma = {
  ...BrowserPrisma,
  sql: sqltag,
  empty,
  join,
  raw,
  Sql,
  PrismaClientKnownRequestError,
};

export class PrismaClient {
  constructor() {
    throw new Error('Jest tests must mock @/lib/prisma before use');
  }
}
