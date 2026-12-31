import { parseProfile, readSetting, type EnvSource } from '@/lib/config/env';
import { SIGN_UP_MODES, type SignUpMode } from '@/lib/config/env-schema';

function isSignUpMode(value: string): value is SignUpMode {
  return SIGN_UP_MODES.some((mode) => mode === value);
}

export function signUpPolicy(env: EnvSource = process.env): SignUpMode {
  const value = readSetting('CANOPY_SIGN_UP', env);
  if (value !== undefined) return isSignUpMode(value) ? value : 'closed';
  return parseProfile(env) === 'hosted' ? 'open' : 'closed';
}

export function isSignUpClosed(env: EnvSource = process.env): boolean {
  return signUpPolicy(env) === 'closed';
}
