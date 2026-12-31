import { fileURLToPath } from 'node:url';

import dotenv from 'dotenv';
import { defineConfig, env } from 'prisma/config';

dotenv.config({
  path: fileURLToPath(new URL('.env', import.meta.url)),
  quiet: true,
});

const OFFLINE_COMMANDS = ['generate', 'validate', 'format'];
const UNREACHABLE_DATABASE_URL =
  'postgresql://unset:unset@database-url-not-set.invalid:5432/unset';

const [command, ...commandArgs] = process.argv.slice(2);
const neverConnects =
  command !== undefined &&
  OFFLINE_COMMANDS.includes(command) &&
  !commandArgs.some((argument) => argument.startsWith('--sql'));

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: {
    url:
      neverConnects && !process.env.DATABASE_URL
        ? UNREACHABLE_DATABASE_URL
        : env('DATABASE_URL'),
  },
});
