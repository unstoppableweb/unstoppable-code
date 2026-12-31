import { hashPasswordWithPolicy } from '../src/lib/auth/password-policy';
import {
  CREATE_ADMIN_COMMAND,
  CreateAdminRefusal,
  describeUnexpectedError,
  runCreateAdmin,
} from '../src/lib/selfhost/create-admin';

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
