// Whether the breached-password check runs, kept free of the HTTP client and
// logger so the self-host create-admin command can read it (CAN-7965).

import { parseProfile } from '@/lib/config/env';
import { readSetting, type EnvSource } from '@/lib/config/read-setting';

/**
 * Whether the breached-password check runs. Hosted always checks, against
 * the public range API unless `PWNED_PASSWORDS_API_URL` points elsewhere.
 * Under the self-host profile the check reaches a third-party service, so it
 * runs only when the operator sets that URL (CAN-7965).
 */
export function isBreachedPasswordCheckEnabled(
  env: EnvSource = process.env,
): boolean {
  if (parseProfile(env) !== 'selfhost') return true;
  return readSetting('PWNED_PASSWORDS_API_URL', env) !== undefined;
}
