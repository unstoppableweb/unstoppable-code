import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { loadUserDefaultOwner } from './supervision/owned-child';

export type UserDefaultOwnerFailure =
  | 'addon_unavailable'
  | 'open_token'
  | 'read_user'
  | 'read_owner'
  | 'set_owner'
  | 'verify'
  | 'invalid_result';

export type UserDefaultOwnerOutcome =
  | { readonly state: 'not_applicable' }
  | { readonly state: 'unchanged' }
  | { readonly state: 'set'; readonly previous: 'administrators' | 'other' }
  | {
      readonly state: 'failed';
      readonly stage: UserDefaultOwnerFailure;
      readonly win32?: number;
    };

const NATIVE_STAGES: readonly UserDefaultOwnerFailure[] = [
  'open_token',
  'read_user',
  'read_owner',
  'set_owner',
  'verify',
];

const field = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null
    ? Object.getOwnPropertyDescriptor(value, key)?.value
    : undefined;

const failed = (
  stage: UserDefaultOwnerFailure,
  win32?: number,
): UserDefaultOwnerOutcome =>
  win32 ? { state: 'failed', stage, win32 } : { state: 'failed', stage };

export function parseUserDefaultOwner(value: unknown): UserDefaultOwnerOutcome {
  const state = field(value, 'state');
  if (state === 'unchanged') return { state };
  if (state === 'set') {
    const previous = field(value, 'previous');
    if (previous === 'administrators' || previous === 'other')
      return { state, previous };
  }
  if (state === 'failed') {
    const stage = NATIVE_STAGES.find((item) => item === field(value, 'stage'));
    const win32 = field(value, 'win32');
    if (
      stage &&
      typeof win32 === 'number' &&
      Number.isSafeInteger(win32) &&
      win32 >= 0 &&
      win32 <= 0xffffffff
    )
      return failed(stage, win32);
  }
  return failed('invalid_result');
}

export function ensureUserDefaultOwner(
  os: PlatformOperatingSystem | null,
  nativePath: () => string | undefined,
  load: typeof loadUserDefaultOwner = loadUserDefaultOwner,
): UserDefaultOwnerOutcome {
  if (os !== 'win32') return { state: 'not_applicable' };
  let ensure: () => unknown;
  try {
    const path = nativePath();
    if (!path) return failed('addon_unavailable');
    ensure = load(os, path);
  } catch {
    return failed('addon_unavailable');
  }
  try {
    return parseUserDefaultOwner(ensure());
  } catch {
    return failed('invalid_result');
  }
}

let processOutcome: UserDefaultOwnerOutcome | undefined;

export function ensureProcessUserDefaultOwner(
  os: PlatformOperatingSystem | null,
  nativePath: () => string | undefined,
): UserDefaultOwnerOutcome {
  processOutcome ??= ensureUserDefaultOwner(os, nativePath);
  return processOutcome;
}

export const processUserDefaultOwner = ():
  | UserDefaultOwnerOutcome
  | undefined => processOutcome;
