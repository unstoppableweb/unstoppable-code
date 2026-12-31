import { getCurrentAuthContext } from '@better-auth/core/context';
import { hashPassword } from '@/lib/password-hashing';
import { assertPasswordNotBreached } from './breached-password';

export async function hashPasswordWithPolicy(
  password: string,
): Promise<string> {
  const context = await getCurrentAuthContext().catch(() => null);
  if (context?.path !== '/sign-in/email')
    await assertPasswordNotBreached(password);
  return hashPassword(password);
}
