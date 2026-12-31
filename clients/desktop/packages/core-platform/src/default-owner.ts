import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { loadUserDefaultOwner } from './supervision/owned-child';

/** Closed: the step that kept the user from becoming the default owner. */
export type UserDefaultOwnerFailure =
  /** No addon path, or the addon or its export could not be loaded. */
  | 'addon_unavailable'
  | 'open_token'
  | 'read_user'
  | 'read_owner'
  | 'set_owner'
  /** Set, but reading it back did not show the user. */
  | 'verify'
  /** The addon threw or returned something unrecognized. */
  | 'invalid_result';

/** Content-free: never a SID, so main.log and telemetry may carry it. */
export type UserDefaultOwnerOutcome =
  /** Not Windows: owners come from the user ID, not the token. */
  | { readonly state: 'not_applicable' }
  /** The user already owns new objects, as on client Windows or unelevated. */
  | { readonly state: 'unchanged' }
  /** The user now owns new objects; `previous` is the owner it replaced. */
  | { readonly state: 'set'; readonly previous: 'administrators' | 'other' }
  | {
      readonly state: 'failed';
      readonly stage: UserDefaultOwnerFailure;
      /** The Windows error at `stage`, when there was one. */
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

/** Validates the addon's result; anything unrecognized is `invalid_result`. */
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

/**
 * CAN-10357: makes the user the default owner of objects this process and
 * its later children create. An elevated administrator on Windows Server
 * otherwise gives them to BUILTIN\Administrators, which every owner-only
 * check refuses. Never throws: on failure those checks still refuse, so
 * nothing fails open. Off Windows it loads nothing.
 */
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

/**
 * {@link ensureUserDefaultOwner} once per process. Hosts call it from their
 * first import, before anything can create a file; later calls return the
 * first outcome.
 */
export function ensureProcessUserDefaultOwner(
  os: PlatformOperatingSystem | null,
  nativePath: () => string | undefined,
): UserDefaultOwnerOutcome {
  processOutcome ??= ensureUserDefaultOwner(os, nativePath);
  return processOutcome;
}

/** The outcome recorded at startup, for a host to log once it can. */
export const processUserDefaultOwner = ():
  | UserDefaultOwnerOutcome
  | undefined => processOutcome;
