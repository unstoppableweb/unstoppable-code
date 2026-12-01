/**
 * Public twin of `registry.auth.ts` (CAN-7961): the public source export
 * renames this file onto the entry.
 */
import type { AuthPorts } from '@/lib/hosted-ports/auth';

/** No legacy provider: the same answer as its settings being absent. */
export const legacyWebSignInProviders: AuthPorts['legacyWebSignInProviders'] =
  () => [];
