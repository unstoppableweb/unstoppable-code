import { getCurrentAuthContext } from '@better-auth/core/context';
import { hashPassword } from '@/lib/password-hashing';
import { assertPasswordNotBreached } from './breached-password';

/** Includes the pathless Better Auth setPassword method and duplicate signup. */
export async function hashPasswordWithPolicy(
  password: string,
): Promise<string> {
  const context = await getCurrentAuthContext().catch(() => null);
  // Failed signin performs synthetic hashing too. Login/rehash must remain
  // usable during HIBP outages and must not reject an existing password.
  if (context?.path !== '/sign-in/email')
    await assertPasswordNotBreached(password);
  return hashPassword(password);
}
