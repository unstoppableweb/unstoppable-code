/**
 * Operator entrypoint: `pnpm run selfhost:create-admin --email <address>`
 * creates a self-host install's first admin, or with `--promote-existing`
 * makes an existing account an admin (CAN-7959). Refused outside the
 * `selfhost` profile.
 *
 * Built by `build:selfhost:create-admin` into `dist/selfhost-create-admin.cjs`.
 * Run it with the app's resolved environment: it needs `DATABASE_URL` and
 * `AUTH_PASSWORD_PEPPER`, and it does not read `*_FILE` secrets itself.
 *
 * The password comes from a hidden prompt or `--password-stdin`, never from
 * arguments or the environment. Prints the user id and email only.
 */
import { hashPasswordWithPolicy } from '../src/lib/auth/password-policy';
import {
  CREATE_ADMIN_COMMAND,
  CreateAdminRefusal,
  describeUnexpectedError,
  runCreateAdmin,
} from '../src/lib/selfhost/create-admin';

// The Prisma module throws on import without `DATABASE_URL`, so it loads only
// once the environment checks have passed.
let disconnect: (() => Promise<void>) | null = null;

async function main(): Promise<void> {
  const result = await runCreateAdmin({
    argv: process.argv.slice(2),
    env: process.env,
    stdin: process.stdin,
    stderr: process.stderr,
    openStore: async () => {
      const { prisma } = await import('../src/lib/prisma');
      const { prismaCreateAdminStore } =
        await import('../src/lib/selfhost/create-admin-store');
      disconnect = () => prisma.$disconnect();
      return prismaCreateAdminStore(prisma);
    },
    hashPassword: hashPasswordWithPolicy,
  });
  process.stdout.write(
    `${result.outcome === 'created' ? 'Created' : 'Promoted'} admin: id ${String(result.id)}, email ${result.email}\n`,
  );
}

void main()
  .catch((error: unknown) => {
    const reason =
      error instanceof CreateAdminRefusal
        ? error.message
        : describeUnexpectedError(error);
    process.stderr.write(`${CREATE_ADMIN_COMMAND}: ${reason}\n`);
    process.exitCode = 1;
  })
  .finally(() => {
    if (disconnect) void disconnect();
  });
