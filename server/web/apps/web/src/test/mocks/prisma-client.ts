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
