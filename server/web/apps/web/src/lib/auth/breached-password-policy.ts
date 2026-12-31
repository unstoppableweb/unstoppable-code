import { parseProfile } from '@/lib/config/env';
import { readSetting, type EnvSource } from '@/lib/config/read-setting';

export function isBreachedPasswordCheckEnabled(
  env: EnvSource = process.env,
): boolean {
  if (parseProfile(env) !== 'selfhost') return true;
  return readSetting('PWNED_PASSWORDS_API_URL', env) !== undefined;
}
