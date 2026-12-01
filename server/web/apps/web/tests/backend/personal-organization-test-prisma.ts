import { PrismaClient } from '../../generated/client';
import { PrismaPg } from '@prisma/adapter-pg';
export const prisma = new PrismaClient({
  adapter: new PrismaPg({
    connectionString: process.env.PERSONAL_ORG_TEST_DATABASE_URL,
  }),
});
