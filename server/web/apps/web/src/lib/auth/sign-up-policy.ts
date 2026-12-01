// ---------------------------------------------------------------------------
// Who may create an account (CAN-7959).
//
// `closed`: only someone holding a usable invite can create an account, and
// the auto-activate sign-ups flag can never reopen it. `open`: today's hosted
// behavior. Pure and dependency-free apart from `lib/config`, so client-safe
// callers and the auth hooks read the same answer.
// ---------------------------------------------------------------------------

import { parseProfile, readSetting, type EnvSource } from '@/lib/config/env';
import { SIGN_UP_MODES, type SignUpMode } from '@/lib/config/env-schema';

function isSignUpMode(value: string): value is SignUpMode {
  return SIGN_UP_MODES.some((mode) => mode === value);
}

/**
 * `CANOPY_SIGN_UP`, else `closed` under `selfhost` and `open` under `hosted`.
 * An unparseable value or an unknown profile reads as `closed`: the boot
 * check refuses both, and nothing else should fall open.
 */
export function signUpPolicy(env: EnvSource = process.env): SignUpMode {
  const value = readSetting('CANOPY_SIGN_UP', env);
  if (value !== undefined) return isSignUpMode(value) ? value : 'closed';
  return parseProfile(env) === 'hosted' ? 'open' : 'closed';
}

export function isSignUpClosed(env: EnvSource = process.env): boolean {
  return signUpPolicy(env) === 'closed';
}
